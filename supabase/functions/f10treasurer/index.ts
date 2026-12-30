
/// Payout Edge Function
// Required Supabase secrets: ESCROW_PRIVATE_KEY (base58 secret key OR a JSON
// byte array), GULAG_TOKEN (SPL mint, base58), and optionally RPC_URL(_2, _3).
//
// Chain: Solana (mainnet-beta). The network is defined below and matches the
// client's src/network.js.
//
// The escrow must hold a small amount of SOL to pay transaction fees and the
// one-time rent when a winner's token account has to be created.
//
// Two entry points:
//   • default POST { match_id } — winner-initiated claim (winner JWT required).
//   • …?reconcile=1             — background reconciler that drains the durable
//     payout_jobs queue with the SERVICE-role slot claim (no winner JWT). It is
//     DISABLED unless RECONCILE_SECRET is set and sent as X-Reconcile-Secret, so
//     nothing auto-moves money until an operator deliberately enables it. Both
//     paths share the exact same payout core (processPayout) — the only
//     difference is who reserves the slot and that the reconciler pays the
//     match's recorded winner rather than the authenticated caller.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
} from "npm:@solana/web3.js@1.95.4";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "npm:@solana/spl-token@0.4.9";
import bs58 from "npm:bs58@5.0.0";
import { Contract, JsonRpcProvider, Wallet, keccak256 } from "npm:ethers@6.13.4";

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
// Address helpers. Solana addresses/signatures are base58 and CASE-SENSITIVE —
// never lowercase them. Stored wallet_address values may carry a CAIP "solana:"
// prefix; strip only that leading segment.
// ---------------------------------------------------------------------------
const normAddr = (w?: string | null) =>
  ((w ?? "").trim().split(":").pop() ?? "").trim();
const BASE58 = "[1-9A-HJ-NP-Za-km-z]";
const isAddress = (a: string) => new RegExp(`^${BASE58}{32,44}$`).test(a);

// Load the escrow keypair from either a base58 secret key or a JSON byte array.
function loadEscrowKeypair(raw: string): Keypair {
  const s = raw.trim();
  if (s.startsWith("[")) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(s)));
  }
  return Keypair.fromSecretKey(bs58.decode(s));
}

// ---------------------------------------------------------------------------
// SPL transfer verification via token-balance deltas (mirrors f10join). A valid
// deposit is: escrow's holding of $GULAG went UP by exactly the entry fee AND
// the sender's holding went DOWN by exactly the entry fee — proving mint, from,
// to, and amount together. Shared shape with f10join — edit both together if
// the deposit format changes.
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

// Instruction-level deposit check (see f10join for the rationale): verifies the
// AUTHORISED transfer amount into the escrow token account rather than escrow's
// NET credit, so it stays correct on a Token-2022 mint with a transfer fee. This
// takes a web3.js getParsedTransaction object, where instruction `programId` is
// a PublicKey. Scans top-level and CPI-wrapped (inner) instructions.
function txAuthorizesDeposit(
  parsed: any, escrowAta: string, sender: string, tokenProgram: string, amountRaw: string,
): boolean {
  const top = (parsed?.transaction?.message?.instructions ?? []) as any[];
  const inner = (parsed?.meta?.innerInstructions ?? []).flatMap((ii: any) => ii?.instructions ?? []);
  return [...top, ...inner].some((ix: any) => {
    if (ix?.programId?.toString?.() !== tokenProgram) return false;
    const p = ix?.parsed;
    if (!p) return false;
    const info = p.info ?? {};
    if ((info.authority ?? info.multisigAuthority) !== sender) return false;
    if (info.destination !== escrowAta) return false;
    if (p.type === "transfer") return info.amount === amountRaw;
    if (p.type === "transferChecked" || p.type === "transferCheckedWithFee") {
      return info.tokenAmount?.amount === amountRaw;
    }
    return false;
  });
}

// ---------------------------------------------------------------------------
// RPC endpoint pool — spread load across up to 3 keys (RPC_URL, RPC_URL_2,
// RPC_URL_3; the cluster's public RPC as fallback). Each call grabs the next
// endpoint round-robin (so parallel deposit lookups hit different keys); on
// error (e.g. a 429 rate limit) the call rotates to the next key instead of
// failing. Random start keeps load balanced across function instances.
// `lease()` returns one sticky connection for the payout send + confirm poll, so
// the tx is broadcast and polled on a single endpoint.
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

function createRpcPool() {
  const connections = getRpcUrls().map((u) => new Connection(u, "confirmed"));
  let idx = Math.floor(Math.random() * connections.length);
  const next = () => {
    const c = connections[idx];
    idx = (idx + 1) % connections.length;
    return c;
  };
  return {
    lease: () => next(),
    async run<T>(fn: (c: Connection) => Promise<T>): Promise<T> {
      let lastErr: unknown;
      for (let i = 0; i < connections.length; i++) {
        try {
          return await fn(next());
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr;
    },
  };
}

// Fetch a parsed tx (token balances included) for verification / reconcile.
function getParsedTx(rpc: ReturnType<typeof createRpcPool>, sig: string) {
  return rpc.run((c) => c.getParsedTransaction(sig, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  }));
}


// Look up a recorded payout signature on chain WITHOUT conflating an RPC
// failure with "not found". getParsedTransaction resolves to null only when the
// node definitively has no such transaction; any thrown error (timeout, 429,
// node lag on every endpoint) is reported as "unknown" so the caller refuses to
// clear the payout slot instead of re-sending and possibly double-paying.
async function lookupRecordedTx(
  rpc: ReturnType<typeof createRpcPool>, sig: string,
): Promise<{ state: "confirmed" | "failed" | "not_found" | "unknown"; parsed?: any }> {
  let parsed: any;
  try {
    parsed = await getParsedTx(rpc, sig);
  } catch (err) {
    console.error("payout reconcile: getTransaction failed", sig, err);
    return { state: "unknown" };
  }
  if (parsed && !parsed.meta?.err) return { state: "confirmed", parsed };
  if (parsed && parsed.meta?.err) return { state: "failed", parsed };
  // Not in the parsed-tx view: cross-check signature status (with history)
  // before believing it never landed.
  try {
    const st = await rpc.run((c) => c.getSignatureStatuses([sig], { searchTransactionHistory: true }));
    const s = st?.value?.[0];
    if (s) {
      if (s.err) return { state: "failed" };
      if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") return { state: "confirmed" };
      return { state: "unknown" }; // seen but not yet confirmed — may still land
    }
  } catch (err) {
    console.error("payout reconcile: getSignatureStatuses failed", sig, err);
    return { state: "unknown" };
  }
  return { state: "not_found" };
}

// ---------------------------------------------------------------------------

// Fix 8: warn loudly if APP_ORIGIN is unset — open CORS in production is a misconfiguration.
const appOrigin = Deno.env.get("APP_ORIGIN");
if (!appOrigin) console.error("WARNING: APP_ORIGIN secret not set — CORS is open to all origins. Set it in Supabase secrets for production.");
const corsHeaders = {
  "Access-Control-Allow-Origin": appOrigin || "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-reconcile-secret",
};

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

function errorResponse(message: string, status: number, matchId = ""): Response {
  // Log every rejection with its reason (and match, when known) so a stuck /
  // failing payout is diagnosable straight from the function logs instead of
  // showing up client-side as a generic non-2xx.
  console.error(`[f10treasurer] reject status=${status} match=${matchId || "?"} reason=${message}`);
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

// ===========================================================================
// Payout core — shared by the winner-initiated claim and the reconciler.
//
// Returns { status, body } instead of a Response so both callers can wrap it
// (the winner endpoint → HTTP Response; the reconciler → a job outcome). The
// sequence, guards, single-flight lock, and persist-BEFORE-broadcast invariant
// are identical to the original winner-only handler; the ONLY differences are:
//   • serviceClaim=true reserves the slot via claim_payout_slot_service (no
//     auth.uid()), for the reconciler which has no winner JWT.
//   • the winner is the match's recorded winner_user_id (verified == actor on
//     the winner path), so payouts always go to the seat-snapshot wallet.
// ===========================================================================
type PayoutOutcome = { status: number; body: any };

async function processPayout(opts: {
  adminClient: any;
  matchId: string;
  serviceClaim: boolean;
  // Winner path only: the authenticated caller and a JWT-scoped client for the
  // auth.uid() slot claim. Ignored when serviceClaim is true.
  actorUserId?: string | null;
  userClient?: any;
}): Promise<PayoutOutcome> {
  const { adminClient, matchId, serviceClaim } = opts;
  const reject = (message: string, status: number): PayoutOutcome => {
    console.error(`[f10treasurer] reject status=${status} match=${matchId || "?"} reason=${message}`);
    return { status, body: { ok: false, error: message } };
  };

  let slotClaimed = false;   // tracks whether we set payout_tx = 'pending'
  let broadcast = false;     // tracks whether the transfer was broadcast
  let escrowLocked = false;  // tracks whether we hold the global escrow lock
  let escrowLockHolder = ""; // our unique holder token for that lock

  try {
    // ── Validate match state ─────────────────────────────────────────────────
    const { data: matchRow, error: matchErr } = await adminClient
      .from("matches")
      .select("id, status, winner_user_id, payout_tx, payout_blockhash, payout_nonce, entry_fee_tokens, winner_share_bps, token_address, chain_id, escrow_wallet, chain")
      .eq("id", matchId).maybeSingle();
    if (matchErr || !matchRow) return reject("Match not found", 404);
    if (matchRow.status !== "finished") return reject("Match is not finished", 400);
    if ((matchRow.chain ?? "solana") === "xlayer") {
      return processXlayerPayout({ adminClient, matchId, serviceClaim, actorUserId: opts.actorUserId, userClient: opts.userClient, matchRow });
    }

    // Resolve WHO we are paying. Winner path: the caller must BE the winner.
    // Reconciler: pay the match's recorded winner.
    const winnerUserId = serviceClaim ? matchRow.winner_user_id : opts.actorUserId;
    if (!serviceClaim && matchRow.winner_user_id !== opts.actorUserId) {
      return reject("Only the winner may claim", 403);
    }
    if (!winnerUserId) return reject("Match has no winner to pay", 400);
    // A real recorded signature (anything other than null / the 'pending'
    // reservation) is reconciled against the chain further down — never blindly
    // rejected as "already claimed" and never blindly re-sent. Stale 'pending'
    // reservations fall through to the slot claim, which auto-releases them if
    // >10 min old; with signature+blockhash persisted BEFORE broadcast, a
    // 'pending' row is one that never signed a transfer, so releasing it can't
    // strand an on-chain payout.

    // ── Verify all deposits exist ────────────────────────────────────────────
    const { data: players, error: playersErr } = await adminClient
      .from("match_players").select("user_id, deposit_tx, deposit_wallet").eq("match_id", matchId);
    if (playersErr || !players) return reject("Could not fetch match players", 500);
    const missing = players.filter((p: any) => !p.deposit_tx);
    if (missing.length > 0) return reject(`${missing.length} player(s) have not deposited`, 400);

    // ── Resolve each player's *deposit* wallet so we can verify the sender ─────
    // We use deposit_wallet (the wallet that signed the on-chain deposit, recorded
    // by join_pvp_match) rather than the login wallet, because a player may deposit
    // from a different connected wallet than the one they authenticated with.
    // The transfer's sender must match this so a confirmed transfer that someone
    // else funded cannot pass verification.
    const walletByUser = new Map<string, string>(
      players.map((p: any) => [p.user_id, normAddr(p.deposit_wallet)]),
    );

    // ── Resolve the winner's PAYOUT wallet from the entry snapshot ────────────
    // Pay to the wallet the winner deposited from (recorded on their seat at join
    // time and enforced == their login wallet then), NOT the live profile
    // wallet_address. profiles.wallet_address is mutable, so reading it here would
    // let a winner (or an account takeover) repoint the prize after the match by
    // editing their profile. deposit_wallet is a per-match snapshot that never
    // changes once the seat is taken (P1: snapshot payout wallet at match entry).
    // Fall back to the login profile only for legacy rows with no snapshot.
    let winnerAddr = walletByUser.get(winnerUserId) ?? "";
    if (!isAddress(winnerAddr)) {
      const { data: profile } = await adminClient
        .from("profiles").select("wallet_address").eq("user_id", winnerUserId).maybeSingle();
      winnerAddr = normAddr(profile?.wallet_address);
    }
    if (!isAddress(winnerAddr)) return reject("Winner payout wallet not found", 400);

    // ── Escrow / token config ────────────────────────────────────────────────
    const escrowKey = (Deno.env.get("ESCROW_PRIVATE_KEY") ?? "").trim();
    const tokenAddr = normAddr(Deno.env.get("GULAG_TOKEN") ?? Deno.env.get("FIGHT10_TOKEN"));
    if (!escrowKey || !isAddress(tokenAddr)) return reject("Escrow configuration missing", 500);

    const rpc = createRpcPool();
    let escrowKeypair: Keypair;
    try { escrowKeypair = loadEscrowKeypair(escrowKey); }
    catch { return reject("Escrow key is malformed", 500); }
    const escrowAddr = escrowKeypair.publicKey.toBase58();

    const mint         = new PublicKey(tokenAddr);
    const escrowPubkey = escrowKeypair.publicKey;
    // Detect the mint's token program (classic SPL Token or Token-2022). It is
    // part of an ATA's derivation seeds and must be passed to every SPL
    // instruction below, or a Token-2022 mint's payout is built against the
    // wrong (nonexistent) escrow/winner ATA and the transfer fails on-chain.
    const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
    const CLASSIC_TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    const mintAcctInfo = await rpc.run((c) => c.getAccountInfo(mint));
    const tokenProgramId = mintAcctInfo?.owner?.equals(TOKEN_2022_PROGRAM_ID)
      ? TOKEN_2022_PROGRAM_ID : CLASSIC_TOKEN_PROGRAM_ID;
    console.log(`[f10treasurer] token program ${tokenProgramId.toBase58()} for mint ${tokenAddr}`);
    const escrowAta    = getAssociatedTokenAddressSync(mint, escrowPubkey, false, tokenProgramId);

    // ── Enforce the frozen economic contract (P1) ────────────────────────────
    // The match snapshotted the token mint, cluster, and escrow wallet that
    // applied when players deposited (join_pvp_match). If the live config has
    // since drifted — a token/escrow change, a cluster change — refuse to pay:
    // the deposits were made against a DIFFERENT contract. Only enforced when a
    // snapshot exists (matches created before the columns keep the old behaviour).
    const snapToken  = normAddr(matchRow.token_address);
    const snapEscrow = normAddr(matchRow.escrow_wallet);
    if (snapToken && snapToken !== tokenAddr) {
      return reject("Token mint changed since match entry — payout blocked", 409);
    }
    if (snapEscrow && snapEscrow !== escrowAddr) {
      return reject("Escrow wallet changed since match entry — payout blocked", 409);
    }
    if (matchRow.chain_id != null && Number(matchRow.chain_id) !== NETWORK.chainId) {
      return reject("Cluster changed since match entry — payout blocked", 409);
    }

    // ── Resolve token decimals → exact entry-fee amount ─────────────────────
    // Done early so the same values are reused for both deposit verification
    // and the payout transfer.
    const supply = await rpc.run((c) => c.getTokenSupply(mint));
    const decimals = Number(supply.value.decimals);
    // Entry fee + winner share are frozen onto the match when it is created
    // (join_pvp_match snapshots pvp_config), so a later admin config edit can
    // never change how THIS match's deposits are verified or its prize is
    // computed (#4). Prefer that snapshot; fall back to live pvp_config for
    // matches created before the snapshot columns existed, then to the
    // historical literals so a DB blip never strands a payout.
    const { data: cfg } = await adminClient
      .from("pvp_config").select("entry_fee_tokens, winner_share_bps").maybeSingle();
    const entryFeeTokens = Number(matchRow.entry_fee_tokens) > 0 ? Number(matchRow.entry_fee_tokens)
      : Number(cfg?.entry_fee_tokens) > 0 ? Number(cfg.entry_fee_tokens) : 10000;
    const winnerShareBps = Number(matchRow.winner_share_bps) > 0 ? Number(matchRow.winner_share_bps)
      : Number(cfg?.winner_share_bps) > 0 ? Number(cfg.winner_share_bps) : 9000;
    const entryFeeRaw = BigInt(entryFeeTokens) * BigInt(10) ** BigInt(decimals);

    // ── Reconcile any already-recorded payout against the chain (P0) ─────────
    // A row can already carry a real signature if a prior attempt persisted it
    // (we write signature+blockhash BEFORE broadcasting). Decide what to do by
    // looking at the chain, NEVER by blindly clearing the slot or re-sending:
    //   • confirmed  → idempotent success (adopt the existing tx)
    //   • failed     → no tokens moved; clear the slot and fall through to resend
    //   • not found  → only resend if the recorded blockhash has EXPIRED. While
    //                  it is still valid the recorded tx may yet land, so a
    //                  re-send with a new blockhash could double-pay — refuse.
    //                  An expired blockhash can never be committed, so a resend is
    //                  safe (Solana's equivalent of "the nonce is still free").
    // If the payouts ledger already has a row for this match, the prize was
    // paid — return it and never re-send, whatever matches.payout_tx says.
    {
      const { data: ledgerRow, error: ledgerLookupErr } = await adminClient
        .from("payouts").select("payout_tx").eq("match_id", matchId).maybeSingle();
      if (ledgerLookupErr) return reject("Could not check the payout ledger — try again shortly", 503);
      if (ledgerRow?.payout_tx) {
        const totalRaw0        = BigInt(players.length) * entryFeeRaw;
        const winnerAmountRaw0 = (totalRaw0 * BigInt(winnerShareBps)) / BigInt(10000);
        console.log(`[f10treasurer] match=${matchId} already has payout ${ledgerRow.payout_tx} in payouts ledger`);
        return { status: 200, body: { ok: true, payout_tx: ledgerRow.payout_tx, winner_amount: winnerAmountRaw0.toString(), num_players: players.length, decimals, confirmed: true } };
      }
    }

    const recordedTx = String(matchRow.payout_tx ?? "");
    if (recordedTx && recordedTx !== "pending") {
      const totalRaw        = BigInt(players.length) * entryFeeRaw;
      const winnerAmountRaw = (totalRaw * BigInt(winnerShareBps)) / BigInt(10000);
      const lookup = await lookupRecordedTx(rpc, recordedTx);
      const parsed = lookup.state === "confirmed" ? (lookup.parsed ?? { meta: {} }) : null;
      if (lookup.state === "confirmed") {
        // Already paid. Make sure the audit row exists, then report success.
        const { error: ledgerErr } = await adminClient.from("payouts").upsert({
          match_id: matchId, winner_user_id: winnerUserId, payout_tx: recordedTx,
          amount_raw: winnerAmountRaw.toString(), decimals, num_players: players.length,
        }, { onConflict: "match_id" });
        if (ledgerErr) console.error("payouts upsert (reconcile) failed (non-fatal):", ledgerErr);
        console.log(`[f10treasurer] reconciled match=${matchId} tx=${recordedTx} already confirmed`);
        return { status: 200, body: { ok: true, payout_tx: recordedTx, winner_amount: winnerAmountRaw.toString(), num_players: players.length, decimals, confirmed: true } };
      }
      if (lookup.state === "failed") {
        // Failed on-chain — no tokens moved. Clear only THIS record and resend.
        await adminClient.from("matches")
          .update({ payout_tx: null, payout_blockhash: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", recordedTx);
      } else if (lookup.state === "unknown") {
        // RPC trouble: we cannot prove the recorded tx is absent. Never clear.
        return reject(
          `Could not verify the recorded payout (${recordedTx}) on-chain right now. Try again shortly.`,
          503,
        );
      } else {
        // Definitively not found. Decide by whether the recorded blockhash is still valid.
        // While valid, the recorded tx may still confirm, so re-sending risks a
        // second transfer — refuse. If we can't determine the blockhash, refuse
        // too (safe default). An expired blockhash → the recorded tx can never
        // land → safe to clear and resend below.
        const recordedBlockhash = matchRow.payout_blockhash as string | null;
        const stillValid = recordedBlockhash
          ? await rpc.run((c) => c.isBlockhashValid(recordedBlockhash, { commitment: "confirmed" }))
              .then((r: any) => r?.value ?? true).catch(() => true)
          : true;
        if (stillValid) {
          return reject(
            `A payout for this match is already in flight (${recordedTx}). Wait for it to confirm before retrying.`,
            409,
          );
        }
        await adminClient.from("matches")
          .update({ payout_tx: null, payout_blockhash: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", recordedTx);
      }
    }

    // ── Verify each deposit tx succeeded and paid escrow ─────────────────────
    // Instruction-level check (mirrors f10join): confirm each player authorised a
    // transfer of the entry fee from their wallet into the escrow token account.
    // Validates the amount sent (pre-fee), so it stays correct on a Token-2022
    // mint with a transfer fee — a confirmed-but-unrelated signature cannot pass.
    // All fetches run in parallel to minimise latency.
    const escrowAtaStr = escrowAta.toBase58();
    const tokenProgStr = tokenProgramId.toBase58();
    const depositTxs = players.map((p: any) => p.deposit_tx as string);
    const parsedDeposits = await Promise.all(depositTxs.map((tx) => getParsedTx(rpc, tx)));

    for (let i = 0; i < depositTxs.length; i++) {
      const parsed = parsedDeposits[i];
      if (!parsed) return reject(`Deposit ${i + 1} not found on-chain`, 400);
      if (parsed.meta?.err) return reject(`Deposit ${i + 1} failed on-chain`, 400);

      const expectedSender = walletByUser.get(players[i].user_id) ?? "";
      if (!isAddress(expectedSender)) return reject(`Deposit ${i + 1}: depositing wallet was not recorded at join time`, 400);

      if (!txAuthorizesDeposit(parsed, escrowAtaStr, expectedSender, tokenProgStr, entryFeeRaw.toString())) {
        console.error(`Deposit ${i + 1} verification failed`, JSON.stringify({
          expectedSender, escrowAddr, escrowAta: escrowAtaStr, tokenAddr, tokenProgram: tokenProgStr,
          entryFee: entryFeeRaw.toString(),
          escrowDelta: ownerMintDelta(parsed.meta, escrowAddr, tokenAddr).toString(),
          senderDelta: ownerMintDelta(parsed.meta, expectedSender, tokenAddr).toString(),
        }));
        return reject(
          `Deposit ${i + 1} does not contain a valid $GULAG transfer from the player to escrow`,
          400,
        );
      }
    }

    // ── Atomically reserve the payout slot ───────────────────────────────────
    // Winner path uses claim_payout_slot (keys on auth.uid() via the winner's
    // JWT); the reconciler uses claim_payout_slot_service (service role, winner
    // read from the row). Both do a single UPDATE … WHERE payout_tx IS NULL, so
    // only one concurrent caller can proceed to send a transaction.
    const { data: slotOk, error: slotErr } = serviceClaim
      ? await adminClient.rpc("claim_payout_slot_service", { p_match_id: matchId })
      : await opts.userClient.rpc("claim_payout_slot", { p_match_id: matchId });
    if (slotErr) return reject("Could not reserve payout slot", 500);
    if (!slotOk) return reject("Prize already claimed", 409);
    slotClaimed = true;

    // ── Serialise escrow usage across matches (#6) ───────────────────────────
    // Two concurrent payouts would both spend from the same escrow token account
    // on the same blockhash. Hold a durable single-flight lock across signing +
    // broadcast, then release it the instant the tx is in flight. The lock's TTL
    // lets a crashed holder self-heal.
    escrowLockHolder = `${matchId}:${crypto.randomUUID()}`;
    for (let attempt = 0; ; attempt++) {
      const { data: got } = await adminClient.rpc("begin_escrow_payout", { p_holder: escrowLockHolder, p_ttl_seconds: 90 });
      if (got === true) { escrowLocked = true; break; }
      if (attempt >= 20) {
        // Couldn't get the escrow lock and nothing was broadcast — release our
        // reservation so the winner can retry cleanly instead of waiting out the
        // 10-minute stale-'pending' window.
        try {
          await adminClient.from("matches")
            .update({ payout_tx: null, payout_blockhash: null, payout_claimed_at: null })
            .eq("id", matchId).eq("payout_tx", "pending");
        } catch (_) { /* best-effort; stale-'pending' auto-releases after 10 min */ }
        slotClaimed = false;
        return reject("Another payout is in progress — please retry in a moment", 503);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }

    // ── On-chain token transfer ───────────────────────────────────────────────
    const totalRaw        = BigInt(players.length) * entryFeeRaw;
    const winnerAmountRaw = (totalRaw * BigInt(winnerShareBps)) / BigInt(10000);

    // Lease one connection for the whole sign + broadcast + confirm sequence.
    const payConn      = rpc.lease();
    const winnerPubkey = new PublicKey(winnerAddr);
    const winnerAta    = getAssociatedTokenAddressSync(mint, winnerPubkey, false, tokenProgramId);

    // #P0 (persist BEFORE broadcast): build + SIGN the transfer WITHOUT sending
    // it, so we know its exact signature and blockhash up front. Create the
    // winner's token account if needed (idempotent; escrow pays rent), then
    // transferChecked binds the mint + decimals. The blockhash is fetched here
    // while we still hold the escrow lock.
    const { blockhash, lastValidBlockHeight } = await payConn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: escrowPubkey, blockhash, lastValidBlockHeight });
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(escrowPubkey, winnerAta, winnerPubkey, mint, tokenProgramId),
      createTransferCheckedInstruction(escrowAta, mint, winnerAta, escrowPubkey, winnerAmountRaw, decimals, [], tokenProgramId),
    );
    tx.sign(escrowKeypair);
    const rawTx = tx.serialize();
    const payoutSig = bs58.encode(tx.signature!);

    // Record the signed signature + blockhash, advancing our reservation from
    // 'pending' to the real tx BEFORE it hits the network. If this write can't be
    // made durable we throw WITHOUT broadcasting — no transfer is sent — and the
    // catch block releases the escrow lock and the still-'pending' slot for a
    // clean retry. Because the signature is on record before broadcast, any later
    // crash leaves a row the reconcile step above resolves against the chain,
    // never a silent broadcast the DB knows nothing about. A Solana runtime
    // dedupes by signature, so re-broadcasting the SAME bytes can execute at most
    // once.
    let hashWritten = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
      const { data: rows, error: writeErr } = await adminClient
        .from("matches")
        .update({ payout_tx: payoutSig, payout_blockhash: blockhash })
        .eq("id", matchId).eq("payout_tx", "pending")
        .select("id");
      if (!writeErr && rows && rows.length === 1) { hashWritten = true; break; }
      if (writeErr) console.error(`DB pre-broadcast write attempt ${attempt + 1} failed:`, writeErr);
    }
    if (!hashWritten) {
      throw new Error("Could not record payout before sending — no transfer was broadcast; please retry");
    }
    slotClaimed = false; // slot now holds the real signature, not 'pending'

    // Signature + blockhash are durably recorded — NOW broadcast the signed tx.
    await payConn.sendRawTransaction(rawTx, { skipPreflight: false, preflightCommitment: "confirmed" });
    broadcast = true;

    // Tx broadcast — release the escrow lock so other matches can proceed in
    // parallel. The confirm poll below does not need it.
    if (escrowLocked) {
      escrowLocked = false;
      try { await adminClient.rpc("end_escrow_payout", { p_holder: escrowLockHolder }); }
      catch (_) { /* best-effort; the lock's TTL frees it anyway */ }
    }

    // Poll for on-chain confirmation. A runtime ERROR is definitive (no tokens
    // moved), so we clear the recorded signature and let the winner retry. A
    // TIMEOUT is NOT definitive — the tx may still confirm — so we keep the
    // signature and report it as sent-but-pending rather than risk a double
    // transfer.
    const deadline = Date.now() + 90000;
    let confirmed = false;
    let failed = false;
    while (Date.now() < deadline) {
      const { value } = await payConn.getSignatureStatuses([payoutSig], { searchTransactionHistory: true }).catch(() => ({ value: [null] }));
      const st = value?.[0];
      if (st) {
        if (st.err) { failed = true; break; }
        if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") { confirmed = true; break; }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (failed) {
      // Only clear the record we actually wrote, and only because the failure is
      // proof no tokens moved. Guarded on the exact signature so we never wipe an
      // unrelated later claim.
      try {
        await adminClient.from("matches")
          .update({ payout_tx: null, payout_blockhash: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", payoutSig);
      } catch (_) { /* best-effort */ }
      return reject("Payout tx failed on-chain: " + payoutSig, 502);
    }

    // Record a durable payout row (audit trail + the explorer link the client
    // shows in the victory screen and match history). Best-effort and idempotent
    // (upsert on match_id) — matches.payout_tx remains the source of truth, so a
    // failure here must not fail an already-broadcast payout.
    // supabase-js reports failures via the returned error, not by throwing —
    // check it explicitly or a failed ledger write vanishes without a trace.
    const { error: ledgerErr } = await adminClient.from("payouts").upsert({
      match_id: matchId,
      winner_user_id: winnerUserId,
      payout_tx: payoutSig,
      amount_raw: winnerAmountRaw.toString(),
      decimals,
      num_players: players.length,
    }, { onConflict: "match_id" });
    if (ledgerErr) console.error("payouts insert failed (non-fatal):", ledgerErr);

    console.log(`[f10treasurer] paid match=${matchId} tx=${payoutSig} amount=${winnerAmountRaw.toString()} players=${players.length} confirmed=${confirmed}`);
    return { status: 200, body: { ok: true, payout_tx: payoutSig, winner_amount: winnerAmountRaw.toString(), num_players: players.length, decimals, confirmed } };
  } catch (err) {
    console.error("Payout error:", err);

    // Release the escrow lock if we still hold it (error before/around broadcast).
    if (escrowLocked && escrowLockHolder) {
      try { await adminClient.rpc("end_escrow_payout", { p_holder: escrowLockHolder }); }
      catch (_) { /* best-effort; the TTL will free it anyway */ }
    }

    // Only release the payout slot if the tx was NOT broadcast. Once broadcast,
    // clearing the slot would let a retry send a SECOND transfer (double-pay);
    // that case keeps the slot and requires manual admin resolution.
    if (slotClaimed && !broadcast && matchId) {
      try {
        await adminClient.from("matches")
          .update({ payout_tx: null, payout_blockhash: null, payout_claimed_at: null })
          .eq("id", matchId)
          .eq("payout_tx", "pending");
      } catch (_) { /* best-effort */ }
    }

    return { status: 500, body: { ok: false, error: String(err) } };
  }
}

// ===========================================================================
// Reconciler — drains the durable payout_jobs queue with the service-role slot
// claim. DISABLED unless RECONCILE_SECRET is set (and sent as X-Reconcile-Secret),
// so a deploy never auto-moves money: an operator enables it deliberately after
// validating in staging, then schedules it (e.g. pg_cron → net.http_post, or an
// external scheduler) to poll every minute or two.
// ===========================================================================
async function handleReconcile(req: Request, url: URL, adminClient: any): Promise<Response> {
  const secret = (Deno.env.get("RECONCILE_SECRET") ?? "").trim();
  if (!secret) return errorResponse("Reconciler disabled — set the RECONCILE_SECRET secret to enable", 503);
  if ((req.headers.get("x-reconcile-secret") ?? "") !== secret) return errorResponse("Unauthorized", 401);

  const limRaw = Number(url.searchParams.get("limit") ?? "5");
  const limit = Math.max(1, Math.min(25, Number.isFinite(limRaw) ? Math.trunc(limRaw) : 5));

  const { data: jobs, error: jobsErr } = await adminClient.rpc("claim_payout_jobs", { p_limit: limit, p_stale_seconds: 300 });
  if (jobsErr) return errorResponse("Could not claim payout jobs: " + (jobsErr.message ?? String(jobsErr)), 500);

  const results: any[] = [];
  for (const job of (jobs ?? [])) {
    const matchId = job.match_id as string;
    let ok = false;
    let detail = "";
    try {
      const r = await processPayout({ adminClient, matchId, serviceClaim: true });
      ok = r.status === 200 && r.body?.ok === true;
      detail = ok ? (r.body?.payout_tx ?? "") : (r.body?.error ?? `status ${r.status}`);
    } catch (err) {
      detail = String(err);
    }
    // Record the outcome: success → job done; anything else → requeue with
    // backoff (or 'failed' after enough attempts). A transient "already in
    // flight" (409) simply backs off and retries later — never a double-pay,
    // because processPayout refuses to re-send while a blockhash is still valid.
    try {
      await adminClient.rpc("complete_payout_job", {
        p_match_id: matchId, p_ok: ok, p_error: ok ? null : detail.slice(0, 500),
      });
    } catch (e) {
      console.error(`[f10treasurer] complete_payout_job failed match=${matchId}:`, e);
    }
    results.push({ match_id: matchId, ok, detail });
  }

  console.log(`[f10treasurer] reconcile drained=${results.length} ok=${results.filter((r) => r.ok).length}`);
  return jsonResponse({ ok: true, processed: results.length, results });
}

// ---------------------------------------------------------------------------
// X Layer payout. Same slot claim, escrow lock, and persist-BEFORE-broadcast
// invariant as the Solana path. Double-pay protection is nonce-based: a
// recorded hash is resent only when that nonce is still free (pending count).
// ---------------------------------------------------------------------------
const XL_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const XL_ERC20_ABI = [
  "function transfer(address to, uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
];
const normEvm = (w?: string | null) => ((w ?? "").trim().split(":").pop() ?? "").trim().toLowerCase();
const isEvmAddress = (a: string) => /^0x[0-9a-f]{40}$/.test(a);
const isEvmTxHash = (h: string) => /^0x[0-9a-f]{64}$/.test(h);
const topicToAddr = (t?: string) => (t ? "0x" + t.slice(-40).toLowerCase() : "");
const receiptOk = (status: unknown) => status === 1 || status === 1n || status === "0x1";

function xlayerNetwork() {
  const net = (Deno.env.get("XLAYER_NETWORK") ?? "testnet").trim().toLowerCase();
  const mainnet = net === "mainnet";
  const chainId = Number(Deno.env.get("XLAYER_CHAIN_ID") ?? (mainnet ? 196 : 1952));
  const rpcUrl = (Deno.env.get("XLAYER_RPC_URL") ?? "").trim()
    || (mainnet ? "https://rpc.xlayer.tech" : "https://testrpc.xlayer.tech/terigon");
  return { chainId, rpcUrl };
}
function loadXlayerWallet(raw: string): Wallet {
  const s = raw.trim();
  return new Wallet(s.startsWith("0x") ? s : "0x" + s);
}
function receiptHasDeposit(receipt: any, tokenAddr: string, sender: string, escrow: string, amount: bigint): boolean {
  const logs = receipt?.logs ?? [];
  return logs.some((log: any) =>
    (log.address ?? "").toLowerCase() === tokenAddr &&
    String(log.topics?.[0] ?? "").toLowerCase() === XL_TRANSFER_TOPIC &&
    topicToAddr(log.topics?.[1]) === sender &&
    topicToAddr(log.topics?.[2]) === escrow &&
    BigInt(log.data ?? "0x0") === amount
  );
}

async function processXlayerPayout(opts: {
  adminClient: any;
  matchId: string;
  serviceClaim: boolean;
  actorUserId?: string | null;
  userClient?: any;
  matchRow: any;
}): Promise<PayoutOutcome> {
  const { adminClient, matchId, serviceClaim, matchRow } = opts;
  const reject = (message: string, status: number): PayoutOutcome => {
    console.error(`[f10treasurer:xlayer] reject status=${status} match=${matchId} reason=${message}`);
    return { status, body: { ok: false, error: message } };
  };

  let slotClaimed = false;
  let broadcast = false;
  let escrowLocked = false;
  let escrowLockHolder = "";

  try {
    const winnerUserId = serviceClaim ? matchRow.winner_user_id : opts.actorUserId;
    if (!serviceClaim && matchRow.winner_user_id !== opts.actorUserId) {
      return reject("Only the winner may claim", 403);
    }
    if (!winnerUserId) return reject("Match has no winner to pay", 400);

    const { data: players, error: playersErr } = await adminClient
      .from("match_players").select("user_id, deposit_tx, deposit_wallet").eq("match_id", matchId);
    if (playersErr || !players) return reject("Could not fetch match players", 500);
    if (players.some((p: any) => !p.deposit_tx)) return reject("player(s) have not deposited", 400);

    const walletByUser = new Map<string, string>(
      players.map((p: any) => [p.user_id, normEvm(p.deposit_wallet)]),
    );
    let winnerAddr = walletByUser.get(winnerUserId) ?? "";
    if (!isEvmAddress(winnerAddr)) {
      const { data: profile } = await adminClient
        .from("profiles").select("wallet_address").eq("user_id", winnerUserId).maybeSingle();
      winnerAddr = normEvm(profile?.wallet_address);
    }
    if (!isEvmAddress(winnerAddr)) return reject("Winner payout wallet not found", 400);

    const escrowKey = (Deno.env.get("XLAYER_ESCROW_PRIVATE_KEY") ?? "").trim();
    const tokenAddr = normEvm(Deno.env.get("XLAYER_TOKEN"));
    if (!escrowKey || !isEvmAddress(tokenAddr)) return reject("X Layer escrow configuration missing", 500);

    let escrowWallet: Wallet;
    try { escrowWallet = loadXlayerWallet(escrowKey); }
    catch { return reject("X Layer escrow key is malformed", 500); }
    const escrowAddr = escrowWallet.address.toLowerCase();

    const net = xlayerNetwork();
    const snapToken = normEvm(matchRow.token_address);
    const snapEscrow = normEvm(matchRow.escrow_wallet);
    if (snapToken && snapToken !== tokenAddr) return reject("Token changed since match entry — payout blocked", 409);
    if (snapEscrow && snapEscrow !== escrowAddr) return reject("Escrow wallet changed since match entry — payout blocked", 409);
    if (matchRow.chain_id != null && Number(matchRow.chain_id) !== net.chainId) {
      return reject("X Layer network changed since match entry — payout blocked", 409);
    }

    const provider = new JsonRpcProvider(net.rpcUrl, net.chainId, { staticNetwork: true });
    const liveChain = Number(await provider.send("eth_chainId", []));
    if (liveChain !== net.chainId) return reject("X Layer RPC is not on the configured chain", 500);

    const tokenRead = new Contract(tokenAddr, XL_ERC20_ABI, provider);
    const decimals = Number(await tokenRead.decimals());
    const { data: cfg } = await adminClient
      .from("pvp_config").select("entry_fee_tokens, winner_share_bps").maybeSingle();
    const entryFeeTokens = Number(matchRow.entry_fee_tokens) > 0 ? Number(matchRow.entry_fee_tokens)
      : Number(cfg?.entry_fee_tokens) > 0 ? Number(cfg.entry_fee_tokens) : 10000;
    const winnerShareBps = Number(matchRow.winner_share_bps) > 0 ? Number(matchRow.winner_share_bps)
      : Number(cfg?.winner_share_bps) > 0 ? Number(cfg.winner_share_bps) : 9000;
    const entryFeeRaw = BigInt(entryFeeTokens) * BigInt(10) ** BigInt(decimals);
    const totalRaw = BigInt(players.length) * entryFeeRaw;
    const winnerAmountRaw = (totalRaw * BigInt(winnerShareBps)) / BigInt(10000);

    {
      const { data: ledgerRow, error: ledgerLookupErr } = await adminClient
        .from("payouts").select("payout_tx").eq("match_id", matchId).maybeSingle();
      if (ledgerLookupErr) return reject("Could not check the payout ledger — try again shortly", 503);
      if (ledgerRow?.payout_tx) {
        return { status: 200, body: { ok: true, payout_tx: ledgerRow.payout_tx, winner_amount: winnerAmountRaw.toString(), num_players: players.length, decimals, confirmed: true } };
      }
    }

    const recordedTx = String(matchRow.payout_tx ?? "").toLowerCase();
    if (recordedTx && recordedTx !== "pending") {
      if (!isEvmTxHash(recordedTx)) {
        return reject(`Recorded payout ${recordedTx} is not an X Layer transaction — resolve manually`, 409);
      }
      let receipt: any;
      try { receipt = await provider.getTransactionReceipt(recordedTx); }
      catch { return reject(`Could not verify the recorded payout (${recordedTx}) on-chain right now. Try again shortly.`, 503); }
      if (receipt && receiptOk(receipt.status)) {
        await adminClient.from("payouts").upsert({
          match_id: matchId, winner_user_id: winnerUserId, payout_tx: recordedTx,
          amount_raw: winnerAmountRaw.toString(), decimals, num_players: players.length, chain: "xlayer",
        }, { onConflict: "match_id" });
        return { status: 200, body: { ok: true, payout_tx: recordedTx, winner_amount: winnerAmountRaw.toString(), num_players: players.length, decimals, confirmed: true } };
      }
      if (receipt && !receiptOk(receipt.status)) {
        await adminClient.from("matches")
          .update({ payout_tx: null, payout_nonce: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", recordedTx);
      } else {
        // Not mined. Resend only if the recorded nonce is still free, including
        // the mempool ("pending"). A spent nonce means the tx may still land.
        let escrowNonce: number | null = null;
        try { escrowNonce = await provider.getTransactionCount(escrowAddr, "pending"); }
        catch { escrowNonce = null; }
        const recordedNonce = matchRow.payout_nonce == null ? null : Number(matchRow.payout_nonce);
        if (escrowNonce == null || recordedNonce == null || escrowNonce > recordedNonce) {
          return reject(`A payout for this match is already in flight (${recordedTx}). Wait for it to confirm before retrying.`, 409);
        }
        await adminClient.from("matches")
          .update({ payout_tx: null, payout_nonce: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", recordedTx);
      }
    }

    for (let i = 0; i < players.length; i++) {
      const tx = String(players[i].deposit_tx).trim().toLowerCase();
      if (!isEvmTxHash(tx)) return reject(`Deposit ${i + 1} is not an X Layer transaction hash`, 400);
      let receipt: any;
      try { receipt = await provider.getTransactionReceipt(tx); }
      catch { return reject(`Could not verify deposit ${i + 1} on-chain right now`, 503); }
      if (!receipt) return reject(`Deposit ${i + 1} not found on-chain`, 400);
      if (!receiptOk(receipt.status)) return reject(`Deposit ${i + 1} failed on-chain`, 400);
      const expectedSender = walletByUser.get(players[i].user_id) ?? "";
      if (!isEvmAddress(expectedSender)) return reject(`Deposit ${i + 1}: depositing wallet was not recorded at join time`, 400);
      if (!receiptHasDeposit(receipt, tokenAddr, expectedSender, escrowAddr, entryFeeRaw)) {
        return reject(`Deposit ${i + 1} does not contain a valid $GULAG transfer from the player to escrow`, 400);
      }
    }

    const { data: slotOk, error: slotErr } = serviceClaim
      ? await adminClient.rpc("claim_payout_slot_service", { p_match_id: matchId })
      : await opts.userClient.rpc("claim_payout_slot", { p_match_id: matchId });
    if (slotErr) return reject("Could not reserve payout slot", 500);
    if (!slotOk) return reject("Prize already claimed", 409);
    slotClaimed = true;

    escrowLockHolder = `${matchId}:${crypto.randomUUID()}`;
    for (let attempt = 0; ; attempt++) {
      const { data: got } = await adminClient.rpc("begin_escrow_payout", { p_holder: escrowLockHolder, p_ttl_seconds: 90 });
      if (got === true) { escrowLocked = true; break; }
      if (attempt >= 20) {
        try {
          await adminClient.from("matches")
            .update({ payout_tx: null, payout_nonce: null, payout_claimed_at: null })
            .eq("id", matchId).eq("payout_tx", "pending");
        } catch (_) { /* best-effort */ }
        slotClaimed = false;
        return reject("Another payout is in progress — please retry in a moment", 503);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }

    const signer = escrowWallet.connect(provider);
    const token = new Contract(tokenAddr, XL_ERC20_ABI, signer);
    const txData = await token.transfer.populateTransaction(winnerAddr, winnerAmountRaw);
    const populated = await signer.populateTransaction(txData);
    const payoutNonce = Number(populated.nonce);
    const signedRaw = await signer.signTransaction(populated);
    const payoutSig = keccak256(signedRaw).toLowerCase();

    let hashWritten = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
      const { data: rows, error: writeErr } = await adminClient
        .from("matches")
        .update({ payout_tx: payoutSig, payout_nonce: payoutNonce })
        .eq("id", matchId).eq("payout_tx", "pending")
        .select("id");
      if (!writeErr && rows && rows.length === 1) { hashWritten = true; break; }
    }
    if (!hashWritten) {
      throw new Error("Could not record payout before sending — no transfer was broadcast; please retry");
    }
    slotClaimed = false;

    await provider.broadcastTransaction(signedRaw);
    broadcast = true;

    if (escrowLocked) {
      escrowLocked = false;
      try { await adminClient.rpc("end_escrow_payout", { p_holder: escrowLockHolder }); }
      catch (_) { /* best-effort */ }
    }

    const deadline = Date.now() + 90000;
    let confirmed = false;
    let reverted = false;
    while (Date.now() < deadline) {
      const receipt = await provider.getTransactionReceipt(payoutSig).catch(() => null);
      if (receipt) {
        if (!receiptOk(receipt.status)) { reverted = true; break; }
        confirmed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (reverted) {
      try {
        await adminClient.from("matches")
          .update({ payout_tx: null, payout_nonce: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", payoutSig);
      } catch (_) { /* best-effort */ }
      return reject("Payout tx reverted on-chain: " + payoutSig, 502);
    }

    const { error: ledgerErr } = await adminClient.from("payouts").upsert({
      match_id: matchId,
      winner_user_id: winnerUserId,
      payout_tx: payoutSig,
      amount_raw: winnerAmountRaw.toString(),
      decimals,
      num_players: players.length,
      chain: "xlayer",
    }, { onConflict: "match_id" });
    if (ledgerErr) console.error("xlayer payouts insert failed (non-fatal):", ledgerErr);

    return { status: 200, body: { ok: true, payout_tx: payoutSig, winner_amount: winnerAmountRaw.toString(), num_players: players.length, decimals, confirmed } };
  } catch (err) {
    console.error("X Layer payout error:", err);
    if (escrowLocked && escrowLockHolder) {
      try { await adminClient.rpc("end_escrow_payout", { p_holder: escrowLockHolder }); }
      catch (_) { /* best-effort */ }
    }
    if (slotClaimed && !broadcast && matchId) {
      try {
        await adminClient.from("matches")
          .update({ payout_tx: null, payout_nonce: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", "pending");
      } catch (_) { /* best-effort */ }
    }
    return { status: 500, body: { ok: false, error: String(err) } };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const url = new URL(req.url);

  // Unauthenticated health probe (…/f10treasurer?health=1). Used by the ops
  // dashboard's "Edge functions" tab to check reachability + report whether the
  // payout config is wired up. Reports only booleans / the escrow's PUBLIC
  // address (derived from the key) — the private key itself is never exposed.
  if (url.searchParams.has("health")) {
    let escrowAddr: string | null = null;
    const escrowKey = (Deno.env.get("ESCROW_PRIVATE_KEY") ?? "").trim();
    if (escrowKey) {
      try {
        escrowAddr = loadEscrowKeypair(escrowKey).publicKey.toBase58();
      } catch (_) { /* malformed key — report as configured-but-invalid below */ }
    }
    return jsonResponse({
      ok: true,
      service: "f10treasurer",
      time: new Date().toISOString(),
      config: {
        escrow_key_set: !!escrowKey,
        escrow_wallet:  escrowAddr,
        token:          normAddr(Deno.env.get("GULAG_TOKEN") ?? Deno.env.get("FIGHT10_TOKEN")) || null,
        rpc_endpoints:  getRpcUrls().length,
        app_origin_set: !!appOrigin,
        reconciler_enabled: !!(Deno.env.get("RECONCILE_SECRET") ?? "").trim(),
        xlayer_escrow_key_set: !!(Deno.env.get("XLAYER_ESCROW_PRIVATE_KEY") ?? "").trim(),
        xlayer_token: ((Deno.env.get("XLAYER_TOKEN") ?? "").trim().split(":").pop() ?? "").trim().toLowerCase() || null,
      },
    });
  }

  const supabaseUrl      = Deno.env.get("SUPABASE_URL")!;
  const supabaseAnonKey  = Deno.env.get("SUPABASE_ANON_KEY")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  // Background reconciler (service-authenticated, no winner JWT).
  if (url.searchParams.has("reconcile")) {
    const adminClient = createClient(supabaseUrl, supabaseServiceKey);
    return handleReconcile(req, url, adminClient);
  }

  // ── Winner-initiated claim ─────────────────────────────────────────────────
  let matchId = "";
  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return errorResponse("Missing Authorization header", 401);

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: authError } = await userClient.auth.getUser();
    if (authError || !user) return errorResponse("Unauthorized", 401);

    const adminClient = createClient(supabaseUrl, supabaseServiceKey);
    const body = await req.json();
    matchId = body?.match_id;
    if (!matchId) return errorResponse("match_id is required", 400);
    console.log(`[f10treasurer] claim start match=${matchId} user=${user.id}`);

    // processPayout already logs any rejection (with the match id), so return its
    // structured result straight through — no second log line.
    const { status, body: payload } = await processPayout({
      adminClient, matchId, serviceClaim: false, actorUserId: user.id, userClient,
    });
    return jsonResponse(payload, status);
  } catch (err) {
    console.error("Payout handler error:", err);
    return errorResponse(String(err), 500, matchId);
  }
});
