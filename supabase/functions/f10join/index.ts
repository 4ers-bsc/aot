/// Verified-join Edge Function
//
// Deposit verification happens BEFORE lobby admission. The browser sends the
// confirmed deposit tx signature here; this function:
//   1. authenticates the caller (JWT),
//   2. verifies the tx on-chain (confirmed + succeeded + an SPL transfer of the
//      exact $GULAG amount from the player's own wallet to escrow),
//   3. ONLY THEN calls the service-role `join_pvp_match` RPC to take a seat.
//
// Because join_pvp_match is no longer granted to `authenticated`, a malicious
// user cannot call the RPC directly with a fake signature to fill a lobby.
//
// Chain: Solana (mainnet-beta). The network is defined below and matches the
// client's src/network.js. Verification runs on raw Solana JSON-RPC
// (getTransaction / getTokenSupply), no web3 library needed.
//
// Required Supabase secrets: ESCROW_WALLET (base58 address), GULAG_TOKEN
// (SPL mint, base58), and optionally RPC_URL(_2, _3).
// Verifying a deposit only needs the escrow's PUBLIC address — the private
// key stays with f10treasurer, the only function that signs payouts.
//
// X Layer (optional second chain) stays disabled until XLAYER_TOKEN and
// XLAYER_ESCROW_WALLET are set. See XLAYER_* secrets below.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { PublicKey } from "npm:@solana/web3.js@1.95.4";
import { getAssociatedTokenAddressSync } from "npm:@solana/spl-token@0.4.9";

// ---------------------------------------------------------------------------
// Solana network (mainnet-beta). Kept in sync with src/network.js on the
// client. `chainId` is a small cluster sentinel (Metaplex convention:
// mainnet-beta = 101) used only for the match economic-identity snapshot.
// ---------------------------------------------------------------------------
const NETWORK: { name: string; chainId: number; cluster: string; rpcUrl: string } = {
  name: "Solana",
  chainId: 101,
  cluster: "mainnet-beta",
  rpcUrl: "https://api.mainnet-beta.solana.com",
};

// ---------------------------------------------------------------------------
// Address / signature helpers
// ---------------------------------------------------------------------------
// Solana addresses/signatures are base58 and CASE-SENSITIVE, so — unlike the
// old Ethereum 0x addresses — we must NOT lowercase them. Stored wallet_address
// values may carry a CAIP "solana:" prefix; strip only that leading segment.
const normAddr = (w?: string | null) =>
  ((w ?? "").trim().split(":").pop() ?? "").trim();
const BASE58 = "[1-9A-HJ-NP-Za-km-z]";
// Ed25519 public keys encode to 32–44 base58 chars.
const isAddress = (a: string) => new RegExp(`^${BASE58}{32,44}$`).test(a);
// Transaction signatures (64 bytes) encode to 86–88 base58 chars.
const isTxSig = (h: string) => new RegExp(`^${BASE58}{43,88}$`).test(h);

// --- X Layer (EVM) helpers. Addresses and tx hashes are case-insensitive. ---
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const normEvm = (w?: string | null) =>
  ((w ?? "").trim().split(":").pop() ?? "").trim().toLowerCase();
const isEvmAddress = (a: string) => /^0x[0-9a-f]{40}$/.test(a);
const isEvmTxHash = (h: string) => /^0x[0-9a-f]{64}$/.test(h);
const topicToAddr = (t?: string) => (t ? "0x" + t.slice(-40).toLowerCase() : "");
const receiptOk = (status: unknown) => status === 1 || status === "0x1" || status === "0x01";

function xlayerNetwork() {
  const net = (Deno.env.get("XLAYER_NETWORK") ?? "testnet").trim().toLowerCase();
  const mainnet = net === "mainnet";
  const chainId = Number(Deno.env.get("XLAYER_CHAIN_ID") ?? (mainnet ? 196 : 1952));
  const rpcUrl = (Deno.env.get("XLAYER_RPC_URL") ?? "").trim()
    || (mainnet ? "https://rpc.xlayer.tech" : "https://testrpc.xlayer.tech/terigon");
  return { name: mainnet ? "X Layer" : "X Layer Testnet", chainId, rpcUrl, mainnet };
}
function xlayerConfigured() {
  return isEvmAddress(normEvm(Deno.env.get("XLAYER_TOKEN")))
    && isEvmAddress(normEvm(Deno.env.get("XLAYER_ESCROW_WALLET")));
}
function xlayerRpcUrls() {
  const urls = [
    Deno.env.get("XLAYER_RPC_URL"),
    Deno.env.get("XLAYER_RPC_URL_2"),
    Deno.env.get("XLAYER_RPC_URL_3"),
  ].map((u) => u?.trim()).filter((u): u is string => !!u);
  const unique = [...new Set(urls)];
  return unique.length ? unique : [xlayerNetwork().rpcUrl];
}
async function xlayerRpc(method: string, params: unknown[]): Promise<any> {
  const urls = xlayerRpcUrls();
  let lastErr: unknown;
  for (const url of urls) {
    try { return await rpcCall(url, method, params); }
    catch (err) { lastErr = err; }
  }
  throw lastErr;
}
function receiptHasDeposit(receipt: any, tokenAddr: string, sender: string, escrow: string, amount: bigint): boolean {
  return (receipt?.logs ?? []).some((log: any) =>
    (log.address ?? "").toLowerCase() === tokenAddr &&
    (log.topics?.[0] ?? "").toLowerCase() === TRANSFER_TOPIC &&
    topicToAddr(log.topics?.[1]) === sender &&
    topicToAddr(log.topics?.[2]) === escrow &&
    BigInt(log.data ?? "0x0") === amount
  );
}

// ---------------------------------------------------------------------------
// RPC endpoint pool — spread load across up to 3 keys (RPC_URL, RPC_URL_2,
// RPC_URL_3; the cluster's public RPC as fallback). Each call grabs the next
// endpoint round-robin, so concurrent joins hit different keys; on error
// (e.g. a 429 rate limit) the call rotates to the next key instead of failing.
// Random start index keeps load balanced across function instances.
// ---------------------------------------------------------------------------
function getRpcUrls(): string[] {
  const urls = [
    Deno.env.get("RPC_URL"),
    Deno.env.get("RPC_URL_2"),
    Deno.env.get("RPC_URL_3"),
  ]
    .map((u) => u?.trim())
    .filter((u): u is string => !!u);
  const unique = [...new Set(urls)];
  return unique.length ? unique : [NETWORK.rpcUrl];
}

async function rpcCall(url: string, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC ${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result;
}

function createRpcPool() {
  const urls = getRpcUrls();
  let idx = Math.floor(Math.random() * urls.length);
  const next = () => {
    const u = urls[idx];
    idx = (idx + 1) % urls.length;
    return u;
  };
  return {
    async run(method: string, params: unknown[]): Promise<any> {
      let lastErr: unknown;
      for (let i = 0; i < urls.length; i++) {
        try {
          return await rpcCall(next(), method, params);
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr;
    },
  };
}

// SPL mint decimals via getTokenSupply — a single, dependency-free RPC read.
async function getTokenDecimals(rpc: ReturnType<typeof createRpcPool>, mint: string): Promise<number> {
  const result = await rpc.run("getTokenSupply", [mint]);
  const d = result?.value?.decimals;
  if (d == null) throw new Error("Token mint not found on-chain");
  return Number(d);
}

// ---------------------------------------------------------------------------
// SPL transfer verification via token-balance deltas.
//
// Solana has no ERC-20 "Transfer" event log; instead every confirmed tx carries
// pre/postTokenBalances snapshots. Summing the balance change for a given
// (owner, mint) pair tells us exactly how much that owner's holding of the mint
// moved. A valid deposit is: escrow's holding of $GULAG went UP by exactly the
// entry fee AND the sender's holding went DOWN by exactly the entry fee — which
// together prove mint, from, to, and amount, just like the old Transfer-log
// check. Works for direct transfers and router/CPI-wrapped ones.
// ---------------------------------------------------------------------------
type TokenBalance = { mint?: string; owner?: string; uiTokenAmount?: { amount?: string } };
function ownerMintDelta(meta: any, owner: string, mint: string): bigint {
  const sumFor = (list: TokenBalance[] | undefined) =>
    (list ?? []).reduce((acc, b) =>
      (b.owner === owner && b.mint === mint)
        ? acc + BigInt(b.uiTokenAmount?.amount ?? "0")
        : acc, 0n);
  return sumFor(meta?.postTokenBalances) - sumFor(meta?.preTokenBalances);
}
function txHasDeposit(meta: any, mint: string, sender: string, escrow: string, amount: bigint): boolean {
  return ownerMintDelta(meta, escrow, mint) === amount &&
         ownerMintDelta(meta, sender, mint) === -amount;
}

// Instruction-level deposit check. Unlike the balance-delta check above, this
// verifies the AUTHORISED transfer — the amount the player signed for, from
// their wallet, into the escrow token account — rather than escrow's NET credit.
// That matters on a Token-2022 mint with a transfer fee: escrow receives
// (amount − fee), so a "credited exactly amount" check would reject every valid
// deposit. Binding to destination === escrow ATA + authority === sender keeps it
// replay-safe (a third party's transfer, or one to another account, can't pass).
// jsonParsed instructions expose { programId, parsed: { type, info } }; token
// transfers may be top-level or CPI-wrapped (inner), so both are scanned.
function txAuthorizesDeposit(
  txJson: any, escrowAta: string, sender: string, tokenProgram: string, amountRaw: string,
): boolean {
  const top = (txJson?.transaction?.message?.instructions ?? []) as any[];
  const inner = (txJson?.meta?.innerInstructions ?? []).flatMap((ii: any) => ii?.instructions ?? []);
  return [...top, ...inner].some((ix: any) => {
    if (ix?.programId !== tokenProgram) return false;
    const p = ix?.parsed;
    if (!p) return false;
    const info = p.info ?? {};
    // Single-sig wallets sign as `authority`; multisig as `multisigAuthority`.
    if ((info.authority ?? info.multisigAuthority) !== sender) return false;
    if (info.destination !== escrowAta) return false;
    // Compare the GROSS amount the instruction moved (pre-fee) against the fee.
    if (p.type === "transfer") return info.amount === amountRaw;
    if (p.type === "transferChecked" || p.type === "transferCheckedWithFee") {
      return info.tokenAmount?.amount === amountRaw;
    }
    return false;
  });
}

// Resolve the escrow's associated token account for the mint and the mint's
// owning token program (classic SPL or Token-2022), both needed to check a
// deposit instruction. Returns nulls if the escrow has no token account yet.
//
// Reads at `confirmed` — the SAME commitment as the deposit `getTransaction`
// above and the client's confirmation poll. The client's deposit tx creates
// the escrow ATA idempotently in the very same transaction as the transfer, so
// on the first deposit to a fresh escrow ATA that account exists at `confirmed`
// but not yet at `finalized`. Omitting the commitment here defaults to Solana's
// `finalized` level, which would return an empty account list and reject a
// perfectly valid first deposit with "Escrow token account not found".
// A deposit older than this can no longer buy a seat. Deposits are consumed
// within seconds in normal play; the window only needs to cover retries after
// a failed join. Limits replay of historical deposits if the consumed-deposit
// ledger were ever lost.
const MAX_DEPOSIT_AGE_SEC = 2 * 60 * 60;

async function resolveEscrowAtaAndProgram(
  rpc: ReturnType<typeof createRpcPool>, escrow: string, mint: string,
): Promise<{ escrowAta: string | null; tokenProgram: string | null }> {
  // Derive the escrow's ASSOCIATED token account instead of taking the first
  // account from getTokenAccountsByOwner: anyone can create an extra token
  // account owned by the escrow, and if it sorted first every valid deposit
  // (which pays the ATA — see the client's createAssociatedTokenAccount
  // idempotent instruction) would be rejected.
  const mintInfo = await rpc.run("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const tokenProgram: string | null = mintInfo?.value?.owner ?? null;
  if (!tokenProgram) return { escrowAta: null, tokenProgram: null };
  let escrowAta: string;
  try {
    escrowAta = getAssociatedTokenAddressSync(
      new PublicKey(mint), new PublicKey(escrow), true, new PublicKey(tokenProgram),
    ).toBase58();
  } catch {
    return { escrowAta: null, tokenProgram };
  }
  // Same `confirmed` commitment as before, for the same first-deposit reason.
  const acct = await rpc.run("getAccountInfo", [escrowAta, { encoding: "jsonParsed", commitment: "confirmed" }]);
  return { escrowAta: acct?.value ? escrowAta : null, tokenProgram };
}

// ---------------------------------------------------------------------------

const appOrigin = Deno.env.get("APP_ORIGIN");
if (!appOrigin) console.error("WARNING: APP_ORIGIN secret not set — CORS is open to all origins. Set it in Supabase secrets for production.");
const corsHeaders = {
  "Access-Control-Allow-Origin": appOrigin || "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Business errors (bad deposit, already joined, …) are returned as HTTP 200 with
// { ok:false, error } so supabase-js `functions.invoke` surfaces the real reason
// to the client instead of a generic "non-2xx" message. Only unexpected failures
// use a 5xx status.
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}
function fail(error: string): Response {
  return jsonResponse({ ok: false, error }, 200);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Unauthenticated health probe (…/f10join?health=1). Used by the ops
  // dashboard's "Edge functions" tab to check reachability + report whether the
  // deposit-verification config is wired up. Returns only booleans / public
  // addresses — never a secret value. Handled before auth and before the body
  // is read, so it can't interfere with a real join request.
  if (new URL(req.url).searchParams.has("health")) {
    return jsonResponse({
      ok: true,
      service: "f10join",
      time: new Date().toISOString(),
      config: {
        escrow_wallet: normAddr(Deno.env.get("ESCROW_WALLET")) || null,
        token:         normAddr(Deno.env.get("GULAG_TOKEN") ?? Deno.env.get("FIGHT10_TOKEN")) || null,
        rpc_endpoints: getRpcUrls().length,
        app_origin_set: !!appOrigin,
        xlayer_enabled: xlayerConfigured(),
        xlayer_token: normEvm(Deno.env.get("XLAYER_TOKEN")) || null,
        xlayer_escrow: normEvm(Deno.env.get("XLAYER_ESCROW_WALLET")) || null,
        xlayer_chain_id: xlayerNetwork().chainId,
      },
    });
  }

  const supabaseUrl        = Deno.env.get("SUPABASE_URL")!;
  const supabaseAnonKey    = Deno.env.get("SUPABASE_ANON_KEY")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return jsonResponse({ ok: false, error: "Missing Authorization header" }, 401);

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: authError } = await userClient.auth.getUser();
    if (authError || !user) return jsonResponse({ ok: false, error: "Unauthorized" }, 401);

    const adminClient = createClient(supabaseUrl, supabaseServiceKey);

    // Reject already-banned accounts up front.
    const { data: alreadyBanned } = await adminClient.rpc("is_banned", { p_user_id: user.id });
    if (alreadyBanned === true) return fail("This account is banned from play.");

    // Maintenance gate: refuse new joins while the game is under maintenance,
    // BEFORE any on-chain work, so a client that stripped the maintenance
    // overlay still can't enter. The join_pvp_match seat trigger is the hard
    // guarantee; this is the clean, early message (and skips RPC/chain calls).
    const { data: maint } = await adminClient
      .from("maintain").select("value").limit(1).maybeSingle();
    if (String(maint?.value ?? "").trim().toLowerCase() === "y") {
      return fail("The game is under maintenance — please try again later.");
    }

    // Non-browser / direct (curl) request detection. A genuine browser fetch to
    // this cross-origin function normally sends an Origin header, but privacy
    // extensions, proxies and some webviews strip it — so a missing Origin is
    // grounds to REJECT the request, never to ban the wallet. When APP_ORIGIN
    // is configured the Origin must also MATCH it — presence alone is trivially
    // spoofed (`curl -H "Origin: x"`). Defense-in-depth only: real abuse still
    // surfaces through the rate limiter and the server-side combat validation.
    const reqOrigin = req.headers.get("Origin");
    const stripSlash = (o: string) => o.replace(/\/+$/, "");
    if (!reqOrigin || (appOrigin && stripSlash(reqOrigin) !== stripSlash(appOrigin))) {
      console.error("Rejected non-browser join (bad Origin)", { user: user.id, origin: reqOrigin });
      return fail("Request rejected — please join from the game client.");
    }

    // Throttle join attempts per user (anti-abuse). Uses the caller's JWT so
    // auth.uid() resolves inside the function. 10/min is generous for real play.
    // Service role + explicit user id: players cannot execute the limiter
    // themselves (see 20261224_review_fixes.sql).
    const { error: rlErr } = await adminClient.rpc("enforce_rate_limit_for", {
      p_user_id: user.id,
      p_action: "join",
      p_max: 10,
      p_window: "1 minute",
    });
    if (rlErr) {
      if ((rlErr.message || "").includes("rate_limited")) {
        return fail("Too many join attempts — slow down and try again shortly.");
      }
      // Fail CLOSED: if the throttle itself is broken, refuse rather than let
      // unlimited join attempts through. Nothing has been paid by this request;
      // a confirmed deposit stays saved client-side and can be retried.
      console.error("rate-limit check failed — refusing join:", rlErr);
      return fail("Could not check join limits — please try again shortly.");
    }

    const body = await req.json().catch(() => null);
    const maxPlayers    = Number(body?.max_players);
    const chain         = String(body?.chain ?? "solana").trim().toLowerCase() || "solana";
    // Solana signatures are base58 and CASE-SENSITIVE — do NOT lowercase. The DB
    // keys the consumed-deposit ledger on the exact signature string.
    // X Layer hashes are lowercased before verification and storage.
    let depositTx       = String(body?.deposit_tx ?? "").trim();
    const depositWallet = String(body?.deposit_wallet ?? "").trim();
    const displayName   = body?.display_name ?? null;

    if (![2, 5].includes(maxPlayers)) return fail("max_players must be 2 or 5");
    if (chain !== "solana" && chain !== "xlayer") return fail("chain must be solana or xlayer");
    if (!depositTx)     return fail("deposit_tx is required");
    if (!depositWallet) return fail("deposit_wallet is required");

    if (chain === "xlayer") {
      return await joinXLayer({
        adminClient, userId: user.id, maxPlayers, depositTx, depositWallet, displayName,
      });
    }

    if (!isTxSig(depositTx)) return fail("deposit_tx is not a valid transaction signature");

    // ── Escrow / token config ────────────────────────────────────────────────
    // Only the escrow's PUBLIC address is needed to verify a deposit landed in
    // it — the same address the client pays into. Never load the private key
    // here; f10treasurer is the only function that signs with it.
    const escrowAddr = normAddr(Deno.env.get("ESCROW_WALLET"));
    const tokenAddr  = normAddr(Deno.env.get("GULAG_TOKEN") ?? Deno.env.get("FIGHT10_TOKEN"));
    if (!isAddress(escrowAddr) || !isAddress(tokenAddr)) {
      return jsonResponse({ ok: false, error: "Escrow configuration missing" }, 500);
    }
    const rpc = createRpcPool();

    // The wallet that must have sent this deposit (the player's own wallet).
    const expectedSender = normAddr(depositWallet);
    if (!isAddress(expectedSender)) return fail("deposit_wallet is invalid");

    // ── Resolve token decimals → exact entry-fee amount ─────────────────────
    const decimals = await getTokenDecimals(rpc, tokenAddr);
    // Entry fee is a tunable in pvp_config (single source of truth shared with
    // the client + the payout functions). Fall back to the historical literal
    // if the row is unreadable. The pvp_config_guard trigger blocks fee changes
    // while matches are live, so this validates the deposit against the same fee
    // the client just charged.
    const { data: cfg } = await adminClient
      .from("pvp_config").select("entry_fee_tokens").maybeSingle();
    const entryFeeTokens = Number(cfg?.entry_fee_tokens) > 0 ? Number(cfg.entry_fee_tokens) : 10000;
    const entryFeeRaw = BigInt(entryFeeTokens) * BigInt(10) ** BigInt(decimals);

    // ── Fetch the deposit tx and verify it succeeded ─────────────────────────
    // getTransaction returns null until the tx is confirmed; meta.err === null
    // means it executed without failing. jsonParsed encoding gives us the
    // pre/postTokenBalances we diff below. maxSupportedTransactionVersion lets
    // versioned transactions parse instead of erroring.
    const tx = await rpc.run("getTransaction", [
      depositTx,
      { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 },
    ]);
    if (!tx) return fail("Deposit not found on-chain — try again in a moment");
    if (tx.meta?.err) return fail("Deposit failed on-chain");
    if (typeof tx.blockTime === "number" && Date.now() / 1000 - tx.blockTime > MAX_DEPOSIT_AGE_SEC) {
      return fail("This deposit is too old to use for a match entry. Contact support if you paid and were not seated.");
    }

    // ── Verify the tx transferred the correct amount to escrow from the player ─
    // Instruction-level check: confirm the player AUTHORISED a transfer of the
    // entry fee from their wallet into the escrow token account. This validates
    // the amount sent (pre-fee), so it stays correct on a Token-2022 mint that
    // withholds a transfer fee — a balance-delta "escrow credited exactly amount"
    // check would reject those. A confirmed-but-unrelated signature, a third
    // party's transfer, or one to another account cannot pass.
    const { escrowAta, tokenProgram } = await resolveEscrowAtaAndProgram(rpc, escrowAddr, tokenAddr);
    if (!escrowAta || !tokenProgram) return fail("Escrow token account not found for this mint");
    const valid = txAuthorizesDeposit(tx, escrowAta, expectedSender, tokenProgram, entryFeeRaw.toString());

    if (!valid) {
      console.error("Join deposit verification failed", JSON.stringify({
        user: user.id, expectedSender, escrowAddr, escrowAta, tokenAddr, tokenProgram,
        entryFee: entryFeeRaw.toString(),
        escrowDelta: ownerMintDelta(tx.meta, escrowAddr, tokenAddr).toString(),
        senderDelta: ownerMintDelta(tx.meta, expectedSender, tokenAddr).toString(),
      }));
      return fail("Deposit does not contain a valid $GULAG transfer from your wallet to escrow");
    }

    // ── Deposit verified → admit the player via the service-role RPC ──────────
    // Pass the economic identity this deposit was just verified against so a NEW
    // match freezes the exact token / cluster / escrow onto the row. The payout
    // function later refuses to pay if its live config has drifted from this
    // snapshot, so a token/escrow change can never redirect a settled match's
    // prize (P1: snapshot the complete economic contract).
    const { data: joinResult, error: joinErr } = await adminClient.rpc("join_pvp_match", {
      p_user_id:        user.id,
      p_max_players:    maxPlayers,
      p_deposit_tx:     depositTx,
      p_display_name:   displayName,
      p_deposit_wallet: depositWallet,
      p_token_address:  tokenAddr,
      p_chain_id:       NETWORK.chainId,
      p_escrow_wallet:  escrowAddr,
      p_chain:          "solana",
    });
    if (joinErr) {
      console.error("join_pvp_match RPC failed", joinErr);
      // Surface the RPC's own message (e.g. deposit_wallet_mismatch) to the client.
      return fail(joinErr.message || "Could not join match");
    }

    return jsonResponse({ ok: true, ...(joinResult as Record<string, unknown>) });
  } catch (err) {
    console.error("Join error:", err);
    return jsonResponse({ ok: false, error: String(err) }, 500);
  }
});

// X Layer deposit verification: mined receipt, successful status, and an
// ERC-20 Transfer of the exact entry fee from the player's wallet to escrow,
// emitted by the configured token contract. Disabled until token + escrow
// addresses are set.
async function joinXLayer(opts: {
  adminClient: any;
  userId: string;
  maxPlayers: number;
  depositTx: string;
  depositWallet: string;
  displayName: string | null;
}): Promise<Response> {
  if (!xlayerConfigured()) return fail("X Layer payments are not configured yet.");

  const depositTx = opts.depositTx.trim().toLowerCase();
  if (!isEvmTxHash(depositTx)) return fail("deposit_tx is not a valid transaction hash");

  const escrowAddr = normEvm(Deno.env.get("XLAYER_ESCROW_WALLET"));
  const tokenAddr  = normEvm(Deno.env.get("XLAYER_TOKEN"));
  const expectedSender = normEvm(opts.depositWallet);
  if (!isEvmAddress(expectedSender)) return fail("deposit_wallet is invalid");

  const net = xlayerNetwork();
  const liveChain = await xlayerRpc("eth_chainId", []);
  if (Number(liveChain) !== net.chainId) {
    return fail("X Layer RPC is not on the configured chain");
  }

  const decimalsHex = await xlayerRpc("eth_call", [{ to: tokenAddr, data: "0x313ce567" }, "latest"]);
  if (!decimalsHex || decimalsHex === "0x") return fail("X Layer token contract not found");
  const decimals = Number(BigInt(decimalsHex));
  const fallbackDecimals = Number(Deno.env.get("XLAYER_GULAG_DECIMALS") ?? "18");
  const useDecimals = Number.isInteger(decimals) && decimals >= 0 ? decimals : fallbackDecimals;

  const { data: cfg } = await opts.adminClient
    .from("pvp_config").select("entry_fee_tokens").maybeSingle();
  const entryFeeTokens = Number(cfg?.entry_fee_tokens) > 0 ? Number(cfg.entry_fee_tokens) : 10000;
  const entryFeeRaw = BigInt(entryFeeTokens) * BigInt(10) ** BigInt(useDecimals);

  const receipt = await xlayerRpc("eth_getTransactionReceipt", [depositTx]);
  if (!receipt) return fail("Deposit not found on-chain — try again in a moment");
  if (!receiptOk(receipt.status)) return fail("Deposit failed on-chain");

  if (receipt.blockHash) {
    const block = await xlayerRpc("eth_getBlockByHash", [receipt.blockHash, false]);
    const ts = block?.timestamp != null ? Number(block.timestamp) : null;
    if (ts != null && Date.now() / 1000 - ts > MAX_DEPOSIT_AGE_SEC) {
      return fail("This deposit is too old to use for a match entry. Contact support if you paid and were not seated.");
    }
  }

  if (!receiptHasDeposit(receipt, tokenAddr, expectedSender, escrowAddr, entryFeeRaw)) {
    console.error("X Layer join deposit verification failed", JSON.stringify({
      user: opts.userId, expectedSender, escrowAddr, tokenAddr, entryFee: entryFeeRaw.toString(),
    }));
    return fail("Deposit does not contain a valid $GULAG transfer from your wallet to escrow");
  }

  const { data: joinResult, error: joinErr } = await opts.adminClient.rpc("join_pvp_match", {
    p_user_id:        opts.userId,
    p_max_players:    opts.maxPlayers,
    p_deposit_tx:     depositTx,
    p_display_name:   opts.displayName,
    p_deposit_wallet: opts.depositWallet,
    p_token_address:  tokenAddr,
    p_chain_id:       net.chainId,
    p_escrow_wallet:  escrowAddr,
    p_chain:          "xlayer",
  });
  if (joinErr) {
    console.error("join_pvp_match RPC failed", joinErr);
    return fail(joinErr.message || "Could not join match");
  }
  return jsonResponse({ ok: true, ...(joinResult as Record<string, unknown>) });
}
