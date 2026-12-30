// ============================================================================
// f10admin — internal operations dashboard gateway.
//
// One authenticated, admin-gated endpoint the operator UI (src/admin.js) calls
// to (a) READ every operational queue that can leave a real user stuck, and
// (b) RESOLVE them — so nobody has to open the Supabase table editor by hand.
//
// Queues surfaced:
//   • disputed matches            (matches.status = 'disputed')
//   • integrity flags             (integrity_signals)
//   • payout pending              (finished + winner, payout_tx null / 'pending')
//   • payout failed / stuck       (payout_tx = 'pending' older than the retry window)
//   • consumed deposits           (consumed_deposits ledger)
//   • stale waiting rooms         (status = 'waiting', open past a grace window)
//   • banned users                (banned_users)
//   • manual review notes         (review_notes)
//
// Monitoring + config (read/write) actions the UI also calls here:
//   • db_stats          database health snapshot (admin_db_stats RPC)
//   • functions_health  pings each edge function's ?health=1 probe
//   • get_config        reads pvp_config / match_config / maintain
//   • set_config        edits those static constants (audited via review_notes)
//   • get_deployment    read-only on-chain / env constants (mint, escrow, RPC,
//                        network, CORS) — booleans + public addresses only
//   • db_export         JSON snapshot of one table / the whole schema (download)
//   • db_wipe           TRUNCATE one table / every table (typed confirmation)
//
// Auth model: mirrors f10join / f10treasurer. The caller's JWT is verified
// (userClient.auth.getUser()); the user id is then checked against the
// ADMIN_USER_IDS allowlist (and optionally ADMIN_WALLETS). Everything the
// endpoint reads/writes runs through the service-role client, so admin identity
// lives entirely in the function's env — no admin flag in the database, nothing
// for a browser to escalate. Non-admins get 403.
//
// Required Supabase secrets:
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY (auto-provided)
//   ADMIN_USER_IDS   comma-separated auth user UUIDs allowed to use this tool
//   ADMIN_WALLETS    (optional) comma-separated wallet addresses, also allowed
//   APP_ORIGIN       (recommended) locks CORS to the game origin
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { Connection, Keypair, PublicKey, Transaction } from "npm:@solana/web3.js@1.95.4";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "npm:@solana/spl-token@0.4.9";
import bs58 from "npm:bs58@5.0.0";
import { Contract, JsonRpcProvider, Wallet, keccak256 } from "npm:ethers@6.13.4";

const appOrigin = Deno.env.get("APP_ORIGIN");
if (!appOrigin) {
  console.error("WARNING: APP_ORIGIN not set — CORS is open to all origins. Set it in Supabase secrets for production.");
}
const corsHeaders = {
  "Access-Control-Allow-Origin": appOrigin || "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}
const fail = (error: string, status = 200) => json({ ok: false, error }, status);

// Windows that define "stale" / "stuck". Kept here so the dashboard and any
// future sweeper agree on the same thresholds.
const STALE_WAITING_MINUTES = 15;   // a lobby open this long with empty seats
const PAYOUT_STUCK_MINUTES   = 15;   // a 'pending' payout reservation this old
const LIST_LIMIT = 100;

// Cash-flow tab limits. Incoming amount is a fixed entry fee per deposit, so its
// total is exact from the count alone; outgoing amounts vary, so we sum matching
// payout rows in JS up to a cap (and flag when a narrower range is needed).
const CASHFLOW_ROWS    = 200;   // rows returned per side for the on-screen table
const CASHFLOW_SUM_CAP = 5000;  // max payout rows summed for the outgoing total
// Token decimals used only to scale dashboard amounts (the payout path reads
// the mint's decimals on-chain). The $GULAG Pump.fun mint uses 6 — this must
// match the client's default (src/admin.js) or the Deployment tab flags a
// mismatch and the cashflow net/total math mixes 10^6 and 10^9 scales. Override
// with the GULAG_DECIMALS secret if the deployed token differs.
const TOKEN_DECIMALS = Number(Deno.env.get("GULAG_DECIMALS") ?? Deno.env.get("FIGHT10_DECIMALS") ?? "6");
// Fixed historical entry fee for the cashflow/treasury ESTIMATE only (incoming
// totals across past seats). Deliberately NOT sourced from pvp_config: seats
// settled at whatever fee applied then, so a mutable current value would skew
// historical rows. The live deposit-validation + payout paths below read the
// entry fee from pvp_config per request.
const ENTRY_FEE_RAW  = 10000n * 10n ** BigInt(TOKEN_DECIMALS);

// Solana addresses are base58 and CASE-SENSITIVE — never lowercase. Strip only
// a CAIP "solana:" prefix and trim.
const norm = (w?: string | null) => ((w ?? "").split(":").pop() ?? "").trim();
const csv = (v?: string | null) =>
  (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

// ============================================================================
// Verified escrow-signed winner payout. Same on-chain logic f10treasurer runs
// on a winner claim, inlined here (Supabase deploys a function's own folder, so
// a shared sibling import can't be bundled) so f10admin can pay a winner who
// never claimed. Kept behaviourally in sync with f10treasurer/index.ts — edit
// both together if the payout math or deposit verification changes.
// ============================================================================

// Solana network (mainnet-beta). Kept in sync with src/network.js on the
// client. `chainId` is a small cluster sentinel (Metaplex convention:
// mainnet-beta = 101) used only for the match economic-identity snapshot.
const NETWORK: { name: string; chainId: number; cluster: string; rpcUrl: string } = {
  name: "Solana",
  chainId: 101,
  cluster: "mainnet-beta",
  rpcUrl: "https://api.mainnet-beta.solana.com",
};

const BASE58 = "[1-9A-HJ-NP-Za-km-z]";
const isAddress = (a: string) => new RegExp(`^${BASE58}{32,44}$`).test(a);

// Load the escrow keypair from either a base58 secret key or a JSON byte array.
function loadEscrowKeypair(raw: string): Keypair {
  const s = raw.trim();
  if (s.startsWith("[")) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(s)));
  return Keypair.fromSecretKey(bs58.decode(s));
}

// SPL transfer verification via token-balance deltas (mirrors f10join /
// f10treasurer). A valid deposit is: escrow's holding of $GULAG went UP by
// exactly the entry fee AND the sender's holding went DOWN by exactly the entry
// fee — proving mint, from, to, and amount together.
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

// Instruction-level deposit check (mirrors f10join / f10treasurer): verifies the
// AUTHORISED transfer amount into the escrow token account rather than escrow's
// NET credit, so it stays correct on a Token-2022 mint with a transfer fee.
// Takes a web3.js getParsedTransaction object (instruction `programId` is a
// PublicKey); scans top-level and CPI-wrapped (inner) instructions.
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

function getRpcUrls(): string[] {
  const urls = [Deno.env.get("RPC_URL"), Deno.env.get("RPC_URL_2"), Deno.env.get("RPC_URL_3")]
    .map((u) => u?.trim()).filter((u): u is string => !!u);
  const unique = [...new Set(urls)];
  return unique.length ? unique : [NETWORK.rpcUrl];
}

// Mask an RPC URL for display in the ops dashboard: keep scheme + host so the
// operator can tell WHICH provider is configured (Helius, QuickNode, Triton,
// the public node…), but redact any path segment or query string — dedicated
// endpoints carry the API key there. Never returns a usable secret.
function maskRpcUrl(url: string): string {
  try {
    const u = new URL(url);
    const hasSecret = (u.pathname && u.pathname !== "/") || !!u.search;
    return `${u.protocol}//${u.host}${hasSecret ? "/…" : ""}`;
  } catch {
    return "invalid-url";
  }
}
function createRpcPool() {
  const connections = getRpcUrls().map((u) => new Connection(u, "confirmed"));
  let idx = Math.floor(Math.random() * connections.length);
  const next = () => { const c = connections[idx]; idx = (idx + 1) % connections.length; return c; };
  return {
    lease: () => next(),
    async run<T>(fn: (c: Connection) => Promise<T>): Promise<T> {
      let lastErr: unknown;
      for (let i = 0; i < connections.length; i++) {
        try { return await fn(next()); } catch (err) { lastErr = err; }
      }
      throw lastErr;
    },
  };
}
function getParsedTx(rpc: ReturnType<typeof createRpcPool>, sig: string) {
  return rpc.run((c) => c.getParsedTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }));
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

// payoutWinner — pay the recorded winner of a finished match from escrow.
// `admin` must be a SERVICE-ROLE client. Throws Error(<reason>) on any failure.
// Slot reservation + rollback mirror f10treasurer so a failed send never strands
// the slot as 'pending'.
async function payoutWinner(admin: any, matchId: string) {
  const { data: matchRow, error: matchErr } = await admin
    .from("matches")
    .select("id, status, winner_user_id, payout_tx, payout_blockhash, payout_nonce, entry_fee_tokens, winner_share_bps, token_address, chain_id, escrow_wallet, chain")
    .eq("id", matchId).maybeSingle();
  if (matchErr || !matchRow) throw new Error("Match not found");
  if (matchRow.status !== "finished") throw new Error(`Match is '${matchRow.status}', not finished`);
  if (!matchRow.winner_user_id) throw new Error("Match has no winner");
  if ((matchRow.chain ?? "solana") === "xlayer") return payoutXlayerWinner(admin, matchId, matchRow);
  // A real recorded hash is reconciled against the chain below, not blindly
  // rejected as "already paid" or blindly re-sent (mirrors f10treasurer).
  const winnerId = matchRow.winner_user_id as string;

  const { data: players, error: playersErr } = await admin
    .from("match_players").select("user_id, deposit_tx, deposit_wallet").eq("match_id", matchId);
  if (playersErr || !players || players.length === 0) throw new Error("Could not fetch match players");
  const missing = players.filter((p: any) => !p.deposit_tx);
  if (missing.length > 0) throw new Error(`${missing.length} player(s) have no recorded deposit`);

  const walletByUser = new Map<string, string>(
    players.map((p: any) => [p.user_id, norm(p.deposit_wallet)]),
  );

  const escrowKey = (Deno.env.get("ESCROW_PRIVATE_KEY") ?? "").trim();
  const tokenAddr = norm(Deno.env.get("GULAG_TOKEN") ?? Deno.env.get("FIGHT10_TOKEN"));
  if (!escrowKey || !isAddress(tokenAddr)) throw new Error("Escrow configuration missing (ESCROW_PRIVATE_KEY / GULAG_TOKEN)");

  let escrowKeypair: Keypair;
  try { escrowKeypair = loadEscrowKeypair(escrowKey); }
  catch { throw new Error("Escrow key is malformed"); }
  const escrowPubkey = escrowKeypair.publicKey;
  const escrowAddr = escrowPubkey.toBase58();
  const mint       = new PublicKey(tokenAddr);

  // Pay to the winner's ENTRY snapshot wallet (deposit_wallet, enforced == login
  // wallet at join), never the mutable profile.wallet_address (P1). Fall back to
  // the profile only for legacy rows with no snapshot.
  let winnerAddr = walletByUser.get(winnerId) ?? "";
  if (!isAddress(winnerAddr)) {
    const { data: profile } = await admin
      .from("profiles").select("wallet_address").eq("user_id", winnerId).maybeSingle();
    winnerAddr = norm(profile?.wallet_address);
  }
  if (!isAddress(winnerAddr)) throw new Error("Winner payout wallet not found");

  // Refuse to pay if the live token / cluster / escrow has drifted from the
  // contract the match was entered under (P1: frozen economic identity).
  const snapToken  = norm(matchRow.token_address);
  const snapEscrow = norm(matchRow.escrow_wallet);
  if (snapToken && snapToken !== tokenAddr) throw new Error("Token mint changed since match entry — payout blocked");
  if (snapEscrow && snapEscrow !== escrowAddr) throw new Error("Escrow wallet changed since match entry — payout blocked");
  if (matchRow.chain_id != null && Number(matchRow.chain_id) !== NETWORK.chainId) throw new Error("Cluster changed since match entry — payout blocked");

  const rpc = createRpcPool();

  // Detect the mint's token program (classic SPL or Token-2022). ATAs are
  // derived with it in their seeds and every SPL instruction must target it, or
  // a Token-2022 mint's payout is built against the wrong (nonexistent) ATA and
  // the transfer fails on-chain.
  const TOKEN_2022_PROGRAM_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  const CLASSIC_TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const mintAcctInfo = await rpc.run((c) => c.getAccountInfo(mint));
  const tokenProgramId = mintAcctInfo?.owner?.equals(TOKEN_2022_PROGRAM_ID)
    ? TOKEN_2022_PROGRAM_ID : CLASSIC_TOKEN_PROGRAM_ID;
  const escrowAta  = getAssociatedTokenAddressSync(mint, escrowPubkey, false, tokenProgramId);

  const decimals = Number((await rpc.run((c) => c.getTokenSupply(mint))).value.decimals);
  // Entry fee + winner share are frozen onto the match at creation
  // (join_pvp_match snapshots pvp_config), so a later config edit can't change
  // how THIS match's deposits verify or its prize computes (#4). Prefer that
  // snapshot; fall back to live pvp_config for pre-snapshot matches, then to the
  // historical literals so a DB blip never strands a payout.
  const { data: cfg } = await admin
    .from("pvp_config").select("entry_fee_tokens, winner_share_bps").maybeSingle();
  const entryFeeTokens = Number(matchRow.entry_fee_tokens) > 0 ? Number(matchRow.entry_fee_tokens)
    : Number(cfg?.entry_fee_tokens) > 0 ? Number(cfg.entry_fee_tokens) : 10000;
  const winnerShareBps = Number(matchRow.winner_share_bps) > 0 ? Number(matchRow.winner_share_bps)
    : Number(cfg?.winner_share_bps) > 0 ? Number(cfg.winner_share_bps) : 9000;
  const entryFeeRaw = BigInt(entryFeeTokens) * BigInt(10) ** BigInt(decimals);

  // Reconcile an already-recorded payout against the chain before doing anything
  // else (mirrors f10treasurer): confirmed ⇒ idempotent success; failed ⇒ clear
  // and resend; not-found ⇒ only resend if the recorded blockhash has EXPIRED
  // (an expired tx can never land), else refuse so a same-match re-send can't
  // double-pay.
  // Ledger row exists ⇒ already paid. Never re-send.
  {
    const { data: ledgerRow, error: ledgerLookupErr } = await admin
      .from("payouts").select("payout_tx").eq("match_id", matchId).maybeSingle();
    if (ledgerLookupErr) throw new Error("Could not check the payout ledger — try again shortly");
    if (ledgerRow?.payout_tx) {
      const amt0 = (BigInt(players.length) * entryFeeRaw * BigInt(winnerShareBps)) / BigInt(10000);
      return { payout_tx: ledgerRow.payout_tx, winner_amount: amt0.toString(), num_players: players.length, decimals, confirmed: true };
    }
  }

  const recordedTx = String(matchRow.payout_tx ?? "");
  if (recordedTx && recordedTx !== "pending") {
    const winnerAmountRaw0 = (BigInt(players.length) * entryFeeRaw * BigInt(winnerShareBps)) / BigInt(10000);
    const lookup = await lookupRecordedTx(rpc, recordedTx);
    const parsed = lookup.state === "confirmed" ? (lookup.parsed ?? { meta: {} }) : null;
    if (lookup.state === "confirmed") {
      const { error: ledgerErr } = await admin.from("payouts").upsert({
        match_id: matchId, winner_user_id: winnerId, payout_tx: recordedTx,
        amount_raw: winnerAmountRaw0.toString(), decimals, num_players: players.length,
      }, { onConflict: "match_id" });
      if (ledgerErr) console.error("[f10admin payout] payouts upsert (reconcile) failed (non-fatal):", ledgerErr);
      return { payout_tx: recordedTx, winner_amount: winnerAmountRaw0.toString(), num_players: players.length, decimals, confirmed: true };
    }
    if (lookup.state === "failed") {
      await admin.from("matches").update({ payout_tx: null, payout_blockhash: null, payout_claimed_at: null })
        .eq("id", matchId).eq("payout_tx", recordedTx);
    } else if (lookup.state === "unknown") {
      // RPC trouble: cannot prove the recorded tx is absent. Never clear.
      throw new Error(`Could not verify the recorded payout (${recordedTx}) on-chain right now. Try again shortly.`);
    } else {
      const recordedBlockhash = matchRow.payout_blockhash as string | null;
      const stillValid = recordedBlockhash
        ? await rpc.run((c) => c.isBlockhashValid(recordedBlockhash, { commitment: "confirmed" }))
            .then((r: any) => r?.value ?? true).catch(() => true)
        : true;
      if (stillValid) {
        throw new Error(`A payout for this match is already in flight (${recordedTx}). Wait for it to confirm before retrying.`);
      }
      await admin.from("matches").update({ payout_tx: null, payout_blockhash: null, payout_claimed_at: null })
        .eq("id", matchId).eq("payout_tx", recordedTx);
    }
  }

  // Instruction-level check (mirrors f10join): confirm each player authorised a
  // transfer of the entry fee into the escrow token account. Validates the
  // amount sent (pre-fee), so it stays correct on a Token-2022 mint with a
  // transfer fee — a confirmed-but-unrelated signature cannot pass.
  const escrowAtaStr = escrowAta.toBase58();
  const tokenProgStr = tokenProgramId.toBase58();
  const depositTxs = players.map((p: any) => p.deposit_tx as string);
  const parsedDeposits = await Promise.all(depositTxs.map((tx) => getParsedTx(rpc, tx)));
  for (let i = 0; i < depositTxs.length; i++) {
    const parsed = parsedDeposits[i];
    if (!parsed) throw new Error(`Deposit ${i + 1} not found on-chain`);
    if (parsed.meta?.err) throw new Error(`Deposit ${i + 1} failed on-chain`);
    const expectedSender = walletByUser.get(players[i].user_id) ?? "";
    if (!isAddress(expectedSender)) throw new Error(`Deposit ${i + 1}: depositing wallet was not recorded at join time`);
    if (!txAuthorizesDeposit(parsed, escrowAtaStr, expectedSender, tokenProgStr, entryFeeRaw.toString())) {
      throw new Error(`Deposit ${i + 1} does not contain a valid $GULAG transfer from the player to escrow`);
    }
  }

  // Reserve the slot atomically (service role; no winner JWT). Replicates
  // claim_payout_slot()'s guard: claim only when unpaid or a prior 'pending'
  // reservation is >10 min stale. 0 rows ⇒ someone else holds it / already paid.
  const staleCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
  const { data: reserved, error: reserveErr } = await admin
    .from("matches")
    .update({ payout_tx: "pending", payout_claimed_at: new Date().toISOString() })
    .eq("id", matchId).eq("status", "finished").eq("winner_user_id", winnerId)
    .or(`payout_tx.is.null,and(payout_tx.eq.pending,payout_claimed_at.lt.${staleCutoff})`)
    .select("id");
  if (reserveErr) throw new Error("Could not reserve payout slot");
  if (!reserved || reserved.length === 0) throw new Error("Payout already in progress or completed");

  let broadcast = false;   // transfer broadcast
  let escrowLocked = false;
  const escrowLockHolder = `${matchId}:${crypto.randomUUID()}`;
  try {
    // Serialise escrow usage across matches (#6): hold the single-flight lock
    // across signing + broadcast so two concurrent payouts can't both spend from
    // the same escrow token account, then release it once the tx is in flight.
    for (let attempt = 0; ; attempt++) {
      const { data: got } = await admin.rpc("begin_escrow_payout", { p_holder: escrowLockHolder, p_ttl_seconds: 90 });
      if (got === true) { escrowLocked = true; break; }
      if (attempt >= 20) throw new Error("Another payout is in progress — retry in a moment");
      await new Promise((r) => setTimeout(r, 1500));
    }

    const totalRaw = BigInt(players.length) * entryFeeRaw;
    const winnerAmountRaw = (totalRaw * BigInt(winnerShareBps)) / BigInt(10000);

    // Lease one connection for the whole sign + broadcast + confirm sequence.
    const payConn      = rpc.lease();
    const winnerPubkey = new PublicKey(winnerAddr);
    const winnerAta    = getAssociatedTokenAddressSync(mint, winnerPubkey, false, tokenProgramId);

    // #P0 (persist BEFORE broadcast): build + SIGN the transfer without sending
    // it so the exact signature and blockhash are known up front. Create the
    // winner's token account if needed (idempotent; escrow pays rent). Record
    // signature+blockhash, advancing the slot from 'pending' to the real tx,
    // THEN broadcast. If the record can't be made durable we throw WITHOUT
    // sending, and the catch releases the lock + still-'pending' slot.
    const { blockhash, lastValidBlockHeight } = await payConn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: escrowPubkey, blockhash, lastValidBlockHeight });
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(escrowPubkey, winnerAta, winnerPubkey, mint, tokenProgramId),
      createTransferCheckedInstruction(escrowAta, mint, winnerAta, escrowPubkey, winnerAmountRaw, decimals, [], tokenProgramId),
    );
    tx.sign(escrowKeypair);
    const rawTx = tx.serialize();
    const payoutSig = bs58.encode(tx.signature!);

    let hashWritten = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1000 * attempt));
      const { data: rows, error: writeErr } = await admin.from("matches")
        .update({ payout_tx: payoutSig, payout_blockhash: blockhash })
        .eq("id", matchId).eq("payout_tx", "pending").select("id");
      if (!writeErr && rows && rows.length === 1) { hashWritten = true; break; }
      if (writeErr) console.error(`[f10admin payout] DB pre-broadcast write attempt ${attempt + 1} failed:`, writeErr);
    }
    if (!hashWritten) {
      throw new Error("Could not record payout before sending — no transfer was broadcast; please retry");
    }

    // Signature + blockhash durably recorded — NOW broadcast the signed tx.
    await payConn.sendRawTransaction(rawTx, { skipPreflight: false, preflightCommitment: "confirmed" });
    broadcast = true;

    // Tx broadcast — release the escrow lock for other matches.
    if (escrowLocked) {
      escrowLocked = false;
      try { await admin.rpc("end_escrow_payout", { p_holder: escrowLockHolder }); }
      catch (_) { /* best-effort; the lock's TTL frees it anyway */ }
    }

    // Poll for confirmation. A runtime ERROR ⇒ definitive failure (no tokens
    // moved) — clear the recorded signature and surface it. TIMEOUT ⇒ not
    // definitive — keep the signature and report pending rather than risk a
    // double transfer.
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
      try {
        await admin.from("matches").update({ payout_tx: null, payout_blockhash: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", payoutSig);
      } catch (_) { /* best-effort */ }
      throw new Error("Payout tx failed on-chain: " + payoutSig);
    }

    // supabase-js reports failures via the returned error, not by throwing —
    // check it explicitly or a failed ledger write vanishes without a trace.
    const { error: ledgerErr } = await admin.from("payouts").upsert({
      match_id: matchId, winner_user_id: winnerId, payout_tx: payoutSig,
      amount_raw: winnerAmountRaw.toString(), decimals, num_players: players.length,
    }, { onConflict: "match_id" });
    if (ledgerErr) console.error("[f10admin payout] payouts insert failed (non-fatal):", ledgerErr);

    console.log(`[f10admin payout] paid match=${matchId} tx=${payoutSig} amount=${winnerAmountRaw.toString()} players=${players.length} confirmed=${confirmed}`);
    return { payout_tx: payoutSig, winner_amount: winnerAmountRaw.toString(), num_players: players.length, decimals, confirmed };
  } catch (err) {
    // Release the escrow lock if still held (error before/around broadcast).
    if (escrowLocked) {
      try { await admin.rpc("end_escrow_payout", { p_holder: escrowLockHolder }); } catch (_) { /* TTL frees it */ }
    }
    // Only release the slot if the tx was NOT broadcast — clearing after a
    // broadcast could double-pay on retry.
    if (!broadcast) {
      try {
        await admin.from("matches").update({ payout_tx: null, payout_blockhash: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", "pending");
      } catch (_) { /* best-effort */ }
    }
    throw err;
  }
}

const XL_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const normEvmAdmin = (w?: string | null) => ((w ?? "").trim().split(":").pop() ?? "").trim().toLowerCase();
const isEvmAddr = (a: string) => /^0x[0-9a-f]{40}$/.test(a);
const xlReceiptOk = (status: unknown) => status === 1 || status === "0x1";
function xlayerAdminNet() {
  const mainnet = (Deno.env.get("XLAYER_NETWORK") ?? "testnet").trim().toLowerCase() === "mainnet";
  return {
    chainId: Number(Deno.env.get("XLAYER_CHAIN_ID") ?? (mainnet ? 196 : 1952)),
    rpcUrl: (Deno.env.get("XLAYER_RPC_URL") ?? "").trim() || (mainnet ? "https://rpc.xlayer.tech" : "https://testrpc.xlayer.tech/terigon"),
  };
}
function xlTopicAddr(t?: string) { return t ? "0x" + t.slice(-40).toLowerCase() : ""; }
function xlReceiptHasTransfer(receipt: any, token: string, from: string, to: string, minAmount: bigint) {
  return (receipt?.logs ?? []).some((log: any) =>
    (log.address ?? "").toLowerCase() === token &&
    String(log.topics?.[0] ?? "").toLowerCase() === XL_TRANSFER_TOPIC &&
    xlTopicAddr(log.topics?.[1]) === from &&
    xlTopicAddr(log.topics?.[2]) === to &&
    BigInt(log.data ?? "0x0") >= minAmount
  );
}

async function payoutXlayerWinner(admin: any, matchId: string, matchRow: any) {
  const winnerId = matchRow.winner_user_id as string;
  const { data: players, error: playersErr } = await admin
    .from("match_players").select("user_id, deposit_tx, deposit_wallet").eq("match_id", matchId);
  if (playersErr || !players?.length) throw new Error("Could not fetch match players");
  if (players.some((p: any) => !p.deposit_tx)) throw new Error("player(s) have no recorded deposit");

  const escrowKey = (Deno.env.get("XLAYER_ESCROW_PRIVATE_KEY") ?? "").trim();
  const tokenAddr = normEvmAdmin(Deno.env.get("XLAYER_TOKEN"));
  if (!escrowKey || !isEvmAddr(tokenAddr)) throw new Error("X Layer escrow configuration missing");
  const wallet = new Wallet(escrowKey.startsWith("0x") ? escrowKey : "0x" + escrowKey);
  const escrowAddr = wallet.address.toLowerCase();
  const net = xlayerAdminNet();
  if (matchRow.chain_id != null && Number(matchRow.chain_id) !== net.chainId) {
    throw new Error("X Layer network changed since match entry — payout blocked");
  }
  if (matchRow.token_address && normEvmAdmin(matchRow.token_address) !== tokenAddr) {
    throw new Error("Token changed since match entry — payout blocked");
  }
  if (matchRow.escrow_wallet && normEvmAdmin(matchRow.escrow_wallet) !== escrowAddr) {
    throw new Error("Escrow wallet changed since match entry — payout blocked");
  }

  const winnerSeat = players.find((p: any) => p.user_id === winnerId);
  const winnerAddr = normEvmAdmin(winnerSeat?.deposit_wallet);
  if (!isEvmAddr(winnerAddr)) throw new Error("Winner payout wallet not found");

  const provider = new JsonRpcProvider(net.rpcUrl, net.chainId, { staticNetwork: true });
  const decimals = Number(await new Contract(tokenAddr, ["function decimals() view returns (uint8)"], provider).decimals());
  const entryFeeTokens = Number(matchRow.entry_fee_tokens) > 0 ? Number(matchRow.entry_fee_tokens) : 10000;
  const winnerShareBps = Number(matchRow.winner_share_bps) > 0 ? Number(matchRow.winner_share_bps) : 9000;
  const entryFeeRaw = BigInt(entryFeeTokens) * 10n ** BigInt(decimals);
  const winnerAmountRaw = (BigInt(players.length) * entryFeeRaw * BigInt(winnerShareBps)) / 10000n;

  const { data: ledger } = await admin.from("payouts").select("payout_tx").eq("match_id", matchId).maybeSingle();
  if (ledger?.payout_tx) {
    return { payout_tx: ledger.payout_tx, winner_amount: winnerAmountRaw.toString(), num_players: players.length, decimals, confirmed: true };
  }

  const recorded = String(matchRow.payout_tx ?? "");
  if (recorded && recorded !== "pending") {
    const receipt = await provider.getTransactionReceipt(recorded.toLowerCase());
    if (receipt && xlReceiptOk(receipt.status)) {
      await admin.from("payouts").upsert({
        match_id: matchId, winner_user_id: winnerId, payout_tx: recorded.toLowerCase(),
        amount_raw: winnerAmountRaw.toString(), decimals, num_players: players.length, chain: "xlayer",
      }, { onConflict: "match_id" });
      return { payout_tx: recorded.toLowerCase(), winner_amount: winnerAmountRaw.toString(), num_players: players.length, decimals, confirmed: true };
    }
    if (receipt && !xlReceiptOk(receipt.status)) {
      await admin.from("matches").update({ payout_tx: null, payout_nonce: null, payout_claimed_at: null })
        .eq("id", matchId).eq("payout_tx", recorded);
    } else {
      const pendingNonce = await provider.getTransactionCount(escrowAddr, "pending");
      const recordedNonce = matchRow.payout_nonce == null ? null : Number(matchRow.payout_nonce);
      if (recordedNonce == null || pendingNonce > recordedNonce) {
        throw new Error(`A payout for this match is already in flight (${recorded}). Wait for it to confirm before retrying.`);
      }
      await admin.from("matches").update({ payout_tx: null, payout_nonce: null, payout_claimed_at: null })
        .eq("id", matchId).eq("payout_tx", recorded);
    }
  }

  for (const p of players) {
    const tx = String(p.deposit_tx).toLowerCase();
    const receipt = await provider.getTransactionReceipt(tx);
    if (!receipt || !xlReceiptOk(receipt.status)) throw new Error("A deposit is missing or failed on X Layer");
    const sender = normEvmAdmin(p.deposit_wallet);
    const paid = (receipt.logs ?? []).some((log: any) =>
      (log.address ?? "").toLowerCase() === tokenAddr &&
      String(log.topics?.[0] ?? "").toLowerCase() === XL_TRANSFER_TOPIC &&
      xlTopicAddr(log.topics?.[1]) === sender &&
      xlTopicAddr(log.topics?.[2]) === escrowAddr &&
      BigInt(log.data ?? "0x0") === entryFeeRaw
    );
    if (!paid) throw new Error("A deposit does not contain a valid $GULAG transfer from the player to escrow");
  }

  const { data: slotOk, error: slotErr } = await admin.rpc("claim_payout_slot_service", { p_match_id: matchId });
  if (slotErr || !slotOk) throw new Error("Could not reserve payout slot");

  const holder = `${matchId}:${crypto.randomUUID()}`;
  let locked = false;
  let broadcast = false;
  try {
    for (let i = 0; i < 20; i++) {
      const { data: got } = await admin.rpc("begin_escrow_payout", { p_holder: holder, p_ttl_seconds: 90 });
      if (got === true) { locked = true; break; }
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (!locked) throw new Error("Another payout is in progress — please retry in a moment");

    const signer = wallet.connect(provider);
    const token = new Contract(tokenAddr, ["function transfer(address to, uint256 amount) returns (bool)"], signer);
    const populated = await signer.populateTransaction(await token.transfer.populateTransaction(winnerAddr, winnerAmountRaw));
    const payoutNonce = Number(populated.nonce);
    const signedRaw = await signer.signTransaction(populated);
    const payoutSig = keccak256(signedRaw).toLowerCase();
    const { data: rows, error: writeErr } = await admin.from("matches")
      .update({ payout_tx: payoutSig, payout_nonce: payoutNonce })
      .eq("id", matchId).eq("payout_tx", "pending").select("id");
    if (writeErr || !rows || rows.length !== 1) {
      throw new Error("Could not record payout before sending — no transfer was broadcast; please retry");
    }
    await provider.broadcastTransaction(signedRaw);
    broadcast = true;
    if (locked) {
      locked = false;
      try { await admin.rpc("end_escrow_payout", { p_holder: holder }); } catch (_) { /* TTL */ }
    }
    await admin.from("payouts").upsert({
      match_id: matchId, winner_user_id: winnerId, payout_tx: payoutSig,
      amount_raw: winnerAmountRaw.toString(), decimals, num_players: players.length, chain: "xlayer",
    }, { onConflict: "match_id" });
    return { payout_tx: payoutSig, winner_amount: winnerAmountRaw.toString(), num_players: players.length, decimals, confirmed: false };
  } catch (err) {
    if (locked) { try { await admin.rpc("end_escrow_payout", { p_holder: holder }); } catch (_) {} }
    if (!broadcast) {
      try {
        await admin.from("matches").update({ payout_tx: null, payout_nonce: null, payout_claimed_at: null })
          .eq("id", matchId).eq("payout_tx", "pending");
      } catch (_) {}
    }
    throw err;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Unauthenticated health probe (…/f10admin?health=1). Lets the dashboard's
  // "Edge functions" tab report this function's own reachability + config the
  // same way it does for the others. Booleans / public addresses only.
  if (new URL(req.url).searchParams.has("health")) {
    let escrowAddr: string | null = null;
    const escrowKey = (Deno.env.get("ESCROW_PRIVATE_KEY") ?? "").trim();
    if (escrowKey) {
      try {
        escrowAddr = loadEscrowKeypair(escrowKey).publicKey.toBase58();
      } catch (_) { /* malformed key */ }
    }
    return json({
      ok: true,
      service: "f10admin",
      time: new Date().toISOString(),
      config: {
        escrow_key_set: !!escrowKey,
        escrow_wallet:  escrowAddr,
        token:          norm(Deno.env.get("GULAG_TOKEN") ?? Deno.env.get("FIGHT10_TOKEN")) || null,
        rpc_endpoints:  getRpcUrls().length,
        admins_configured: csv(Deno.env.get("ADMIN_USER_IDS")).length + csv(Deno.env.get("ADMIN_WALLETS")).length,
        app_origin_set: !!appOrigin,
      },
    });
  }

  const supabaseUrl        = Deno.env.get("SUPABASE_URL")!;
  const supabaseAnonKey    = Deno.env.get("SUPABASE_ANON_KEY")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  try {
    // ── Authenticate the caller ──────────────────────────────────────────────
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return fail("Missing Authorization header", 401);

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: authError } = await userClient.auth.getUser();
    if (authError || !user) return fail("Unauthorized", 401);

    const admin = createClient(supabaseUrl, supabaseServiceKey);

    // ── Authorize: allowlisted admin only ────────────────────────────────────
    const adminIds = new Set(csv(Deno.env.get("ADMIN_USER_IDS")));
    const walletKey = (w: string) => {
      const n = norm(w);
      return n.startsWith("0x") || n.startsWith("0X") ? n.toLowerCase() : n;
    };
    const adminWallets = new Set(csv(Deno.env.get("ADMIN_WALLETS")).map(walletKey));
    if (adminIds.size === 0 && adminWallets.size === 0) {
      console.error("f10admin: no ADMIN_USER_IDS / ADMIN_WALLETS configured — refusing all access.");
      return fail("Admin dashboard is not configured.", 403);
    }
    let isAdmin = adminIds.has(user.id);
    if (!isAdmin && adminWallets.size > 0) {
      // Match against the wallet(s) the user actually SIGNED IN with
      // (auth.identities via login_wallets_of), never profiles.wallet_address,
      // which players could rewrite before the profile write guard. Fails
      // closed if the lookup is unavailable.
      const { data: loginWallets, error: lwErr } = await admin.rpc("login_wallets_of", { p_user_id: user.id });
      if (lwErr) console.error("f10admin: login_wallets_of unavailable (apply 20261224_review_fixes.sql)", lwErr);
      if (!lwErr && Array.isArray(loginWallets) && loginWallets.some((w: string) => adminWallets.has(walletKey(w)))) isAdmin = true;
    }
    if (!isAdmin) {
      console.error("f10admin: rejected non-admin", { user: user.id });
      return fail("Not authorized.", 403);
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? "overview");

    // Small helper: attach display names to a set of rows keyed by user id.
    const resolveNames = async (ids: (string | null | undefined)[]) => {
      const uniq = [...new Set(ids.filter((x): x is string => !!x))];
      const map = new Map<string, { name: string; wallet: string | null }>();
      if (uniq.length === 0) return map;
      const { data } = await admin
        .from("profiles").select("user_id, display_name, wallet_address").in("user_id", uniq);
      for (const p of data ?? []) {
        map.set(p.user_id, { name: p.display_name, wallet: p.wallet_address ?? null });
      }
      return map;
    };

    // Record an audit note for any mutating action.
    const logNote = (subject_type: string, subject_id: string | null, note: string, act: string) =>
      admin.from("review_notes").insert({
        subject_type, subject_id, note, action: act, author_id: user.id,
      });

    // ── Mutating actions ─────────────────────────────────────────────────────
    if (action !== "overview") {
      switch (action) {
        case "cashflow": {
          // Money in vs money out, with optional date-range + wallet filters.
          // Incoming = player entry-fee deposits recorded on seats (fixed fee
          // each — total is exact from the count). Outgoing = winner payouts
          // from the payouts ledger (variable amount, summed over matching rows).
          const fromRaw = String(body?.from ?? "").trim();
          const toRaw   = String(body?.to ?? "").trim();
          const walletTail = (String(body?.wallet ?? "").split(":").pop() ?? "").trim();
          const matchRaw = String(body?.match ?? "").trim().replace(/^#/, "");

          // Accept a date (YYYY-MM-DD → inclusive UTC day bounds) or a full ISO
          // string. Returns null when absent, undefined when unparseable.
          const dayIso = (raw: string, endOfDay: boolean): string | null | undefined => {
            if (!raw) return null;
            const s = raw.length <= 10
              ? `${raw}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`
              : raw;
            const d = new Date(s);
            return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
          };
          const fromIso = dayIso(fromRaw, false);
          const toIso   = dayIso(toRaw, true);
          if (fromIso === undefined) return fail("Invalid 'from' date");
          if (toIso === undefined)   return fail("Invalid 'to' date");

          // The payouts ledger has no wallet column, so a wallet filter for
          // outgoing maps to the set of winner user ids whose profile wallet
          // matches. No matching profile ⇒ no payouts.
          let winnerIds: string[] | null = null;
          if (walletTail) {
            const { data: profs, error: profErr } = await admin
              .from("profiles").select("user_id").ilike("wallet_address", `%${walletTail}%`);
            if (profErr) return fail(profErr.message);
            winnerIds = (profs ?? []).map((p: any) => p.user_id);
          }
          const emptyGuard = ["00000000-0000-0000-0000-000000000000"];
          const applyRange = (q: any, col: string) => {
            if (fromIso) q = q.gte(col, fromIso);
            if (toIso)   q = q.lte(col, toIso);
            return q;
          };

          // Optional match-number filter: resolve the number to its match id(s)
          // and restrict both sides to those matches. Neither source table stores
          // match_no, so match on match_id. An unknown number ⇒ empty result.
          let matchIdFilter: string[] | null = null;
          if (matchRaw) {
            const matchNo = Number(matchRaw);
            if (!Number.isInteger(matchNo) || matchNo < 0) return fail("Invalid match number");
            const { data: mm, error: mmErr } = await admin
              .from("matches").select("id").eq("match_no", matchNo);
            if (mmErr) return fail(mmErr.message);
            matchIdFilter = (mm ?? []).map((m: any) => m.id);
          }
          const applyMatch = (q: any) =>
            matchIdFilter ? q.in("match_id", matchIdFilter.length ? matchIdFilter : emptyGuard) : q;

          // Incoming: exact count (× fixed fee) + latest rows for the table.
          let inCountQ = admin.from("match_players")
            .select("match_id", { count: "exact", head: true }).not("deposit_tx", "is", null);
          inCountQ = applyRange(inCountQ, "joined_at");
          inCountQ = applyMatch(inCountQ);
          if (walletTail) inCountQ = inCountQ.ilike("deposit_wallet", `%${walletTail}%`);

          let inRowsQ = admin.from("match_players")
            .select("match_id, user_id, display_name, joined_at, deposit_tx, deposit_wallet")
            .not("deposit_tx", "is", null)
            .order("joined_at", { ascending: false }).limit(CASHFLOW_ROWS);
          inRowsQ = applyRange(inRowsQ, "joined_at");
          inRowsQ = applyMatch(inRowsQ);
          if (walletTail) inRowsQ = inRowsQ.ilike("deposit_wallet", `%${walletTail}%`);

          // Outgoing: exact count + rows up to the sum cap (summed in JS).
          let outCountQ = admin.from("payouts").select("match_id", { count: "exact", head: true });
          outCountQ = applyRange(outCountQ, "created_at");
          outCountQ = applyMatch(outCountQ);
          if (winnerIds) outCountQ = outCountQ.in("winner_user_id", winnerIds.length ? winnerIds : emptyGuard);

          let outRowsQ = admin.from("payouts")
            .select("match_id, winner_user_id, payout_tx, amount_raw, decimals, num_players, created_at")
            .order("created_at", { ascending: false }).limit(CASHFLOW_SUM_CAP);
          outRowsQ = applyRange(outRowsQ, "created_at");
          outRowsQ = applyMatch(outRowsQ);
          if (winnerIds) outRowsQ = outRowsQ.in("winner_user_id", winnerIds.length ? winnerIds : emptyGuard);

          const [inCountRes, inRowsRes, outCountRes, outRowsRes] = await Promise.all([
            inCountQ, inRowsQ, outCountQ, outRowsQ,
          ]);
          const cfErr = [inCountRes, inRowsRes, outCountRes, outRowsRes].find((r: any) => r.error)?.error;
          if (cfErr) return fail(`Query failed: ${cfErr.message}`, 500);

          const inCount    = inCountRes.count ?? 0;
          const outRows    = outRowsRes.data ?? [];
          const outCount   = outCountRes.count ?? outRows.length;
          const inTotalRaw  = BigInt(inCount) * ENTRY_FEE_RAW;
          const outTotalRaw = outRows.reduce((acc: bigint, r: any) => acc + BigInt(r.amount_raw ?? 0), 0n);

          const outNames = await resolveNames(outRows.map((r: any) => r.winner_user_id));

          // Human-facing match numbers for both sides so the cash-flow rows link
          // through with the same "#123" label the other tabs show (the ledger /
          // seat tables only store match_id).
          const matchNoIds = [...new Set([
            ...(inRowsRes.data ?? []).map((r: any) => r.match_id),
            ...outRows.map((r: any) => r.match_id),
          ].filter(Boolean))];
          const matchNoById = new Map<string, number>();
          if (matchNoIds.length) {
            const { data: mnos } = await admin
              .from("matches").select("id, match_no").in("id", matchNoIds);
            for (const m of mnos ?? []) matchNoById.set(m.id, m.match_no);
          }

          // Winners whose profile has no wallet_address recorded: fall back to
          // the wallet that signed their deposit for that match (the seat row).
          const outSeatWallets = new Map<string, string>();
          {
            const missingIds = [...new Set(outRows
              .filter((r: any) => !outNames.get(r.winner_user_id)?.wallet)
              .map((r: any) => r.match_id))];
            if (missingIds.length) {
              const { data: seats } = await admin
                .from("match_players").select("match_id, user_id, deposit_wallet").in("match_id", missingIds);
              for (const s of seats ?? []) {
                if (s.deposit_wallet) outSeatWallets.set(`${s.match_id}:${s.user_id}`, s.deposit_wallet);
              }
            }
          }

          return json({
            ok: true,
            filters: { from: fromRaw, to: toRaw, wallet: walletTail, match: matchRaw },
            decimals: TOKEN_DECIMALS,
            incoming: {
              count: inCount,
              total_raw: inTotalRaw.toString(),
              rows: (inRowsRes.data ?? []).map((r: any) => ({
                joined_at: r.joined_at,
                display_name: r.display_name,
                user_id: r.user_id,
                deposit_wallet: r.deposit_wallet,
                deposit_tx: r.deposit_tx,
                match_id: r.match_id,
                match_no: matchNoById.get(r.match_id) ?? null,
                amount_raw: ENTRY_FEE_RAW.toString(),
              })),
            },
            outgoing: {
              count: outCount,
              total_raw: outTotalRaw.toString(),
              truncated: outCount > outRows.length,
              rows: outRows.slice(0, CASHFLOW_ROWS).map((r: any) => ({
                created_at: r.created_at,
                winner_user_id: r.winner_user_id,
                winner_name: outNames.get(r.winner_user_id)?.name ?? null,
                winner_wallet: outNames.get(r.winner_user_id)?.wallet
                  ?? outSeatWallets.get(`${r.match_id}:${r.winner_user_id}`) ?? null,
                num_players: r.num_players,
                amount_raw: String(r.amount_raw ?? "0"),
                decimals: r.decimals ?? TOKEN_DECIMALS,
                payout_tx: r.payout_tx,
                match_id: r.match_id,
                match_no: matchNoById.get(r.match_id) ?? null,
              })),
            },
            net_raw: (inTotalRaw - outTotalRaw).toString(),
          });
        }

        case "matches": {
          // Paginated browse of every match, newest first (25 per page). Optional
          // search: a bare number (or "#123") matches an exact match_no; anything
          // else is treated as a status filter (waiting / active / finished /
          // disputed …). Server-side paging so the list scales past LIST_LIMIT.
          const pageSize = 25;
          const page = Math.max(0, Math.trunc(Number(body?.page ?? 0)) || 0);
          const searchRaw = String(body?.search ?? "").trim();
          const searchNo = searchRaw.replace(/^#/, "");

          let q = admin.from("matches")
            .select(
              "id, match_no, status, max_players, winner_user_id, created_by, created_at, started_at, ended_at, pot_tokens, payout_tx",
              { count: "exact" },
            )
            .order("match_no", { ascending: false })
            .range(page * pageSize, page * pageSize + pageSize - 1);

          if (searchNo && /^\d+$/.test(searchNo)) {
            q = q.eq("match_no", Number(searchNo));
          } else if (searchRaw) {
            q = q.ilike("status", `%${searchRaw}%`);
          }

          const { data: mrows, count, error: mErr } = await q;
          if (mErr) return fail(`Query failed: ${mErr.message}`, 500);

          const names = await resolveNames([
            ...(mrows ?? []).map((r: any) => r.winner_user_id),
            ...(mrows ?? []).map((r: any) => r.created_by),
          ]);

          return json({
            ok: true,
            page,
            page_size: pageSize,
            total: count ?? (mrows?.length ?? 0),
            rows: (mrows ?? []).map((r: any) => ({
              ...r,
              winner_name: r.winner_user_id ? names.get(r.winner_user_id)?.name ?? null : null,
              creator_name: r.created_by ? names.get(r.created_by)?.name ?? null : null,
            })),
          });
        }

        case "match_detail": {
          // Full drill-down for one match: the row itself (incl. the economics
          // snapshot), every seat with its deposit, the payout ledger row, the
          // review notes filed against it, and the combat ledger totals. Powers
          // the dashboard's clickable match-id detail modal. Read-only.
          const matchId = String(body?.match_id ?? "");
          if (!matchId) return fail("match_id is required");
          const [mRes, seatsRes, payRes, notesRes, dmgRes, killRes] = await Promise.all([
            admin.from("matches")
              .select("id, match_no, status, max_players, created_by, winner_user_id, created_at, started_at, ended_at, pot_tokens, payout_tx, payout_claimed_at, stats_applied, entry_fee_tokens, winner_share_bps, duration_seconds, economics_version, forfeited_user_ids")
              .eq("id", matchId).maybeSingle(),
            admin.from("match_players")
              .select("user_id, seat, display_name, joined_at, deposit_tx, deposit_wallet, final_hp, last_seen")
              .eq("match_id", matchId).order("seat", { ascending: true }),
            admin.from("payouts")
              .select("payout_tx, amount_raw, decimals, num_players, winner_user_id, created_at")
              .eq("match_id", matchId).maybeSingle(),
            admin.from("review_notes")
              .select("id, subject_type, note, action, author_id, created_at")
              .eq("subject_id", matchId).order("created_at", { ascending: false }).limit(50),
            admin.from("match_damage")
              .select("attacker, victim, total_damage, hit_count").eq("match_id", matchId),
            admin.from("match_kills")
              .select("attacker, victim, t_ms").eq("match_id", matchId),
          ]);
          const dErr = [mRes, seatsRes, payRes, notesRes, dmgRes, killRes].find((r: any) => r.error)?.error;
          if (dErr) return fail(`match_detail failed: ${dErr.message}`, 500);
          if (!mRes.data) return fail("Match not found", 404);

          const seats = seatsRes.data ?? [];
          const nameMap = await resolveNames([
            mRes.data.winner_user_id, mRes.data.created_by,
            ...seats.map((s: any) => s.user_id),
            ...(notesRes.data ?? []).map((n: any) => n.author_id),
          ]);
          const nm = (id?: string | null) => (id ? nameMap.get(id)?.name ?? null : null);
          const wl = (id?: string | null) => (id ? nameMap.get(id)?.wallet ?? null : null);

          return json({
            ok: true,
            match: mRes.data,
            created_by_name: nm(mRes.data.created_by),
            winner_name: nm(mRes.data.winner_user_id),
            winner_wallet: wl(mRes.data.winner_user_id),
            players: seats.map((s: any) => ({ ...s, name: nm(s.user_id) })),
            payout: payRes.data ?? null,
            notes: (notesRes.data ?? []).map((n: any) => ({ ...n, author_name: nm(n.author_id) })),
            damage: dmgRes.data ?? [],
            kills: killRes.data ?? [],
          });
        }

        case "mark_read":
        case "unmark_read": {
          // Bulk mark/unmark dashboard items as read. items: [{ type, id }].
          const items = Array.isArray(body?.items) ? body.items : [];
          const clean = items
            .map((it: any) => ({ type: String(it?.type ?? "").trim(), id: String(it?.id ?? "").trim() }))
            .filter((it: any) => it.type && it.id)
            .slice(0, 1000);
          if (clean.length === 0) return fail("no items");

          if (action === "mark_read") {
            const rows = clean.map((it: any) => ({ subject_type: it.type, subject_id: it.id, marked_by: user.id }));
            const { error } = await admin.from("admin_read_marks").upsert(rows, { onConflict: "subject_type,subject_id" });
            if (error) return fail(error.message);
            return json({ ok: true, marked: rows.length });
          }
          // unmark: group ids by type so each delete targets exact pairs.
          const byType = new Map<string, string[]>();
          for (const it of clean) {
            const list = byType.get(it.type) ?? [];
            list.push(it.id);
            byType.set(it.type, list);
          }
          let removed = 0;
          for (const [type, ids] of byType) {
            const { data: del, error } = await admin.from("admin_read_marks")
              .delete().eq("subject_type", type).in("subject_id", ids).select("subject_id");
            if (error) return fail(error.message);
            removed += del?.length ?? 0;
          }
          return json({ ok: true, unmarked: removed });
        }

        case "add_note": {
          const subject_type = String(body?.subject_type ?? "general");
          const subject_id = body?.subject_id != null ? String(body.subject_id) : null;
          const note = String(body?.note ?? "").trim();
          if (!note) return fail("note is required");
          const { error } = await logNote(subject_type, subject_id, note, "note");
          if (error) return fail(error.message);
          return json({ ok: true });
        }

        case "delete_note": {
          // Remove a review note (e.g. clean up the duplicate no-op notes the old
          // release_payout produced). Accepts one id or an array of ids.
          const raw = body?.id ?? body?.ids;
          const ids = (Array.isArray(raw) ? raw : [raw]).map(Number).filter((n) => Number.isFinite(n));
          if (ids.length === 0) return fail("id (or ids[]) is required");
          const { data: rows, error } = await admin.from("review_notes").delete().in("id", ids).select("id");
          if (error) return fail(error.message);
          return json({ ok: true, deleted: rows?.length ?? 0 });
        }

        case "resolve_dispute": {
          // Award a disputed match to a chosen participant, apply their stats,
          // and flip it to 'finished' so the winner can claim their payout
          // through f10treasurer (which still verifies the deposits on-chain).
          const matchId = String(body?.match_id ?? "");
          const winnerId = String(body?.winner_user_id ?? "");
          const note = String(body?.note ?? "").trim();
          if (!matchId || !winnerId) return fail("match_id and winner_user_id are required");

          // Status flip + stats apply happen inside one transaction (the
          // admin_resolve_dispute RPC) so they can never land half-applied.
          // It re-validates 'disputed' status and participant membership under a
          // row lock, surfacing a friendly message for each failure mode.
          const { error: rpcErr } = await admin.rpc("admin_resolve_dispute", {
            p_match_id: matchId, p_winner_id: winnerId,
          });
          if (rpcErr) {
            const msg = rpcErr.message || "";
            if (msg.includes("match_not_found")) return fail("Match not found");
            if (msg.includes("not_disputed")) return fail(`Match is '${msg.split("not_disputed:")[1] ?? "not disputed"}', not disputed`);
            if (msg.includes("winner_not_participant")) return fail("Chosen winner is not a participant in this match");
            return fail(msg);
          }

          await logNote("match", matchId,
            note || `Dispute resolved: awarded to ${winnerId}.`, "resolve_dispute");
          return json({ ok: true });
        }

        case "void_match": {
          // Close a disputed match with no winner (no payout). Use when no clean
          // winner can be determined — the pot stays in escrow for manual handling.
          const matchId = String(body?.match_id ?? "");
          const note = String(body?.note ?? "").trim();
          if (!matchId) return fail("match_id is required");
          const { data: rows, error } = await admin.from("matches").update({
            status: "finished", winner_user_id: null, ended_at: new Date().toISOString(),
          }).eq("id", matchId).eq("status", "disputed").select("id");
          if (error) return fail(error.message);
          if (!rows || rows.length === 0) return fail("Match is no longer disputed — nothing to void.");
          await logNote("match", matchId, note || "Match voided (no winner).", "void_match");
          return json({ ok: true });
        }

        case "close_waiting_room": {
          // Close a stale waiting lobby so it stops showing as open. Routes
          // through settle_abandoned_lobby so every paid seat is also filed for
          // refund review (same as an auto-timeout), instead of silently losing
          // the forfeited entries.
          const matchId = String(body?.match_id ?? "");
          const note = String(body?.note ?? "").trim();
          if (!matchId) return fail("match_id is required");
          const { data: closed, error } = await admin.rpc("settle_abandoned_lobby", { p_match_id: matchId });
          if (error) return fail(error.message);
          if (closed !== true) return fail("This match is no longer waiting — nothing to close.");
          await logNote("waiting", matchId, note || "Stale waiting room closed (paid seats flagged for refund review).", "close_waiting_room");
          return json({ ok: true });
        }

        case "admin_pay_winner": {
          // Pay the recorded winner of a finished match directly from escrow —
          // for winners who never claimed (closed tab / walkover). Re-verifies
          // every deposit on-chain, reserves the slot, transfers, and records
          // the tx ONLY after on-chain confirmation (shared with f10treasurer).
          const matchId = String(body?.match_id ?? "");
          if (!matchId) return fail("match_id is required");
          try {
            const result = await payoutWinner(admin, matchId);
            const winnerAmt = (Number(result.winner_amount) / 10 ** result.decimals)
              .toLocaleString(undefined, { maximumFractionDigits: 0 });
            await logNote("payout", matchId,
              `Admin paid winner: ${winnerAmt} $GULAG — tx ${result.payout_tx}`, "admin_pay_winner");
            return json({ ok: true, ...result });
          } catch (err) {
            console.error(`[f10admin] admin_pay_winner failed match=${matchId}:`, err);
            return fail(String(err?.message ?? err));
          }
        }

        case "release_payout": {
          // Clear a stuck 'pending' reservation so the winner can retry claiming.
          // Only clears while it is still 'pending' — never touches a real tx sig.
          const matchId = String(body?.match_id ?? "");
          const note = String(body?.note ?? "").trim();
          if (!matchId) return fail("match_id is required");
          const { data: rows, error } = await admin.from("matches").update({
            payout_tx: null, payout_claimed_at: null,
          }).eq("id", matchId).eq("payout_tx", "pending").select("id");
          if (error) return fail(error.message);
          // No-op guard: a null (never-claimed) payout has nothing to release.
          // Report it honestly and DON'T log a note (this was producing piles of
          // meaningless "released" notes on unclaimed matches).
          if (!rows || rows.length === 0) {
            return fail("Nothing to release — this payout isn't stuck on 'pending' (it was never claimed). Use \"Pay winner now\", or have the winner claim in-app.");
          }
          await logNote("payout", matchId, note || "Stuck payout slot released for retry.", "release_payout");
          return json({ ok: true });
        }

        case "mark_payout_resolved": {
          // Record a real, out-of-band payout signature (e.g. the operator sent
          // the transfer manually) so the match reads as paid and can't be
          // re-claimed. Only overwrites an unpaid ('pending' / null) match, and
          // the supplied signature is VERIFIED on-chain first — it must be a
          // confirmed $GULAG transfer from escrow to the winner for at least the
          // winner's share, so an arbitrary/typo'd string can never mark a match
          // paid.
          const matchId = String(body?.match_id ?? "");
          // Solana signatures are base58 and CASE-SENSITIVE — do NOT lowercase.
          let tx = String(body?.payout_tx ?? "").trim();
          const note = String(body?.note ?? "").trim();
          if (!matchId || !tx) return fail("match_id and payout_tx are required");
          const { data: m } = await admin
            .from("matches").select("payout_tx, status, winner_user_id, max_players, chain").eq("id", matchId).maybeSingle();
          if (m && (m.chain ?? "solana") === "xlayer") {
            tx = tx.toLowerCase();
            if (!/^0x[0-9a-f]{64}$/.test(tx)) return fail("payout_tx is not a valid X Layer transaction hash");
          } else if (!new RegExp(`^${BASE58}{43,88}$`).test(tx)) {
            return fail("payout_tx is not a valid transaction signature");
          }
          if (!m) return fail("Match not found");
          if (m.payout_tx && m.payout_tx !== "pending") {
            return fail(`Match already has payout_tx ${m.payout_tx}`);
          }
          if (m.status !== "finished" || !m.winner_user_id) {
            return fail("Match is not finished with a winner — nothing to mark paid.");
          }

          // Resolve the winner wallet + expected minimum payout, then verify the
          // signature actually moved that from escrow to the winner on-chain.
          // Reuses the same inline chain helpers as payoutWinner (above).
          try {
            if ((m.chain ?? "solana") === "xlayer") {
              const { data: seat } = await admin.from("match_players")
                .select("deposit_wallet").eq("match_id", matchId).eq("user_id", m.winner_user_id).maybeSingle();
              const winnerAddr = normEvmAdmin(seat?.deposit_wallet);
              const escrowKey = (Deno.env.get("XLAYER_ESCROW_PRIVATE_KEY") ?? "").trim();
              const tokenAddr = normEvmAdmin(Deno.env.get("XLAYER_TOKEN"));
              if (!escrowKey || !isEvmAddr(tokenAddr) || !isEvmAddr(winnerAddr)) {
                return fail("X Layer escrow or winner wallet is not configured");
              }
              const escrowAddr = new Wallet(escrowKey.startsWith("0x") ? escrowKey : "0x" + escrowKey).address.toLowerCase();
              const net = xlayerAdminNet();
              const provider = new JsonRpcProvider(net.rpcUrl, net.chainId, { staticNetwork: true });
              const receipt = await provider.getTransactionReceipt(tx);
              if (!receipt || !xlReceiptOk(receipt.status)) return fail("On-chain verification failed: X Layer payout not confirmed");
              const { data: seats } = await admin.from("match_players").select("user_id").eq("match_id", matchId);
              const numPlayers = seats?.length ?? 0;
              const decimals = Number(await new Contract(tokenAddr, ["function decimals() view returns (uint8)"], provider).decimals());
              const expectedRaw = (BigInt(numPlayers) * 10000n * 10n ** BigInt(decimals) * 9000n) / 10000n;
              if (!xlReceiptHasTransfer(receipt, tokenAddr, escrowAddr, winnerAddr, expectedRaw)) {
                return fail("On-chain verification failed: not a $GULAG transfer from the X Layer escrow to the winner");
              }
            } else {
            const { data: prof } = await admin
              .from("profiles").select("wallet_address").eq("user_id", m.winner_user_id).maybeSingle();
            const winnerAddr = norm(prof?.wallet_address);
            if (!isAddress(winnerAddr)) return fail("Winner wallet address not found/invalid — cannot verify the transfer.");

            const { data: seats } = await admin
              .from("match_players").select("user_id").eq("match_id", matchId);
            const numPlayers = seats?.length ?? m.max_players ?? 0;
            if (numPlayers <= 0) return fail("Could not determine the match's player count.");

            const escrowKey = (Deno.env.get("ESCROW_PRIVATE_KEY") ?? "").trim();
            const tokenAddr = norm(Deno.env.get("GULAG_TOKEN") ?? Deno.env.get("FIGHT10_TOKEN"));
            if (!escrowKey || !isAddress(tokenAddr)) return fail("Escrow configuration missing (ESCROW_PRIVATE_KEY / GULAG_TOKEN)");
            let escrowAddr: string;
            try { escrowAddr = loadEscrowKeypair(escrowKey).publicKey.toBase58(); }
            catch { return fail("Escrow key is malformed"); }

            const rpc = createRpcPool();
            const decimals = Number((await rpc.run((c) => c.getTokenSupply(new PublicKey(tokenAddr)))).value.decimals);
            const { data: cfg } = await admin
              .from("pvp_config").select("entry_fee_tokens, winner_share_bps").maybeSingle();
            const entryFeeTokens = Number(cfg?.entry_fee_tokens) > 0 ? Number(cfg.entry_fee_tokens) : 10000;
            const winnerShareBps = Number(cfg?.winner_share_bps) > 0 ? Number(cfg.winner_share_bps) : 9000;
            const entryFeeRaw = BigInt(entryFeeTokens) * BigInt(10) ** BigInt(decimals);
            const expectedRaw = (BigInt(numPlayers) * entryFeeRaw * BigInt(winnerShareBps)) / BigInt(10000);

            const parsed = await getParsedTx(rpc, tx);
            if (!parsed) return fail("On-chain verification failed: transaction not found");
            if (parsed.meta?.err) return fail("On-chain verification failed: transaction failed on-chain");
            // The winner must have received at least the expected payout, and the
            // escrow must have paid at least that much — proving mint + direction.
            const winnerDelta = ownerMintDelta(parsed.meta, winnerAddr, tokenAddr);
            const escrowDelta = ownerMintDelta(parsed.meta, escrowAddr, tokenAddr);
            if (winnerDelta < expectedRaw || escrowDelta > -expectedRaw) {
              return fail(`On-chain verification failed: not a $GULAG transfer from escrow to the winner for at least the expected payout (${expectedRaw})`);
            }
            }
          } catch (err) {
            return fail(`On-chain verification failed: ${String(err?.message ?? err)}`);
          }

          const { error } = await admin.from("matches").update({
            payout_tx: tx, payout_claimed_at: new Date().toISOString(),
          }).eq("id", matchId).or("payout_tx.is.null,payout_tx.eq.pending");
          if (error) return fail(error.message);
          await logNote("payout", matchId, note || `Payout marked resolved (verified on-chain): ${tx}`, "mark_payout_resolved");
          return json({ ok: true });
        }

        case "ban_user": {
          const uid = String(body?.user_id ?? "");
          const reason = String(body?.reason ?? "manual_admin_ban").trim();
          if (!uid) return fail("user_id is required");
          const { error } = await admin.rpc("ban_user", { p_user_id: uid, p_reason: reason });
          if (error) return fail(error.message);
          await logNote("user", uid, `Banned: ${reason}`, "ban_user");
          return json({ ok: true });
        }

        case "unban_user": {
          const uid = String(body?.user_id ?? "");
          const note = String(body?.note ?? "").trim();
          if (!uid) return fail("user_id is required");
          const { data: rows, error } = await admin.from("banned_users").delete().eq("user_id", uid).select("user_id");
          if (error) return fail(error.message);
          if (!rows || rows.length === 0) return fail("User was not banned — nothing to undo.");
          await logNote("user", uid, note || "Unbanned.", "unban_user");
          return json({ ok: true });
        }

        case "db_stats": {
          // Database monitoring: size, per-table rows/bytes, connections,
          // longest running query, cache-hit ratio. All read-only catalog +
          // statistics reads (see admin_db_stats()), safe on every refresh.
          const { data, error } = await admin.rpc("admin_db_stats");
          if (error) return fail(`db_stats failed: ${error.message}`, 500);
          return json({ ok: true, ...data });
        }

        case "payout_queue": {
          // Durable payout queue (payout_jobs): summary counts + the open rows
          // (anything not 'done'), newest first. Read-only. Lets operators see
          // stuck / failed / backing-off payouts that the reconciler owns.
          const { data: stats, error: statErr } = await admin.rpc("payout_queue_stats");
          if (statErr) return fail(`payout_queue failed: ${statErr.message}`, 500);
          const { data: jobs, error: rowErr } = await admin
            .from("payout_jobs")
            .select("match_id, state, attempts, last_error, next_attempt_at, updated_at")
            .neq("state", "done")
            .order("updated_at", { ascending: false })
            .limit(100);
          if (rowErr) return fail(`payout_queue rows failed: ${rowErr.message}`, 500);
          return json({ ok: true, stats: stats ?? {}, jobs: jobs ?? [] });
        }

        case "db_export": {
          // Snapshot for download. With `table`, returns that table's rows;
          // without it, returns a full { table -> rows } snapshot of every
          // public table. Read-only (service role).
          const table = body?.table != null ? String(body.table) : "";
          try {
            if (table) {
              const { data, error } = await admin.rpc("admin_export_table", { p_table: table });
              if (error) {
                if ((error.message || "").includes("unknown_table")) return fail(`Unknown table '${table}'`);
                return fail(`Export failed: ${error.message}`, 500);
              }
              return json({ ok: true, table, generated_at: new Date().toISOString(), rows: data ?? [] });
            }
            const { data, error } = await admin.rpc("admin_snapshot");
            if (error) return fail(`Snapshot failed: ${error.message}`, 500);
            return json({ ok: true, generated_at: new Date().toISOString(), tables: data ?? {} });
          } catch (err) {
            return fail(String(err?.message ?? err), 500);
          }
        }

        case "db_wipe": {
          // DESTRUCTIVE: TRUNCATE one table (or every public table). Requires a
          // typed confirmation that must match exactly, as a guard against an
          // accidental click — the table name for a single table, or the phrase
          // "WIPE ALL" for the whole schema.
          const table = body?.table != null ? String(body.table) : "";
          const confirm = String(body?.confirm ?? "");
          if (table) {
            if (confirm !== table) return fail(`Confirmation mismatch — type the exact table name ('${table}') to wipe it.`);
            const { data, error } = await admin.rpc("admin_truncate_table", { p_table: table });
            if (error) {
              const m = error.message || "";
              if (m.includes("unknown_table")) return fail(`Unknown table '${table}'`);
              // Refused because other tables' FKs reference this one — surface
              // the referencing tables so the operator knows what to wipe first.
              if (m.includes("has_references")) return fail(m.replace(/^.*has_references:\s*/, "").trim());
              return fail(`Wipe failed: ${m}`, 500);
            }
            await logNote("general", table, `WIPED table ${table} (${data ?? 0} rows removed)`, "db_wipe");
            return json({ ok: true, table, rows_removed: data ?? 0 });
          }
          if (confirm !== "WIPE ALL") return fail(`Confirmation mismatch — type "WIPE ALL" to empty every table.`);
          const { data, error } = await admin.rpc("admin_truncate_all");
          if (error) return fail(`Wipe failed: ${error.message}`, 500);
          const tables = data?.tables ?? [];
          const rows = data?.rows ?? 0;
          // Written after the truncate, so the audit note survives the wipe.
          await logNote("general", null, `WIPED ALL TABLES — ${tables.length} tables, ${rows} rows removed`, "db_wipe_all");
          return json({ ok: true, tables, rows_removed: rows });
        }

        case "functions_health": {
          // Edge-function monitoring: ping every function's unauthenticated
          // health probe and report reachability, latency and (non-sensitive)
          // config. Run server-side so one dashboard call covers all functions
          // without per-function CORS round-trips from the browser.
          const base = `${supabaseUrl}/functions/v1`;
          const names = ["f10join", "f10treasurer", "f10admin"];
          const ping = async (name: string) => {
            const started = Date.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 6000);
            try {
              const res = await fetch(`${base}/${name}?health=1`, {
                method: "GET",
                headers: { apikey: supabaseAnonKey, Authorization: `Bearer ${supabaseAnonKey}` },
                signal: controller.signal,
              });
              const latency_ms = Date.now() - started;
              const bodyJson = await res.json().catch(() => null);
              return {
                name,
                ok: res.ok && bodyJson?.ok === true,
                status: res.status,
                latency_ms,
                config: bodyJson?.config ?? null,
              };
            } catch (err: any) {
              return {
                name,
                ok: false,
                status: 0,
                latency_ms: Date.now() - started,
                error: err?.name === "AbortError" ? "timed out (>6s)" : String(err?.message ?? err),
              };
            } finally {
              clearTimeout(timer);
            }
          };
          const functions = await Promise.all(names.map(ping));
          return json({ ok: true, generated_at: new Date().toISOString(), functions });
        }

        case "get_config": {
          // Read the editable static constants that otherwise live only in the
          // Supabase table editor: global PvP tunables, per-lobby match
          // durations, and the maintenance switch. `entry_fee_locked` tells the
          // UI when the entry fee can't be changed (matches in flight).
          const [pvpRes, matchRes, maintRes, liveRes] = await Promise.all([
            admin.from("pvp_config").select("player_cap, entry_fee_tokens, winner_share_bps").maybeSingle(),
            admin.from("match_config").select("max_players, duration_seconds").order("max_players", { ascending: true }),
            admin.from("maintain").select("value").limit(1).maybeSingle(),
            admin.from("matches").select("id", { count: "exact", head: true }).in("status", ["waiting", "active"]),
          ]);
          const cfgErr = [pvpRes, matchRes, maintRes, liveRes].find((r: any) => r.error)?.error;
          if (cfgErr) return fail(`get_config failed: ${cfgErr.message}`, 500);
          return json({
            ok: true,
            pvp_config: pvpRes.data ?? null,
            match_config: matchRes.data ?? [],
            maintain: String(maintRes.data?.value ?? "n"),
            live_matches: liveRes.count ?? 0,
            entry_fee_locked: (liveRes.count ?? 0) > 0,
          });
        }

        case "get_deployment": {
          // Read-only snapshot of the on-chain / environment constants the edge
          // functions actually run with, so the operator can confirm the
          // deployed mint, escrow, RPC pool and network from the dashboard —
          // and spot a client/server mismatch, the usual cause of a balance
          // that won't load or a deposit that won't verify — without opening the
          // Supabase secrets editor. Secrets are NEVER returned: the escrow
          // wallet is derived as a PUBLIC address from the signer, RPC URLs are
          // host-only, the private key is reported as a boolean.
          let escrowAddr: string | null = null;
          let escrowKeyError: string | null = null;
          const escrowKey = (Deno.env.get("ESCROW_PRIVATE_KEY") ?? "").trim();
          if (escrowKey) {
            try { escrowAddr = loadEscrowKeypair(escrowKey).publicKey.toBase58(); }
            catch { escrowKeyError = "ESCROW_PRIVATE_KEY is set but could not be parsed (bad base58 / JSON)."; }
          }
          const rpcUrls = getRpcUrls();
          const tokenAddr = norm(Deno.env.get("GULAG_TOKEN") ?? Deno.env.get("FIGHT10_TOKEN"));
          // f10join verifies deposits land at ESCROW_WALLET (a public env var);
          // the payout functions sign from ESCROW_PRIVATE_KEY. Surface both so a
          // deposit-destination ≠ payout-source misconfig is visible.
          const escrowWalletEnv = norm(Deno.env.get("ESCROW_WALLET"));
          return json({
            ok: true,
            generated_at: new Date().toISOString(),
            network: NETWORK,
            token: tokenAddr || null,
            token_valid: isAddress(tokenAddr),
            token_decimals: TOKEN_DECIMALS,
            escrow_wallet: escrowAddr,                       // derived from signer (payout source)
            escrow_wallet_env: escrowWalletEnv || null,      // ESCROW_WALLET (deposit destination)
            escrow_key_set: !!escrowKey,
            escrow_key_error: escrowKeyError,
            rpc_endpoints: rpcUrls.map(maskRpcUrl),
            rpc_endpoint_count: rpcUrls.length,
            rpc_using_public_fallback: rpcUrls.length === 1 && rpcUrls[0] === NETWORK.rpcUrl,
            app_origin: appOrigin || null,
            app_origin_set: !!appOrigin,
            admin_user_ids: csv(Deno.env.get("ADMIN_USER_IDS")).length,
            admin_wallets: csv(Deno.env.get("ADMIN_WALLETS")).length,
            xlayer: {
              enabled: !!(Deno.env.get("XLAYER_TOKEN") && Deno.env.get("XLAYER_ESCROW_WALLET")),
              network: (Deno.env.get("XLAYER_NETWORK") ?? "testnet").trim().toLowerCase(),
              chain_id: Number(Deno.env.get("XLAYER_CHAIN_ID") ?? (((Deno.env.get("XLAYER_NETWORK") ?? "testnet").trim().toLowerCase() === "mainnet") ? 196 : 1952)),
              token: ((Deno.env.get("XLAYER_TOKEN") ?? "").trim().split(":").pop() ?? "").trim().toLowerCase() || null,
              escrow_wallet: ((Deno.env.get("XLAYER_ESCROW_WALLET") ?? "").trim().split(":").pop() ?? "").trim().toLowerCase() || null,
              escrow_key_set: !!(Deno.env.get("XLAYER_ESCROW_PRIVATE_KEY") ?? "").trim(),
              decimals: Number(Deno.env.get("XLAYER_GULAG_DECIMALS") ?? "18"),
            },
          });
        }

        case "set_config": {
          // Edit a static constant. `target` selects the table; only the fields
          // supplied are changed. Ranges mirror the DB CHECK constraints so the
          // operator gets a clean message instead of a raw constraint violation.
          const target = String(body?.target ?? "");
          const intField = (v: unknown) => {
            const n = Number(v);
            return Number.isInteger(n) ? n : NaN;
          };

          if (target === "pvp_config") {
            const patch: Record<string, number> = {};
            const label: string[] = [];
            if (body?.player_cap != null) {
              const n = intField(body.player_cap);
              if (!(n >= 1 && n <= 100000)) return fail("player_cap must be between 1 and 100000");
              patch.player_cap = n; label.push(`player_cap=${n}`);
            }
            if (body?.entry_fee_tokens != null) {
              const n = intField(body.entry_fee_tokens);
              if (!(n >= 1 && n <= 100000000)) return fail("entry_fee_tokens must be between 1 and 100000000");
              patch.entry_fee_tokens = n; label.push(`entry_fee_tokens=${n}`);
            }
            if (body?.winner_share_bps != null) {
              const n = intField(body.winner_share_bps);
              if (!(n >= 0 && n <= 10000)) return fail("winner_share_bps must be between 0 and 10000 (bps)");
              patch.winner_share_bps = n; label.push(`winner_share_bps=${n}`);
            }
            if (Object.keys(patch).length === 0) return fail("No pvp_config fields to update");
            // Upsert (not update) so the editor still works if the singleton row
            // is missing — e.g. after a table wipe. Column defaults fill any
            // field not being set on insert.
            const { error } = await admin.from("pvp_config").upsert({ id: true, ...patch }, { onConflict: "id" });
            if (error) {
              // The pvp_config_guard trigger blocks entry-fee changes while
              // matches are live — surface that as a friendly message.
              if ((error.message || "").includes("entry_fee_locked")) {
                return fail("Entry fee is locked while matches are waiting or active — change it once the board is clear.");
              }
              return fail(error.message);
            }
            await logNote("general", "pvp_config", `Updated pvp_config: ${label.join(", ")}`, "set_config");
            return json({ ok: true });
          }

          if (target === "match_config") {
            // Accept one row or an array of { max_players, duration_seconds }.
            const raw = Array.isArray(body?.rows) ? body.rows
              : [{ max_players: body?.max_players, duration_seconds: body?.duration_seconds }];
            const rows: { max_players: number; duration_seconds: number }[] = [];
            for (const r of raw) {
              const mp = intField(r?.max_players);
              const ds = intField(r?.duration_seconds);
              if (![2, 5].includes(mp)) return fail("max_players must be 2 or 5");
              if (!(ds >= 30 && ds <= 3600)) return fail("duration_seconds must be between 30 and 3600");
              rows.push({ max_players: mp, duration_seconds: ds });
            }
            if (rows.length === 0) return fail("No match_config rows to update");
            const { error } = await admin.from("match_config").upsert(rows, { onConflict: "max_players" });
            if (error) return fail(error.message);
            await logNote("general", "match_config",
              `Updated match durations: ${rows.map((r) => `${r.max_players}p=${r.duration_seconds}s`).join(", ")}`, "set_config");
            return json({ ok: true });
          }

          if (target === "maintain") {
            const value = String(body?.value ?? "").trim().toLowerCase();
            if (value !== "y" && value !== "n") return fail("maintain value must be 'y' or 'n'");
            // Upsert so a missing singleton row (e.g. after a wipe) is recreated.
            const { error } = await admin.from("maintain").upsert({ id: true, value }, { onConflict: "id" });
            if (error) return fail(error.message);
            await logNote("general", "maintain",
              value === "y" ? "Maintenance mode turned ON" : "Maintenance mode turned OFF", "set_config");
            return json({ ok: true });
          }

          return fail(`Unknown set_config target '${target}'`);
        }

        // ── Home chat (host-only) ────────────────────────────────────────────
        // Reaching any of these means the caller already passed the admin gate
        // above, so this IS the "only the host may post / run votes" guarantee.
        case "chat_admin": {
          // Cheap probe the home-screen chat calls once to decide whether to
          // reveal the composer + poll controls. Non-admins never get here (403).
          return json({ ok: true, is_admin: true });
        }

        case "chat_send": {
          const text = String(body?.text ?? "").trim();
          if (!text) return fail("Message is empty");
          if (text.length > 2000) return fail("Message too long (max 2000 characters)");
          // Stamp the message with the host's current name + skin for display.
          const { data: prof } = await admin
            .from("profiles").select("display_name, skin_id").eq("user_id", user.id).maybeSingle();
          const { data: msg, error } = await admin
            .from("chat_messages")
            .insert({
              body: text,
              author_id: user.id,
              author_name: prof?.display_name ?? "Host",
              author_skin: prof?.skin_id ?? 1,
            })
            .select("id, body, author_id, author_name, author_skin, created_at")
            .single();
          if (error) return fail(error.message);
          return json({ ok: true, message: msg });
        }

        case "chat_poll": {
          const op = String(body?.op ?? "").trim();
          if (op === "open") {
            const question = String(body?.question ?? "").trim().slice(0, 200) || null;
            // Close any currently-open poll first (single-open index enforces
            // this too), then open a fresh one — which resets everyone's vote.
            await admin.from("chat_poll")
              .update({ is_open: false, closed_at: new Date().toISOString() })
              .eq("is_open", true);
            const { data: poll, error } = await admin
              .from("chat_poll")
              .insert({ question, is_open: true, created_by: user.id })
              .select("id, question, is_open, yes_count, no_count, created_at, closed_at")
              .single();
            if (error) return fail(error.message);
            return json({ ok: true, poll });
          }
          if (op === "close") {
            const { data: poll, error } = await admin
              .from("chat_poll")
              .update({ is_open: false, closed_at: new Date().toISOString() })
              .eq("is_open", true)
              .select("id, question, is_open, yes_count, no_count, created_at, closed_at")
              .maybeSingle();
            if (error) return fail(error.message);
            return json({ ok: true, poll });
          }
          return fail(`Unknown poll op '${op}'`);
        }

        case "chat_overview": {
          // Everything the dashboard's Chat tab shows: the current/latest poll,
          // recent poll history (with tallies), recent messages, and totals.
          const [pollsRes, msgsRes] = await Promise.all([
            admin.from("chat_poll")
              .select("id, question, is_open, yes_count, no_count, created_by, created_at, closed_at")
              .order("id", { ascending: false }).limit(50),
            admin.from("chat_messages")
              .select("id, body, author_id, author_name, author_skin, created_at")
              .order("id", { ascending: false }).limit(100),
          ]);
          if (pollsRes.error) return fail(pollsRes.error.message);
          if (msgsRes.error)  return fail(msgsRes.error.message);
          const polls = pollsRes.data ?? [];
          const messages = msgsRes.data ?? [];
          const names = await resolveNames([
            ...polls.map((p) => p.created_by),
            ...messages.map((m) => m.author_id),
          ]);
          const pollsOut = polls.map((p) => ({
            ...p,
            total: (p.yes_count ?? 0) + (p.no_count ?? 0),
            created_by_name: names.get(p.created_by)?.name ?? null,
          }));
          const current = pollsOut.find((p) => p.is_open) ?? null;
          return json({
            ok: true,
            generated_at: new Date().toISOString(),
            current_poll: current,
            polls: pollsOut,
            messages,
            stats: { messages: messages.length, polls: polls.length, open: current ? 1 : 0 },
          });
        }

        case "chat_delete": {
          const id = Number(body?.id);
          if (!Number.isFinite(id)) return fail("Invalid message id");
          const { error } = await admin.from("chat_messages").delete().eq("id", id);
          if (error) return fail(error.message);
          return json({ ok: true });
        }

        default:
          return fail(`Unknown action '${action}'`);
      }
    }

    // ── Overview (default): read every queue in parallel ─────────────────────
    const now = Date.now();
    const staleWaitingCutoff = new Date(now - STALE_WAITING_MINUTES * 60_000).toISOString();
    const payoutStuckCutoff  = new Date(now - PAYOUT_STUCK_MINUTES * 60_000).toISOString();

    const [
      disputedRes, integrityRes, payoutPendingRes, payoutFailedRes,
      consumedRes, waitingRes, bannedRes, notesRes, payoutsRes,
    ] = await Promise.all([
      admin.from("matches")
        .select("id, match_no, max_players, created_at, started_at, ended_at, pot_tokens, shadow_meta, forfeited_user_ids")
        .eq("status", "disputed").order("ended_at", { ascending: false, nullsFirst: false }).limit(LIST_LIMIT),
      admin.from("integrity_signals")
        .select("id, user_id, match_id, kind, detail, created_at")
        .order("created_at", { ascending: false }).limit(LIST_LIMIT),
      admin.from("matches")
        .select("id, match_no, max_players, winner_user_id, ended_at, pot_tokens, payout_tx, payout_claimed_at")
        .eq("status", "finished").not("winner_user_id", "is", null)
        .or("payout_tx.is.null,payout_tx.eq.pending")
        .order("ended_at", { ascending: false, nullsFirst: false }).limit(LIST_LIMIT),
      admin.from("matches")
        .select("id, match_no, max_players, winner_user_id, ended_at, pot_tokens, payout_tx, payout_claimed_at")
        .eq("payout_tx", "pending").lt("payout_claimed_at", payoutStuckCutoff)
        .order("payout_claimed_at", { ascending: true }).limit(LIST_LIMIT),
      admin.from("consumed_deposits")
        .select("deposit_tx, user_id, match_id, consumed_at")
        .order("consumed_at", { ascending: false }).limit(LIST_LIMIT),
      admin.from("matches")
        .select("id, match_no, max_players, created_by, created_at, pot_tokens")
        .eq("status", "waiting").lt("created_at", staleWaitingCutoff)
        .order("created_at", { ascending: true }).limit(LIST_LIMIT),
      admin.from("banned_users")
        .select("user_id, wallet, reason, created_at")
        .order("created_at", { ascending: false }).limit(LIST_LIMIT),
      admin.from("review_notes")
        .select("id, subject_type, subject_id, note, action, author_id, created_at")
        .order("created_at", { ascending: false }).limit(LIST_LIMIT),
      // "All payouts" is driven by matches (the source of truth for a landed
      // payout), not by the payouts ledger: ledger writes are best-effort, so
      // a paid match must still show here even when its ledger row is missing
      // (insert failed, or the match was paid before the ledger existed).
      admin.from("matches")
        .select("id, match_no, max_players, winner_user_id, ended_at, pot_tokens, payout_tx, payout_claimed_at")
        .eq("status", "finished").not("winner_user_id", "is", null)
        .not("payout_tx", "is", null).neq("payout_tx", "pending")
        .order("ended_at", { ascending: false, nullsFirst: false }).limit(LIST_LIMIT),
    ]);

    const firstErr = [
      disputedRes, integrityRes, payoutPendingRes, payoutFailedRes,
      consumedRes, waitingRes, bannedRes, notesRes, payoutsRes,
    ].find((r) => r.error)?.error;
    if (firstErr) {
      console.error("f10admin overview query failed:", firstErr);
      return fail(`Query failed: ${firstErr.message}`, 500);
    }

    // Read/acknowledged marks so the UI can dim already-reviewed items. Non-fatal
    // (a missing table just means nothing is marked read yet).
    const { data: readMarksData } = await admin
      .from("admin_read_marks").select("subject_type, subject_id").limit(5000);
    const read_marks = (readMarksData ?? []).map((r: any) => ({ subject_type: r.subject_type, subject_id: r.subject_id }));

    const disputed = disputedRes.data ?? [];
    const integrity = integrityRes.data ?? [];
    const payoutPending = payoutPendingRes.data ?? [];
    const payoutFailed = payoutFailedRes.data ?? [];
    const consumed = consumedRes.data ?? [];
    const waiting = waitingRes.data ?? [];
    const banned = bannedRes.data ?? [];
    const notes = notesRes.data ?? [];
    const paidMatches = payoutsRes.data ?? [];

    // Seats for disputed + stale-waiting matches + ledger rows for the paid
    // matches (exact amounts where available), in batched lookups. Seat rows
    // for the remaining tabs are also fetched so a player's deposit_wallet can
    // stand in when their profile has no wallet_address recorded (accounts
    // that predate wallet syncing would otherwise show "—").
    const disputedIds = disputed.map((m: any) => m.id);
    const waitingIds = waiting.map((m: any) => m.id);
    const paidIds = paidMatches.map((m: any) => m.id);
    const seatWalletIds = [...new Set(
      [...consumed, ...integrity, ...payoutPending, ...payoutFailed, ...paidMatches]
        .map((r: any) => r.match_id ?? r.id).filter(Boolean),
    )];
    const [seatRes, waitSeatRes, ledgerRes, seatWalletRes] = await Promise.all([
      disputedIds.length
        ? admin.from("match_players").select("match_id, user_id, seat, display_name, deposit_wallet, final_hp, last_seen").in("match_id", disputedIds)
        : Promise.resolve({ data: [] as any[] }),
      waitingIds.length
        ? admin.from("match_players").select("match_id, user_id, seat, display_name, deposit_wallet").in("match_id", waitingIds)
        : Promise.resolve({ data: [] as any[] }),
      paidIds.length
        ? admin.from("payouts").select("match_id, winner_user_id, payout_tx, amount_raw, decimals, num_players, created_at").in("match_id", paidIds)
        : Promise.resolve({ data: [] as any[] }),
      seatWalletIds.length
        ? admin.from("match_players").select("match_id, user_id, deposit_wallet").in("match_id", seatWalletIds)
        : Promise.resolve({ data: [] as any[] }),
    ]);
    // (match_id, user_id) → the wallet that signed that seat's deposit.
    const seatWallets = new Map<string, string>();
    for (const s of (seatWalletRes.data ?? [])) {
      if (s.deposit_wallet) seatWallets.set(`${s.match_id}:${s.user_id}`, s.deposit_wallet);
    }
    const seatWalletOf = (matchId?: string | null, userId?: string | null) =>
      (matchId && userId ? seatWallets.get(`${matchId}:${userId}`) ?? null : null);
    const ledgerByMatch = new Map<string, any>();
    for (const p of (ledgerRes.data ?? [])) ledgerByMatch.set(p.match_id, p);

    // Human-facing match numbers for the queues whose source table only stores
    // match_id (integrity signals, consumed deposits). The match-driven queues
    // (disputed / payouts / waiting …) already carry match_no from their select.
    // Surfacing it here lets those rows render "#123" and makes the match number
    // findable via the shared free-text search.
    const matchNoIds = [...new Set([
      ...integrity.map((r: any) => r.match_id),
      ...consumed.map((r: any) => r.match_id),
    ].filter(Boolean))];
    const matchNoById = new Map<string, number>();
    if (matchNoIds.length) {
      const { data: mnos } = await admin
        .from("matches").select("id, match_no").in("id", matchNoIds);
      for (const m of mnos ?? []) matchNoById.set(m.id, m.match_no);
    }
    const groupByMatch = (rows: any[]) => {
      const map = new Map<string, any[]>();
      for (const s of rows) {
        const list = map.get(s.match_id);
        if (list) list.push(s);
        else map.set(s.match_id, [s]);
      }
      return map;
    };
    const seatsByMatch = groupByMatch(seatRes.data ?? []);
    const waitSeatsByMatch = groupByMatch(waitSeatRes.data ?? []);

    // Resolve display names for every user id we're about to return.
    const nameMap = await resolveNames([
      ...integrity.map((r: any) => r.user_id),
      ...payoutPending.map((r: any) => r.winner_user_id),
      ...payoutFailed.map((r: any) => r.winner_user_id),
      ...consumed.map((r: any) => r.user_id),
      ...waiting.map((r: any) => r.created_by),
      ...notes.map((r: any) => r.author_id),
      ...paidMatches.map((r: any) => r.winner_user_id),
    ]);
    const nameOf = (id?: string | null) => (id ? nameMap.get(id)?.name ?? null : null);
    const walletOf = (id?: string | null) => (id ? nameMap.get(id)?.wallet ?? null : null);

    const payoutView = (m: any) => ({
      ...m,
      winner_name: nameOf(m.winner_user_id),
      winner_wallet: walletOf(m.winner_user_id) ?? seatWalletOf(m.id, m.winner_user_id),
      stuck_minutes: m.payout_claimed_at
        ? Math.floor((now - new Date(m.payout_claimed_at).getTime()) / 60_000)
        : null,
    });

    return json({
      ok: true,
      generated_at: new Date().toISOString(),
      thresholds: { stale_waiting_minutes: STALE_WAITING_MINUTES, payout_stuck_minutes: PAYOUT_STUCK_MINUTES },
      read_marks,
      counts: {
        disputed: disputed.length,
        integrity: integrity.length,
        payout_pending: payoutPending.length,
        payout_failed: payoutFailed.length,
        consumed_deposits: consumed.length,
        stale_waiting: waiting.length,
        banned: banned.length,
        notes: notes.length,
        payouts: paidMatches.length,
      },
      disputed: disputed.map((m: any) => ({
        ...m,
        players: (seatsByMatch.get(m.id) ?? []).sort((a, b) => a.seat - b.seat),
      })),
      integrity: integrity.map((r: any) => ({
        ...r,
        match_no: matchNoById.get(r.match_id) ?? null,
        user_name: nameOf(r.user_id),
        user_wallet: walletOf(r.user_id) ?? seatWalletOf(r.match_id, r.user_id),
      })),
      payout_pending: payoutPending.map(payoutView),
      payout_failed: payoutFailed.map(payoutView),
      // Deposit-centric: prefer the wallet that actually signed this deposit
      // (the seat row), falling back to the player's profile login wallet.
      consumed_deposits: consumed.map((r: any) => ({
        ...r,
        match_no: matchNoById.get(r.match_id) ?? null,
        user_name: nameOf(r.user_id),
        user_wallet: seatWalletOf(r.match_id, r.user_id) ?? walletOf(r.user_id),
      })),
      stale_waiting: waiting.map((m: any) => ({
        ...m,
        creator_name: nameOf(m.created_by),
        creator_wallet: walletOf(m.created_by),
        players: (waitSeatsByMatch.get(m.id) ?? []).sort((a, b) => a.seat - b.seat),
        seats_filled: (waitSeatsByMatch.get(m.id) ?? []).length,
        open_minutes: Math.floor((now - new Date(m.created_at).getTime()) / 60_000),
      })),
      banned,
      notes: notes.map((r: any) => ({ ...r, author_name: nameOf(r.author_id), author_wallet: walletOf(r.author_id) })),
      payouts: paidMatches.map((m: any) => {
        // Prefer the ledger row (exact paid amount at its recorded decimals);
        // fall back to 90% of the pot for matches whose ledger insert never
        // landed — pot_tokens is stored in WHOLE tokens, so decimals 0.
        const p = ledgerByMatch.get(m.id);
        const amount_raw = p?.amount_raw ?? Math.floor(Number(m.pot_tokens ?? 0) * 0.9);
        const decimals = p ? (p.decimals ?? TOKEN_DECIMALS) : 0;
        return {
          match_id: m.id,
          match_no: m.match_no,
          max_players: m.max_players,
          winner_user_id: m.winner_user_id,
          winner_name: nameOf(m.winner_user_id),
          winner_wallet: walletOf(m.winner_user_id) ?? seatWalletOf(m.id, m.winner_user_id),
          payout_tx: m.payout_tx,
          amount_raw,
          decimals,
          num_players: p?.num_players ?? m.max_players,
          created_at: p?.created_at ?? m.payout_claimed_at ?? m.ended_at,
          amount: amount_raw != null ? Number(amount_raw) / 10 ** decimals : null,
        };
      }),
    });
  } catch (err) {
    console.error("f10admin error:", err);
    return fail(String(err), 500);
  }
});
