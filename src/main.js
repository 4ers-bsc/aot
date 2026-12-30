// All dependencies are bundled from node_modules (NOT CDN imports), so the app
// never depends on a third-party CDN being reachable — and no third party can
// alter the code we run. The Solana libs (@solana/web3.js + @solana/spl-token)
// are still loaded lazily as separate local chunks — see loadSolana().
import { createClient } from "@supabase/supabase-js";
import { importSolanaWeb3, importSplToken, importBuffer, importDevtoolsDetector } from "./lazy-deps.js";
import { NETWORK, RPC_URL as SOLANA_RPC_URL, txExplorerUrl } from "./network.js";
import { createArenaGame } from "./game.js";
import { escapeHtml, tokensFromRaw, formatTokens } from "./utils.js";
import { mountViews } from "./views/index.js";
import { initHomeAnimations } from "./home-anim.js";
import { initHomeTutorial } from "./tutorial.js";
import { playHomeIntro, shouldPlayHomeIntro, teardownHomeIntro } from "./intro-video.js";
import { initAdmin } from "./admin.js";
import "./mobile-zoom-guard.js";
import { APPEARANCE_PRESETS, SKIN_IDS, normalizeSkin } from "./appearance.js";
import { createRoomClient, gameServerUrl } from "./net/roomClient.js";
import { GULAG_TOKEN, DEXSCREENER_URL } from "./gulag-token.js";
import { initGulagChart } from "./gulag-chart.js";
import {
  XLAYER, XLAYER_TOKEN, XLAYER_DECIMALS, xlayerConfigured, readSelectedChain, saveSelectedChain,
  connectEvmWallet, getEvmProvider, readXlayerBalance, depositXlayer, xlayerBuyUrl, xlayerDexUrl,
  listEvmProviders, setEvmProvider, startEip6963,
} from "./xlayer.js";

let payChain = readSelectedChain();
function isXLayer() { return payChain === "xlayer"; }
function activeDecimals() { return isXLayer() ? XLAYER_DECIMALS : GULAG_DECIMALS; }

mountViews();
initHomeAnimations();
// First-visit walkthrough — shows once when the home page loads (reveals after
// the boot splash lifts) and can be permanently dismissed via "Don't show again".
initHomeTutorial();
initGulagChart();

const SUPABASE_URL =
  import.meta.env?.VITE_SUPABASE_URL?.trim() || "https://sajvismyvcgaszjcafcr.supabase.co";
const SUPABASE_ANON_KEY =
  import.meta.env?.VITE_SUPABASE_ANON_KEY?.trim() || "";
if (!SUPABASE_ANON_KEY) console.error("VITE_SUPABASE_ANON_KEY is not set — Supabase calls will fail.");
const SIGN_IN_STATEMENT = "Sign in to The Gulag to play realtime PvP duels.";

// ---------------------------------------------------------------------------
// $GULAG Tokenomics constants
// GULAG_TOKEN (the SPL token mint) lives in gulag-token.js so the live chart
// widget and the rest of the client share one mint. ESCROW_WALLET is the
// escrow's Solana account address. The network (mainnet-beta) these live on is
// defined in network.js. Both are base58 Solana addresses.
// ---------------------------------------------------------------------------
const ESCROW_WALLET   = import.meta.env?.VITE_ESCROW_WALLET?.trim()  || "<ESCROW_WALLET_ADDRESS>";
// SPL token decimals. Pump.fun mints (this token's launchpad) always use 6, so
// 6 is the default. This is only the SEED value: resolveTokenDecimals() reads
// the real figure off the mint account on-chain at boot and corrects it, so a
// wrong/absent VITE_GULAG_DECIMALS can never desync the client from the mint.
// (A stale 9-vs-6 mismatch here silently divides every balance by 1000, makes a
// funded wallet read as "insufficient", and makes transferChecked fail on-chain
// because its decimals arg must equal the mint's — hence the self-correction.)
let GULAG_DECIMALS = Number(import.meta.env?.VITE_GULAG_DECIMALS ?? import.meta.env?.VITE_FIGHT10_DECIMALS ?? 6);
// Entry fee + winner share are tunables sourced from the pvp_config table via
// pvp_settings() (loaded at boot by loadPvpConfig). These are the historical
// literals, used until the DB read lands and as the fallback if it fails — they
// MUST match pvp_config's defaults and the edge functions' own fallbacks.
// ENTRY_FEE_RAW is recomputed whenever ENTRY_FEE changes.
let ENTRY_FEE       = 10000;          // $GULAG tokens per player
let ENTRY_FEE_RAW   = BigInt(ENTRY_FEE) * BigInt(10) ** BigInt(GULAG_DECIMALS);
// Winner's share of the pot. MUST match the treasurer/admin payout math
// ((total * winner_share_bps) / 10000): every place the UI promises a prize
// derives from this.
let WINNER_SHARE    = 0.9;
// Whether the authoritative entry fee + winner share have been loaded from the
// DB this session. The literals above are for DISPLAY ONLY until this is true —
// no money-moving action (deposit/join) may run against a guessed fee, because
// the server verifies the deposit against the exact pvp_config value and a
// mismatch means the player pays but cannot enter. Gated in startPvp(). (#3)
let pvpConfigReady = false;

// The Solana libraries (@solana/web3.js + @solana/spl-token, ~200 KB combined)
// are only needed for deposits and balance checks, never to reach the menu — so
// they are dynamically imported on first use instead of at boot. Vite
// code-splits them into separate chunks served from our own origin: nothing to
// download at boot, and no third-party CDN. A failed chunk load just surfaces as
// a deposit/balance error message, and a later retry re-attempts the download.
//
// @solana/spl-token's browser bundle assumes a Node-style global `Buffer`
// (it runs `Buffer.from(...)` at module top level), which browsers don't
// provide — so its chunk throws `ReferenceError: Buffer is not defined` the
// instant it's imported. We install the `buffer` polyfill as its own lazy
// chunk first (still zero boot cost) and only then pull in the Solana libs.
let _solanaPromise = null;
async function ensureBufferPolyfill() {
  if (typeof globalThis.Buffer === "undefined") {
    const buffer = await importBuffer();
    // `buffer` exports Buffer as a named export (and on default for CJS interop).
    globalThis.Buffer = buffer.Buffer ?? buffer.default?.Buffer;
  }
}
function loadSolana() {
  if (!_solanaPromise) {
    _solanaPromise = ensureBufferPolyfill()
      .then(() => Promise.all([importSolanaWeb3(), importSplToken()]))
      .then(([web3, splToken]) => ({ ...web3, ...splToken }))
      .catch((err) => {
        _solanaPromise = null; // allow a retry on the next call
        throw new Error("Could not load the Solana libraries — check your connection and try again.");
      });
  }
  return _solanaPromise;
}

// Lazy singleton — one Connection for all read-only calls. 'confirmed'
// commitment matches the deposit confirmation the client waits for.
let _connection = null;
async function getConnection() {
  const solana = await loadSolana();
  if (!_connection) {
    _connection = new solana.Connection(SOLANA_RPC_URL, "confirmed");
  }
  return _connection;
}

// Authoritative token decimals come from the mint account itself, not a
// hardcoded constant or env var — reading them from chain means the client can
// never disagree with the mint (and matches what the edge functions already do
// via getTokenSupply). getParsedAccountInfo returns info.decimals for both the
// classic SPL Token program and Token-2022, so this stays program-agnostic.
// Resolved once and cached; on any failure we keep the seed value rather than
// block money flow on an RPC hiccup. Recomputes ENTRY_FEE_RAW so the deposit
// amount and the pre-join balance gate use the corrected scale.
// The token program that OWNS the mint — classic SPL Token or Token-2022. It is
// part of an ATA's derivation seeds and must be passed to every spl-token call,
// or a Token-2022 mint's ATA is derived at the wrong (nonexistent) address and
// every balance reads as 0 / every deposit instruction targets the wrong program.
// Captured from the mint account's owner alongside decimals; null until resolved.
let _tokenProgramId = null;
let _decimalsResolved = false;
let _decimalsPromise = null;
async function resolveTokenDecimals() {
  if (_decimalsResolved || GULAG_TOKEN.startsWith("<")) return GULAG_DECIMALS;
  if (!_decimalsPromise) {
    _decimalsPromise = (async () => {
      const solana = await loadSolana();
      const connection = await getConnection();
      const info = await connection.getParsedAccountInfo(new solana.PublicKey(GULAG_TOKEN));
      const d = info?.value?.data?.parsed?.info?.decimals;
      // owner is the token program (classic or Token-2022). Cache it for ATA
      // derivation and deposit instruction building.
      if (info?.value?.owner) _tokenProgramId = new solana.PublicKey(info.value.owner);
      if (typeof d === "number" && Number.isInteger(d) && d >= 0 && d !== GULAG_DECIMALS) {
        GULAG_DECIMALS = d;
        ENTRY_FEE_RAW = BigInt(ENTRY_FEE) * BigInt(10) ** BigInt(GULAG_DECIMALS);
      }
      _decimalsResolved = true;
      return GULAG_DECIMALS;
    })().catch((err) => {
      _decimalsPromise = null; // allow a retry on the next call
      console.error("[resolveTokenDecimals]", err);
      return GULAG_DECIMALS;
    });
  }
  return _decimalsPromise;
}

// The mint's token program (classic SPL or Token-2022), resolving the mint
// first if needed. Falls back to the classic program only if resolution failed.
async function getTokenProgramId() {
  await resolveTokenDecimals();
  const solana = await loadSolana();
  return _tokenProgramId || new solana.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
}

// Wallet addresses are compared all over (login wallet vs deposit wallet,
// leaderboard rows vs the connected wallet). Solana addresses are base58 and
// CASE-SENSITIVE, so — unlike the old Ethereum 0x addresses — we must NOT
// lowercase them. Supabase may store a CAIP "solana:" prefix; strip only that
// leading segment and trim.
function normWallet(w) {
  const bare = (w ?? "").trim().split(":").pop().trim();
  // X Layer / EVM addresses are case-insensitive. Solana base58 stays exact.
  return /^0x[0-9a-fA-F]{40}$/.test(bare) ? bare.toLowerCase() : bare;
}

const els = {
  signInWalletBtn: document.getElementById("signInWalletBtn"),
  howToPlayBtn: document.getElementById("howToPlayBtn"),
  profileBtn: document.getElementById("profileBtn"),
  profileOverlay: document.getElementById("profileOverlay"),
  profileClose: document.getElementById("profileClose"),
  profileNameInput: document.getElementById("profileNameInput"),
  profileHint: document.getElementById("profileHint"),
  profileWins: document.getElementById("profileWins"),
  profileLosses: document.getElementById("profileLosses"),
  profileWinRate: document.getElementById("profileWinRate"),
  profileGames: document.getElementById("profileGames"),
  profileStreak: document.getElementById("profileStreak"),
  profileBest: document.getElementById("profileBest"),
  profileLevel: document.getElementById("profileLevel"),
  profilePoints: document.getElementById("profilePoints"),
  profileLevelFill: document.getElementById("profileLevelFill"),
  profileLevelNext: document.getElementById("profileLevelNext"),
  profileSaveBtn: document.getElementById("profileSaveBtn"),
  profileTabs: Array.from(document.querySelectorAll("[data-ptab]")),
  profileBodies: Array.from(document.querySelectorAll("[data-pbody]")),
  historyList: document.getElementById("historyList"),
  pfWins: document.getElementById("pfWins"),
  pfLosses: document.getElementById("pfLosses"),
  demoBtn: document.getElementById("demoBtn"),
  pvpBtn: document.getElementById("pvpBtn"),
  signOutBtn: document.getElementById("signOutBtn"),
  appStatus: document.getElementById("appStatus"),
  arenaMount: document.getElementById("arenaMount"),
  howToOverlay: document.getElementById("howToOverlay"),
  howToClose: document.getElementById("howToClose"),
  whitepaperBtn: document.getElementById("whitepaperBtn"),
  whitepaperOverlay: document.getElementById("whitepaperOverlay"),
  whitepaperClose: document.getElementById("whitepaperClose"),
  pauseOverlay: document.getElementById("pauseOverlay"),
  pauseClose: document.getElementById("pauseClose"),
  resumeBtn: document.getElementById("resumeBtn"),
  pauseHowToBtn: document.getElementById("pauseHowToBtn"),
  leaveMatchBtn: document.getElementById("leaveMatchBtn"),
  pvpSizeOverlay: document.getElementById("pvpSizeOverlay"),
  pvpSizeClose: document.getElementById("pvpSizeClose"),
  pvpSizeBtns: Array.from(document.querySelectorAll("[data-size]")),
  pvpLobby: document.getElementById("pvpLobby"),
  pvpLobbyStatus: document.getElementById("pvpLobbyStatus"),
  pvpLobbyMeta: document.getElementById("pvpLobbyMeta"),
  pvpLobbyWarning: document.getElementById("pvpLobbyWarning"),
  pvpLobbyOnline: document.getElementById("pvpLobbyOnline"),
  lobbyPlayers: document.getElementById("lobbyPlayers"),
  pvpCancelBtn: document.getElementById("pvpCancelBtn"),
  onlineCount: document.getElementById("onlineCount"),
  matchStarting: document.getElementById("matchStarting"),
  matchStartCount: document.getElementById("matchStartCount"),
  gameOver: document.getElementById("gameOver"),
  gameOverTitle: document.getElementById("gameOverTitle"),
  gameOverReason: document.getElementById("gameOverReason"),
  gameOverWins: document.getElementById("gameOverWins"),
  gameOverLosses: document.getElementById("gameOverLosses"),
  gameOverName: document.getElementById("gameOverName"),
  gameOverMenuBtn: document.getElementById("gameOverMenuBtn"),
  gameOverPlayAgainBtn: document.getElementById("gameOverPlayAgainBtn"),
  gameOverPvpBtn: document.getElementById("gameOverPvpBtn"),
  gameOverHomeBtn: document.getElementById("gameOverHomeBtn"),
  logFeed: document.getElementById("logFeed")
};

// createClient throws on an empty key, which would kill the whole module and
// strand the loading screen. A placeholder key lets the app reach the menu in a
// degraded state (every Supabase call fails visibly) instead of bricking boot.
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY || "anon-key-not-configured", {
  auth: { persistSession: true, autoRefreshToken: true }
});

// Internal ops dashboard (#admin or Ctrl/Cmd+Shift+A). Access is gated by the
// f10admin edge function's admin allowlist — non-admins just see "Not authorized".
initAdmin(supabase);

const state = {
  user: null,
  profile: null,
  match: null, // { id, mode: 'demo'|'pvp', status, finished, maxPlayers, matchNo }
  seat: null,
  remoteIds: new Set(),
  remoteNames: new Map(), // userId -> display_name, for disconnect/reconnect toasts
  remoteSeen: new Set(),  // every rival seen this match — re-adding one means a reconnect
  started: false,
  channel: null,
  iRoomFiller: false,
  pingInterval: null,
  depositPollTimer: null,
  startFallbackTimer: null,
  pendingDepositTx: null, // deposit sig saved across join retries so player never pays twice
  pendingDepositWallet: null, // wallet that signed the deposit, recorded with the seat for payout verification
  // Per-lobby match length, loaded from the match_config table (single source of
  // truth shared with the server). Seeded with the defaults as a fallback.
  matchDurations: { 2: 300, 5: 420 },
  presenceChannel: null,
};

// ---------------------------------------------------------------------------
// Pending-deposit persistence. A confirmed on-chain deposit that hasn't bought
// a seat yet must survive reloads/crashes — the fee is non-refundable, and
// before this the signature lived only in memory: a reload between "deposit
// confirmed" and "seat taken" stranded 10,000 $GULAG in escrow with no way to
// retry. Keyed per user so one wallet's deposit can never leak to another.
// ---------------------------------------------------------------------------
function pendingDepositKey() {
  return state.user?.id ? `f10_pending_deposit_${state.user.id}` : null;
}
function savePendingDeposit(tx, wallet) {
  state.pendingDepositTx = tx || null;
  state.pendingDepositWallet = wallet || null;
  const key = pendingDepositKey();
  if (!key) return;
  try {
    if (tx) localStorage.setItem(key, JSON.stringify({ tx, wallet }));
    else localStorage.removeItem(key);
  } catch (_) { /* private browsing — in-memory copy still works this session */ }
}
function loadPendingDeposit() {
  const key = pendingDepositKey();
  if (!key) return;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved?.tx) {
      state.pendingDepositTx = saved.tx;
      state.pendingDepositWallet = saved.wallet || null;
    }
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Maintenance mode. A single-row `maintain` table gates the whole app: when its
// `value` is 'y', the site shows an "under maintenance" screen and nothing else
// loads or works. Flip it from the Supabase dashboard (update maintain set
// value = 'y' / 'n'). Fails OPEN — a read error (network / Supabase hiccup) is
// treated as "not in maintenance" so a transient outage can't black out the site.
// ---------------------------------------------------------------------------
async function isUnderMaintenance() {
  try {
    const { data, error } = await supabase.from("maintain").select("value").limit(1).maybeSingle();
    if (error) { console.error("maintenance check failed:", error); return false; }
    return String(data?.value ?? "").trim().toLowerCase() === "y";
  } catch (e) {
    console.error("maintenance check failed:", e);
    return false;
  }
}

// Replace the whole page with a blocking "under maintenance" notice. Sits above
// every other overlay (incl. the ops dashboard) so no game button or shortcut
// works while the arena is down.
function showMaintenance() {
  const loadingVideo = document.getElementById("loadingBgVideo");
  if (loadingVideo) loadingVideo.pause();
  teardownHomeIntro();
  document.getElementById("appLoading")?.remove();
  if (document.getElementById("maintenanceOverlay")) return;
  const el = document.createElement("div");
  el.id = "maintenanceOverlay";
  el.className = "maintenance-overlay";
  el.innerHTML = `
    <div class="maintenance-box">
      <div class="maintenance-icon">🛠️</div>
      <h1 class="maintenance-title">UNDER MAINTENANCE</h1>
      <p class="maintenance-text">The Gulag is temporarily down for maintenance.<br>We'll be back shortly — thanks for your patience.</p>
    </div>`;
  document.body.appendChild(el);
  document.body.classList.add("maintenance-on");
}

// Load per-lobby match durations from the DB so the client timer matches the
// server's settlement deadline. Best-effort: the defaults above are used on
// failure, and a too-short client timer can't shorten the match anyway (the
// server enforces started_at + config duration).
async function loadMatchConfig() {
  try {
    const { data, error } = await supabase.from("match_config").select("max_players, duration_seconds");
    if (error || !data) return;
    for (const r of data) state.matchDurations[r.max_players] = r.duration_seconds;
  } catch (e) {
    console.error("loadMatchConfig error:", e);
  }
}

// Load the global PvP tunables (entry fee, winner share) from the DB so the UI
// and deposit amount track pvp_config instead of baked-in literals. Best-effort:
// the constants above are used on failure, and join_pvp_match + the payout edge
// functions enforce the authoritative values server-side regardless. The player
// cap is read separately via pvp_capacity() at the pre-payment check.
async function loadPvpConfig() {
  try {
    const { data, error } = await supabase.rpc("pvp_settings");
    if (error || !data) return false;
    const feeOk   = Number.isFinite(data.entry_fee_tokens) && data.entry_fee_tokens > 0;
    const shareOk = Number.isFinite(data.winner_share_bps) && data.winner_share_bps > 0;
    // A partial/garbage config is treated as NOT ready — we never move money
    // against a half-loaded fee. Both fields must be present and sane.
    if (!feeOk || !shareOk) return false;
    ENTRY_FEE = data.entry_fee_tokens;
    ENTRY_FEE_RAW = BigInt(ENTRY_FEE) * BigInt(10) ** BigInt(GULAG_DECIMALS);
    WINNER_SHARE = data.winner_share_bps / 10000;
    pvpConfigReady = true;
    return true;
  } catch (e) {
    console.error("loadPvpConfig error:", e);
    return false;
  }
}

// Ensure the authoritative entry fee/share are loaded before any paid action.
// Retries the load once if the boot fire-and-forget hasn't landed (or failed).
async function ensurePvpConfigReady() {
  if (pvpConfigReady) return true;
  return await loadPvpConfig();
}

// ---------------------------------------------------------------------------
// Live "players online" count — anyone with the app open, not just players in
// a match. Uses a Realtime presence channel rather than a DB table: presence
// membership already IS the count, no polling or writes needed. Independent
// of login — an anonymous per-tab key (cached in sessionStorage so a reload
// doesn't register as a second visitor) is used until/unless the wallet
// connects, at which point tracking continues under the same channel.
function startOnlinePresence() {
  // crypto.randomUUID needs a secure context and iOS 15.4+, and sessionStorage
  // can throw in private browsing — neither may stop the app from booting.
  let key = null;
  try { key = sessionStorage.getItem("f10_presence_key"); } catch (_) {}
  if (!key) {
    key = typeof crypto?.randomUUID === "function"
      ? crypto.randomUUID()
      : `f10-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    try { sessionStorage.setItem("f10_presence_key", key); } catch (_) {}
  }
  try {
    const channel = supabase.channel("online-players", { config: { presence: { key } } });
    channel
      .on("presence", { event: "sync" }, () => {
        renderOnlineCount(Object.keys(channel.presenceState()).length);
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") channel.track({ online_at: Date.now() });
      });
    state.presenceChannel = channel;
  } catch (e) {
    console.error("startOnlinePresence error:", e);
  }
}

function renderOnlineCount(count) {
  if (els.onlineCount) els.onlineCount.textContent = String(count);
  if (els.pvpLobbyOnline) {
    els.pvpLobbyOnline.textContent = `${count} player${count === 1 ? "" : "s"} online`;
  }
}

// ---------------------------------------------------------------------------
// Shadow damage ledger (Option A, Phase 0)
// ---------------------------------------------------------------------------
// Records the outgoing damage the LOCAL player deals to each opponent, plus any
// kills it lands. Flushed to the server at match end so finalize_match can
// derive each player's HP from what *others* reported — independently of the
// self-reported HP that currently decides the winner. Runs in shadow mode: it
// only populates matches.shadow_winner for comparison and does NOT yet affect
// payouts. See supabase migration 20260627_shadow_damage_ledger.sql.
const ledger = {
  startMs: 0,
  flushed: false,
  damage: new Map(), // victimId -> { total, hits, firstT, lastT }
  kills: new Map(),  // victimId -> t_ms
  reset() {
    this.startMs = Date.now();
    this.flushed = false;
    this.damage.clear();
    this.kills.clear();
  },
  recordHit(victimId, dmg) {
    if (!victimId || !dmg) return;
    const t = Date.now() - this.startMs;
    const e = this.damage.get(victimId) ?? { total: 0, hits: 0, firstT: t, lastT: t };
    e.total += dmg;
    e.hits += 1;
    e.lastT = t;
    this.damage.set(victimId, e);
  },
  recordKill(victimId) {
    if (!victimId || this.kills.has(victimId)) return;
    this.kills.set(victimId, Date.now() - this.startMs);
  },
};

// ── Anti-manipulation (client side) ──────────────────────────────────────────
// The server rejects impossible/out-of-context combat writes and over-rate RPCs
// with an error message we can recognise. When the SERVER says a request was a
// manipulation attempt, we remove the player from the match immediately. We only
// react to server verdicts — never to local guesses — so honest players are
// never wrongly kicked.
let _kicked = false;
function isIntegrityError(err) {
  const m = (err?.message || err?.error || err?.error_description || "").toString().toLowerCase();
  return m.includes("cheat_detected") || m.includes("rate_limited");
}
function kickForManipulation(reason) {
  if (_kicked) return;
  _kicked = true;
  stopIntegrityWatch();
  stopHeartbeat();
  try { if (state.channel) supabase.removeChannel(state.channel); } catch (_) {}
  // NON-blocking notice — window.alert() freezes the whole page (no input at all)
  // until dismissed, so we show an overlay and hard-reload to a clean menu shortly
  // after (the match settles server-side).
  try {
    const el = document.createElement("div");
    el.style.cssText =
      "position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;" +
      "background:rgba(0,0,0,0.9);color:#ffffff;font-family:var(--font-head);font-size:18px;" +
      "text-align:center;padding:24px;letter-spacing:0.04em";
    el.textContent = reason || "You were removed from the match.";
    document.body.appendChild(el);
  } catch (_) {}
  setTimeout(() => { try { window.location.reload(); } catch (_) {} }, 1600);
}

// Devtools watch during a live match — TELEMETRY ONLY. Detection libraries
// misfire (docked panels, unusual browsers, extensions that touch console), and
// with a real, non-refundable entry fee at stake a false-positive kick costs an
// honest player money. So an open console is recorded as an integrity signal
// for review, never auto-punished; actual cheating is caught server-side
// (write-time validation + settlement rate caps), where kicks remain in force.
let _devtoolsDetector = null;
let _dtListenerAdded = false;
let _dtReported = false;
function onDevtoolsChange(isOpen) {
  if (!isOpen || _kicked || _dtReported) return;
  if (state.match?.mode === "pvp" && !state.match?.finished) {
    _dtReported = true; // one signal per match is enough for review
    reportIntegritySignal("devtools_open", {});
  }
}
// Prefer a NON-PAUSING checker set (exclude the debugger checker so the game
// never freezes); fall back to the library default if the module shape differs.
function buildDetector(mod) {
  const ns = (mod.default && typeof mod.default === "object") ? mod.default : mod;
  const Detector = mod.DevtoolsDetector || ns.DevtoolsDetector;
  const checkers = mod.checkers || ns.checkers;
  if (Detector && checkers) {
    const list = [
      "regToStringChecker", "elementIdChecker", "functionToStringChecker",
      "dateToStringChecker", "depRegToStringChecker", "devtoolsFormatterChecker",
      "erudaChecker",
    ].map((k) => checkers[k]).filter(Boolean);
    if (list.length) { try { return new Detector({ checkers: list }); } catch (_) { /* fall through */ } }
  }
  const d = mod.devtoolsDetector
    || (mod.default && typeof mod.default.launch === "function" ? mod.default : null)
    || (typeof mod.launch === "function" ? mod : null);
  return (d && typeof d.addListener === "function" && typeof d.launch === "function") ? d : null;
}
async function startIntegrityWatch() {
  _dtReported = false; // fresh signal budget for the new match
  try {
    if (!_devtoolsDetector) {
      const mod = await importDevtoolsDetector();
      _devtoolsDetector = buildDetector(mod);
      if (!_devtoolsDetector) { console.error("devtools detector: unexpected module shape"); return; }
    }
    if (!_dtListenerAdded) { _devtoolsDetector.addListener(onDevtoolsChange); _dtListenerAdded = true; }
    _devtoolsDetector.launch();
  } catch (e) {
    console.error("devtools detector unavailable:", e);
  }
}
function stopIntegrityWatch() {
  try { _devtoolsDetector?.stop(); } catch (_) { /* not launched */ }
}

// Liveness heartbeat: while in an active match, tell the server we're still here
// every few seconds. If this lapses (tab closed / dropped), finalize_match marks
// us disconnected so the match can settle without waiting on us.
let _heartbeatTimer = null;
function startHeartbeat(matchId) {
  stopHeartbeat();
  if (!matchId) return;
  // NB: supabase.rpc() returns a thenable (not a real Promise), so `.catch()`
  // does not exist on it — calling it would throw synchronously. Await inside a
  // try/catch instead so a heartbeat failure can never break the caller.
  const beat = async () => {
    try { await supabase.rpc("heartbeat", { p_match_id: matchId }); } catch (_) {}
  };
  beat();
  _heartbeatTimer = setInterval(beat, 5000);
}
function stopHeartbeat() {
  if (_heartbeatTimer) { clearInterval(_heartbeatTimer); _heartbeatTimer = null; }
}
let _integrityRpcDisabled = false;
async function reportIntegritySignal(kind, detail) {
  if (_integrityRpcDisabled) return;
  try {
    const { error } = await supabase.rpc("report_integrity_signal", {
      p_match_id: state.match?.id ?? null, p_kind: kind, p_detail: detail ?? null,
    });
    // If the RPC isn't available yet (migration not applied), stop calling it so
    // we don't spam the console with 404s.
    if (error) _integrityRpcDisabled = true;
  } catch (_) { _integrityRpcDisabled = true; }
}

// Insert this player's offense (damage dealt + kills landed) before reporting
// the match result. Idempotent: a match flushes at most once. Best-effort — a
// failure here must never block the existing settlement/payout path, EXCEPT a
// server 'cheat_detected' verdict, which removes the player immediately.
async function flushLedger(matchId) {
  if (!matchId || ledger.flushed) return;
  ledger.flushed = true;
  const uid = state.user?.id;
  if (!uid) return;
  const damageRows = [...ledger.damage].map(([victim, e]) => ({
    match_id: matchId, attacker: uid, victim,
    total_damage: Math.round(e.total), hit_count: e.hits,
    first_t_ms: e.firstT, last_t_ms: e.lastT,
  }));
  const killRows = [...ledger.kills].map(([victim, t]) => ({
    match_id: matchId, attacker: uid, victim, t_ms: t,
  }));
  try {
    if (damageRows.length) {
      // ignoreDuplicates makes this ON CONFLICT DO NOTHING. Without it supabase-js
      // emits ON CONFLICT DO UPDATE, which needs UPDATE privilege — match_damage is
      // deliberately insert-only under RLS, so the flush would fail with
      // "permission denied" on every match and settlement would see zero damage.
      const { error } = await supabase.from("match_damage").upsert(damageRows, { onConflict: "match_id,attacker,victim", ignoreDuplicates: true });
      if (error) {
        if (isIntegrityError(error)) return kickForManipulation("Removed: invalid combat data detected.");
        console.error("ledger flush error:", error);
      }
    }
    if (killRows.length) {
      const { error } = await supabase.from("match_kills").upsert(killRows, { onConflict: "match_id,victim", ignoreDuplicates: true });
      if (error) {
        if (isIntegrityError(error)) return kickForManipulation("Removed: invalid combat data detected.");
        console.error("ledger flush error:", error);
      }
    }
  } catch (e) {
    if (isIntegrityError(e)) return kickForManipulation("Removed: invalid combat data detected.");
    console.error("ledger flush error:", e);
  }
}

// Read this player's kill count back from the server (match_kills). RLS lets a
// member read the match's rows, and every row is write-guarded to attacker =
// auth.uid(), so this is a server-sourced count rather than the client's word.
// Returns null on any failure so callers can fall back to the local ledger.
async function fetchVerifiedKills(matchId) {
  if (!matchId || !state.user?.id) return null;
  try {
    const { count, error } = await supabase
      .from("match_kills")
      .select("victim", { count: "exact", head: true })
      .eq("match_id", matchId)
      .eq("attacker", state.user.id);
    if (error) { console.error("fetchVerifiedKills error:", error); return null; }
    return count ?? 0;
  } catch (e) {
    console.error("fetchVerifiedKills error:", e);
    return null;
  }
}

const game = createArenaGame({
  mount: els.arenaMount,
  onLocalState: (snapshot) => {
    if (gameServerUrl() && state.match?.mode === "pvp") return;
    state.channel?.send({ type: "broadcast", event: "state", payload: { userId: state.user?.id, snapshot } });
  },
  onAttack: (attackEvent) => {
    if (gameServerUrl() && state.match?.mode === "pvp") return;
    state.channel?.send({ type: "broadcast", event: "attack", payload: attackEvent });
    // Shadow ledger: accumulate damage we dealt to a networked opponent.
    // Grenades are excluded here — their real damage (blast falloff, splash on
    // other opponents, or a miss) is only known when the explosion resolves,
    // so it arrives through onGrenadeDamage instead.
    if (state.match?.mode === "pvp" && attackEvent?.targetId && attackEvent.fromId === state.user?.id && !attackEvent.isGrenade) {
      ledger.recordHit(attackEvent.targetId, attackEvent.dmg);
    }
  },
  onGrenadeDamage: ({ victimId, dmg }) => {
    if (state.match?.mode === "pvp") ledger.recordHit(victimId, dmg);
  },
  onLocalKill: ({ victimId }) => {
    if (state.match?.mode === "pvp") ledger.recordKill(victimId);
  },
  onResultSuggestion: (result, standings) => {
    reportResult(result, { standings }).catch((err) => console.error(err));
  },
  onDemoResult: (result, standings, stats) => {
    if (state.match?.mode !== "demo" || state.match.finished) return;
    state.match.finished = true;
    const win = result === "win";
    showGameOver(
      win ? "win" : "loss",
      win ? "Demo victory — you were the last fighter standing." : "Demo defeat — you were eliminated.",
      standings,
      null,
      stats?.kills ?? 0,
      stats?.timeMs ?? 0
    );
    const dmgEl = document.getElementById("gameOverDamage");
    const dmgWrap = document.getElementById("gameOverDamageWrap");
    if (dmgEl) dmgEl.textContent = String(stats?.damage ?? 0);
    dmgWrap?.classList.remove("hidden");
    document.getElementById("gameOverPrize")?.classList.add("hidden");
    document.getElementById("gameOverRetryBtn")?.classList.add("hidden");
    setGameOverActions();
  },
  // HUD menu button (top-right): open the in-game menu, same as pressing Esc.
  // Settings stays reachable through that menu's Settings entry.
  onMenu: () => {
    if (state.match && !state.match.finished) els.pauseOverlay.classList.add("show");
    else game.openSettings();
  }
});
// -- Player skin (profile → APPEARANCE tab) ----------------------------------
// Four fixed skins (Fighter, Knight, degentx, degenty). Picking a card applies
// the skin live and remembers it on this device; the Save button writes the
// preference to the wallet profile (profiles.skin_id — the "default character").
// Which skins a player has at all comes from profiles.skins (server-managed;
// everyone has 1, 2, 3 and 4 today).
const SKIN_KEY = "f10_skin";
let activeSkin = "1";
let availableSkins = SKIN_IDS.map(Number);
try { activeSkin = normalizeSkin(JSON.parse(localStorage.getItem(SKIN_KEY) || "null")); } catch { /* corrupted storage → default */ }

function applySkin(id) {
  activeSkin = normalizeSkin(id);
  game.setPlayerAppearance({ style: activeSkin, colors: APPEARANCE_PRESETS[activeSkin] });
  if (appearancePreview) appearancePreview.setAppearance(activeSkin, APPEARANCE_PRESETS[activeSkin]);
  try { localStorage.setItem(SKIN_KEY, JSON.stringify(activeSkin)); } catch { /* private mode */ }
  renderSkinCards();
}

function renderSkinCards() {
  document.querySelectorAll("#skinCards .skin-card").forEach((c) => {
    c.classList.toggle("active", c.dataset.skin === activeSkin);
    c.disabled = !availableSkins.includes(Number(c.dataset.skin));
  });
}

async function saveSkin() {
  const hint = document.getElementById("skinHint");
  if (!state.user?.id) {
    if (hint) hint.textContent = "Saved on this device. Connect your wallet to sync it to your profile.";
    return;
  }
  const { error } = await supabase.from("profiles").update({ skin_id: Number(activeSkin) }).eq("user_id", state.user.id);
  if (error) {
    console.error("skin save error:", error);
    if (hint) hint.textContent = "Could not save — try again.";
    return;
  }
  if (state.profile) state.profile.skin_id = Number(activeSkin);
  if (hint) hint.textContent = "Saved to your wallet profile.";
}

// The preview owns a WebGL context, so it's created lazily the first time the
// APPEARANCE tab is opened rather than at boot.
let appearancePreview = null;
function updateAppearancePreview() {
  const host = document.getElementById("appearancePreview");
  if (!host) return;
  if (!appearancePreview) appearancePreview = game.mountAppearancePreview(host);
  appearancePreview?.setAppearance(activeSkin, APPEARANCE_PRESETS[activeSkin]);
}

bindUi();
applySkin(activeSkin);
init();

function bindUi() {
  els.signInWalletBtn.addEventListener("click", signIn);
  document.getElementById("joinFightBtn")?.addEventListener("click", signIn);
  els.demoBtn.addEventListener("click", startDemo);
  els.pvpBtn.addEventListener("click", startPvp);
  els.howToPlayBtn.addEventListener("click", () => els.howToOverlay.classList.add("show"));
  els.howToClose.addEventListener("click", () => els.howToOverlay.classList.remove("show"));
  els.whitepaperBtn?.addEventListener("click", () => els.whitepaperOverlay.classList.add("show"));
  document.getElementById("homeLeaderboardBtn")?.addEventListener("click", () => { openLeaderboard().catch((e) => console.error(e)); });
  // Landing-section CTAs (below the fold) — same actions as the hero buttons.
  document.getElementById("secPlayBtn")?.addEventListener("click", startPvp);
  document.getElementById("secHowToBtn")?.addEventListener("click", () => els.howToOverlay.classList.add("show"));
  document.getElementById("secWhitepaperBtn")?.addEventListener("click", () => els.whitepaperOverlay?.classList.add("show"));
  els.whitepaperClose?.addEventListener("click", () => els.whitepaperOverlay.classList.remove("show"));
  els.whitepaperOverlay?.addEventListener("pointerdown", (e) => {
    if (e.target === els.whitepaperOverlay) els.whitepaperOverlay.classList.remove("show");
  });
  els.profileBtn.addEventListener("click", () => openProfile());
  // The nav $GULAG balance chip jumps straight to the profile's $GULAG tab.
  document.getElementById("gulagBalance")?.addEventListener("click", () => openProfile("holdings"));
  // Holder perk "PLAY THE GULAG PVP": close the profile and enter the PvP flow.
  document.getElementById("perkPlayPvpBtn")?.addEventListener("click", () => {
    els.profileOverlay.classList.remove("show");
    startPvp();
  });
  els.profileClose.addEventListener("click", () => els.profileOverlay.classList.remove("show"));
  els.profileOverlay.addEventListener("pointerdown", (e) => {
    if (e.target === els.profileOverlay) els.profileOverlay.classList.remove("show");
  });
  els.profileSaveBtn.addEventListener("click", saveProfile);
  els.profileNameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") saveProfile(); });
  els.profileTabs.forEach((t) => t.addEventListener("click", () => selectProfileTab(t.dataset.ptab)));
  document.querySelectorAll("#skinCards .skin-card").forEach((c) => c.addEventListener("click", () => {
    const hint = document.getElementById("skinHint");
    if (hint) hint.textContent = "";
    applySkin(c.dataset.skin);
  }));
  document.getElementById("skinSaveBtn")?.addEventListener("click", () => saveSkin().catch((e) => console.error("skin save error:", e)));
  // First-sign-in onboarding: pick name + avatar.
  document.getElementById("onboardContinueBtn")?.addEventListener("click", () => completeOnboarding());
  document.getElementById("onboardName")?.addEventListener("keydown", (e) => { if (e.key === "Enter") completeOnboarding(); });
  document.querySelectorAll("#onboardSkins .onboard-skin").forEach((c) => c.addEventListener("click", () => {
    onboardSkin = normalizeSkin(c.dataset.skin);
    renderOnboardSkins();
    updateOnboardPreview();
  }));
  els.pvpCancelBtn.addEventListener("click", () => leaveMatch());
  // Returning to the menu after a match fully reloads the page. This guarantees a
  // clean slate (3D scene, realtime channel, match state) for the next game.
  els.gameOverMenuBtn.addEventListener("click", () => { window.location.reload(); });
  els.gameOverPlayAgainBtn?.addEventListener("click", async () => {
    if (state.match?.mode === "demo") {
      hideGameOver();
      startDemo();
      return;
    }
    await leaveMatch({ skipConfirm: true });
    startPvp();
  });
  els.gameOverPvpBtn?.addEventListener("click", async () => {
    await leaveMatch({ skipConfirm: true });
    startPvp();
  });
  els.gameOverHomeBtn?.addEventListener("click", () => { leaveMatch({ skipConfirm: true }); });
  document.getElementById("gameOverRetryBtn")?.addEventListener("click", () => retryPayout());
  els.pvpSizeClose.addEventListener("click", () => els.pvpSizeOverlay.classList.remove("show"));
  els.pvpSizeOverlay.addEventListener("pointerdown", (e) => {
    if (e.target === els.pvpSizeOverlay) els.pvpSizeOverlay.classList.remove("show");
  });
  els.pvpSizeBtns.forEach((b) =>
    b.addEventListener("click", () => {
      els.pvpSizeOverlay.classList.remove("show");
      joinPvp(parseInt(b.dataset.size, 10));
    })
  );
  els.howToOverlay.addEventListener("pointerdown", (e) => {
    if (e.target === els.howToOverlay) els.howToOverlay.classList.remove("show");
  });
  // Hamburger menu — same actions as the home buttons.
  // startPvp() already falls back to signIn() when no wallet is connected.
  const navMenu = document.getElementById("navMenu");
  const hamburgerBtn = document.getElementById("navHamburgerBtn");
  const closeNavMenu = () => {
    navMenu?.classList.remove("open");
    hamburgerBtn?.setAttribute("aria-expanded", "false");
  };
  const navActions = [
    ["menuPlayPvpBtn",    startPvp],
    ["menuLeaderboardBtn", () => { openLeaderboard().catch((e) => console.error(e)); }],
    ["menuHowToBtn",      () => els.howToOverlay.classList.add("show")],
    ["menuWhitepaperBtn", () => els.whitepaperOverlay?.classList.add("show")],
    ["signOutBtn",        signOut],
  ];
  navActions.forEach(([id, action]) =>
    document.getElementById(id)?.addEventListener("click", () => { closeNavMenu(); action(); })
  );
  hamburgerBtn?.addEventListener("click", (e) => {
    e.stopPropagation(); // keep the document click-away handler from re-closing it
    const open = navMenu?.classList.toggle("open");
    hamburgerBtn.setAttribute("aria-expanded", String(!!open));
  });
  document.addEventListener("click", (e) => {
    if (navMenu?.classList.contains("open") && !navMenu.contains(e.target)) closeNavMenu();
  });
  // In-game menu (Esc opens it — does NOT quit the match)
  els.resumeBtn.addEventListener("click", () => els.pauseOverlay.classList.remove("show"));
  els.pauseClose.addEventListener("click", () => els.pauseOverlay.classList.remove("show"));
  els.pauseOverlay.addEventListener("pointerdown", (e) => {
    if (e.target === els.pauseOverlay) els.pauseOverlay.classList.remove("show");
  });
  els.pauseHowToBtn.addEventListener("click", () => {
    els.pauseOverlay.classList.remove("show");
    els.howToOverlay.classList.add("show");
  });
  els.leaveMatchBtn.addEventListener("click", async () => {
    els.pauseOverlay.classList.remove("show");
    const isActivePvp = state.match?.mode === "pvp" && state.match?.status !== "waiting";
    const confirmMsg = isActivePvp
      ? "Leave this match now? You'll forfeit the fight and your entry fee stays in the pot."
      : "Leave this match now?";
    const ok = await confirmDialog(confirmMsg);
    if (!ok) return;
    // A confirmed leave fully reloads the page for a clean slate (matches the
    // game-over "Main Menu" behavior). A cancelled forfeit prompt does not.
    const left = await leaveMatch({ skipConfirm: true });
    if (left) window.location.reload();
  });
  // Leaderboard tab strip (points / wins / $GULAG holdings).
  document.querySelectorAll("[data-lbtab]").forEach((btn) =>
    btn.addEventListener("click", () => { selectLeaderboardTab(btn.dataset.lbtab).catch((e) => console.error(e)); })
  );
  // Leaderboard filters: free-text name/wallet filter + "YOUR WALLET" toggle.
  document.getElementById("leaderboardFilter")?.addEventListener("input", (e) => {
    lbFilterQuery = e.target.value;
    renderLeaderboardList();
  });
  document.getElementById("leaderboardMeBtn")?.addEventListener("click", (e) => {
    lbMineOnly = !lbMineOnly;
    e.currentTarget.classList.toggle("active", lbMineOnly);
    renderLeaderboardList();
  });
  // Leaderboard + Buy-$GULAG overlays: close button and backdrop click.
  [["leaderboardOverlay", "leaderboardClose"], ["buyGulagOverlay", "buyGulagClose"]].forEach(([ovId, closeId]) => {
    const ov = document.getElementById(ovId);
    document.getElementById(closeId)?.addEventListener("click", () => ov?.classList.remove("show"));
    ov?.addEventListener("pointerdown", (e) => { if (e.target === ov) ov.classList.remove("show"); });
  });
  document.getElementById("pauseSettingsBtn")?.addEventListener("click", () => {
    els.pauseOverlay.classList.remove("show");
    game.openSettings();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (navMenu?.classList.contains("open")) { closeNavMenu(); return; }
    const open = document.querySelector(".overlay.show");
    if (open) { open.classList.remove("show"); return; } // close topmost overlay
    if (state.match && !state.match.finished) els.pauseOverlay.classList.add("show");
  });
}

function selectProfileTab(tab) {
  els.profileTabs.forEach((t) => t.classList.toggle("active", t.dataset.ptab === tab));
  els.profileBodies.forEach((b) => b.classList.toggle("hidden", b.dataset.pbody !== tab));
  if (tab === "history") loadHistory().catch((e) => console.error(e));
  if (tab === "holdings") loadHoldings().catch((e) => console.error(e));
  if (tab === "appearance") updateAppearancePreview();
}

function bindChainPicker() {
  startEip6963();
  const root = document.getElementById("chainPicker");
  if (!root) return;
  const sync = () => {
    root.querySelectorAll("[data-chain]").forEach((btn) => {
      const chain = btn.getAttribute("data-chain");
      const disabled = chain === "xlayer" && !xlayerConfigured();
      btn.classList.toggle("active", chain === payChain);
      btn.disabled = disabled;
      btn.title = disabled ? "X Layer opens after the token and escrow addresses are set" : "";
    });
  };
  root.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-chain]");
    if (!btn || btn.disabled) return;
    const next = btn.getAttribute("data-chain") === "xlayer" ? "xlayer" : "solana";
    if (next === payChain) return;
    payChain = next;
    saveSelectedChain(payChain);
    sync();
    window.dispatchEvent(new CustomEvent("gulag:chain", { detail: payChain }));
    if (state.user) {
      await signOut();
      setStatus(payChain === "xlayer" ? "Switched to X Layer — connect an EVM wallet." : "Switched to Solana — connect a Solana wallet.");
    }
  });
  // If several injected wallets announced themselves, remember the first until
  // the player picks one. A single provider needs no extra prompt.
  const providers = listEvmProviders();
  if (providers[0]) setEvmProvider(providers[0].provider);
  sync();
}

async function init() {
  const fillEl    = document.getElementById("loadingBarFill");
  const statusEl  = document.getElementById("loadingStatus");
  const loadingEl = document.getElementById("appLoading");

  // Ease the bar toward a ceiling of 85% while async work runs.
  let progress = 0;
  const tick = setInterval(() => {
    progress += (85 - progress) * 0.06;
    if (fillEl) fillEl.style.width = progress.toFixed(1) + "%";
  }, 50);

  if (statusEl) statusEl.textContent = "Connecting…";
  // Gate the whole app on the maintenance switch before anything else boots.
  if (await isUnderMaintenance()) {
    clearInterval(tick);
    showMaintenance();
    startOnlinePresence();
    return;
  }
  bindChainPicker();
  loadMatchConfig(); // fire-and-forget; ready well before any match starts
  loadPvpConfig();   // fire-and-forget; entry fee + winner share for the UI/deposit
  resolveTokenDecimals().catch(() => {}); // fire-and-forget; corrects token decimals from the mint (self-heals a wrong seed/env)
  startOnlinePresence(); // fire-and-forget; independent of auth/login state
  supabase.auth.onAuthStateChange((_event, session) => {
    handleSession(session).catch((error) => {
      console.error(error);
      setStatus(error.message || "Auth update failed.");
    });
  });
  const { data } = await supabase.auth.getSession();
  if (statusEl) statusEl.textContent = "Loading profile…";
  await handleSession(data.session);

  // Snap to 100 % then fade out.
  clearInterval(tick);
  if (fillEl) { fillEl.style.transition = "width 0.25s ease"; fillEl.style.width = "100%"; }
  if (statusEl) statusEl.textContent = "Ready";
  const dismissSplash = () => {
    if (!loadingEl) return;
    const loadingVideo = document.getElementById("loadingBgVideo");
    if (loadingVideo) loadingVideo.pause();
    loadingEl.classList.add("fade-out");
    setTimeout(() => loadingEl.remove(), 500);
  };
  setTimeout(() => {
    if (shouldPlayHomeIntro()) {
      playHomeIntro({ onCovered: dismissSplash }).catch(() => {
        teardownHomeIntro();
        dismissSplash();
      });
    } else {
      teardownHomeIntro();
      dismissSplash();
    }
  }, 350);
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
// Every major Solana wallet (Phantom, Solflare, Backpack) injects a
// Wallet-Standard provider. Phantom/Backpack expose it at window.solana;
// Solflare at window.solflare. Return the first one present.
function getSolanaWallet() {
  return window.solana || window.phantom?.solana || window.solflare || null;
}

// True on phones/tablets, where wallet browser-extensions don't exist and
// Phantom (and friends) ship as native apps instead. iPadOS 13+ reports a
// desktop Safari UA, so also treat a touch-capable "Macintosh" as mobile.
// Kept deliberately narrow (UA + iPadOS) so a desktop with a touchscreen — which
// CAN run the Phantom extension — still gets the install prompt, not a deep link.
function isMobileDevice() {
  try {
    const ua = navigator.userAgent || "";
    if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua)) return true;
    if (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1) return true; // iPadOS
    return false;
  } catch (_) {
    return false;
  }
}

// Hand a mobile browser off to Phantom's in-app browser via a universal link.
// On a phone the site has no injected wallet to talk to, but inside Phantom's
// own browser window.solana IS present — so opening the site there lets the
// normal SIWS flow (signIn) run and connect. If Phantom isn't installed the
// universal link resolves to Phantom's install page. Solflare/Backpack users who
// open the site in their wallet's browser are already served by getSolanaWallet.
function openPhantomInAppBrowser() {
  const target = window.location.href;
  const ref = window.location.origin;
  // Both params must be URL-encoded (Phantom deeplink spec). Assigning
  // location.href (rather than window.open) keeps this a user-gesture navigation
  // so iOS/Android hand off to the Phantom app instead of opening a new tab.
  const link = `https://phantom.app/ul/browse/${encodeURIComponent(target)}?ref=${encodeURIComponent(ref)}`;
  setStatus("Opening Phantom…");
  window.location.href = link;
}

// The wallet's currently connected address (base58), or null when the site
// isn't connected yet. Reads the already-exposed publicKey — never pops a
// prompt (the connect prompt happens in signIn()).
async function getWalletAddress(wallet = getSolanaWallet()) {
  if (isXLayer()) {
    try {
      const provider = getEvmProvider();
      if (!provider) return null;
      const accounts = await provider.request({ method: "eth_accounts" });
      return accounts?.[0] ? String(accounts[0]).toLowerCase() : null;
    } catch (_) {
      return null;
    }
  }
  if (!wallet) return null;
  try {
    return wallet.publicKey ? wallet.publicKey.toBase58() : null;
  } catch (_) {
    return null;
  }
}

// Wallet address for READ-ONLY balance display. Prefer the live connected
// wallet, but fall back to the address the current session signed in with —
// stored on the profile, the same value the server verifies against. After a
// page reload the Supabase session is restored before (or without) the injected
// wallet reconnecting, so wallet.publicKey is often null even though we already
// know the address; without this fallback the balance silently never loads and
// the UI just sits blank. Money-moving paths keep using getWalletAddress(),
// which requires the live wallet that must actually sign.
async function getDisplayWalletAddress() {
  return (await getWalletAddress()) || normWallet(state.profile?.wallet_address) || null;
}

async function signIn() {
  if (isXLayer()) {
    if (!xlayerConfigured()) {
      setStatus("X Layer payments are not configured yet.");
      return;
    }
    try {
      setStatus("Approve the signature in your wallet…");
      const { provider } = await connectEvmWallet();
      const { error } = await supabase.auth.signInWithWeb3({ chain: "ethereum", statement: SIGN_IN_STATEMENT, wallet: provider });
      if (error) throw error;
    } catch (error) {
      console.error("[signIn xlayer]", error);
      setStatus(error.message || "Wallet sign-in failed.");
    }
    return;
  }
  const wallet = getSolanaWallet();
  if (!wallet) {
    // Mobile browser: no extension can be injected, so bounce into Phantom's
    // in-app browser where the wallet IS available and this flow can complete.
    if (isMobileDevice()) { openPhantomInAppBrowser(); return; }
    setStatus("No Solana wallet found. Install Phantom, Solflare, or Backpack.");
    return;
  }
  try {
    setStatus("Approve the signature in your wallet…");
    // Connect first so the wallet exposes its publicKey and can sign the
    // Sign-In-With-Solana (SIWS) message. Solana has no network-switch step —
    // the cluster follows our RPC endpoint (see network.js).
    if (!wallet.publicKey && typeof wallet.connect === "function") {
      await wallet.connect();
    }
    const { error } = await supabase.auth.signInWithWeb3({ chain: "solana", statement: SIGN_IN_STATEMENT, wallet });
    if (error) throw error;
  } catch (error) {
    console.error("[signIn]", error);
    setStatus(error.message || "Wallet sign-in failed.");
  }
}

async function signOut() {
  await leaveMatch({ silent: true });
  const { error } = await supabase.auth.signOut();
  if (error) setStatus(error.message);
}

async function handleSession(session) {
  const prevUserId = state.user?.id;
  state.user = session?.user ?? null;

  // Supabase re-fires auth events for the SAME user (token refresh, tab
  // refocus re-emitting SIGNED_IN — e.g. returning from the wallet popup).
  // Rebuilding the lobby then would stomp a live queue or match: showLobby()
  // → showHomeScene() flips the arena back to the AI showcase — stray
  // "Raider", invisible rivals, frozen player. Keep the refreshed session and
  // touch nothing else.
  if (state.user && state.user.id === prevUserId &&
      (state.channel || (state.match && !state.match.finished))) return;

  if (!state.user) {
    state.profile = null;
    await teardownMatch();
    game.clearAll();
    showLobby();
    setStatus(isXLayer() ? "Connect an X Layer wallet to begin." : "Connect a Solana wallet to begin.");
    return;
  }

  try {
    await syncProfile();
    // The wallet profile is the source of truth once signed in: skins the
    // player has, and their saved default character.
    if (Array.isArray(state.profile?.skins) && state.profile.skins.length) {
      availableSkins = state.profile.skins.map(Number);
    }
    const serverSkin = state.profile?.skin_id;
    if (serverSkin != null) applySkin(serverSkin);
    else renderSkinCards();
  } catch (error) {
    console.error("[handleSession]", error);
    setStatus(error.message || "Could not load profile.");
    return;
  }
  showLobby();
  // First sign-in: no name/avatar chosen yet → prompt the player to pick.
  maybePromptOnboarding();
  // Restore a deposit that was confirmed on-chain but never spent on a seat
  // (e.g. the tab crashed between payment and queue entry).
  loadPendingDeposit();
  setStatus(recordSuffix(
    state.pendingDepositTx
      ? "You have a confirmed, unused entry deposit — click Play PvP to enter the queue without paying again."
      : "Wallet connected — choose Demo Match or Play PvP."
  ));
  refreshGulagBalance().catch(console.error);
}

async function syncProfile() {
  const { data, error } = await supabase.rpc("sync_my_profile", { p_display_name: null });
  if (error) throw error;
  state.profile = data;
}

// ---------------------------------------------------------------------------
// First-sign-in onboarding — pick a name + avatar (skin). Shown once, the first
// time a freshly-created profile has not been personalised yet
// (profiles.onboarded = false). Existing players were backfilled to true and
// are never prompted. The modal is intentionally blocking (no outside-click /
// close) so a new player always ends up with a name + avatar of their choosing.
// ---------------------------------------------------------------------------
let onboardPreview = null;
let onboardSkin = "1";
let onboarding = false;

function maybePromptOnboarding() {
  if (!state.user || !state.profile) return;
  if (state.profile.onboarded) return;
  if (onboarding) return;
  openOnboarding();
}

function openOnboarding() {
  const overlay = document.getElementById("onboardOverlay");
  if (!overlay) return;
  onboarding = true;
  const nameInput = document.getElementById("onboardName");
  const hint = document.getElementById("onboardHint");
  if (hint) { hint.textContent = ""; hint.classList.remove("error"); }
  // Seed the input with the auto-generated handle so a player can keep it as-is.
  if (nameInput) nameInput.value = state.profile?.display_name || "";
  onboardSkin = normalizeSkin(state.profile?.skin_id);
  updateOnboardPreview();
  renderOnboardSkins();
  overlay.classList.add("show");
  setTimeout(() => { nameInput?.focus(); nameInput?.select(); }, 60);
}

function closeOnboarding() {
  onboarding = false;
  document.getElementById("onboardOverlay")?.classList.remove("show");
}

function updateOnboardPreview() {
  const host = document.getElementById("onboardPreview");
  if (!host) return;
  if (!onboardPreview) onboardPreview = game.mountAppearancePreview(host);
  onboardPreview?.setAppearance(onboardSkin, APPEARANCE_PRESETS[onboardSkin]);
}

function renderOnboardSkins() {
  document.querySelectorAll("#onboardSkins .onboard-skin").forEach((c) => {
    c.classList.toggle("active", c.dataset.skin === onboardSkin);
  });
}

async function completeOnboarding() {
  const nameInput = document.getElementById("onboardName");
  const hint = document.getElementById("onboardHint");
  const btn = document.getElementById("onboardContinueBtn");
  const name = (nameInput?.value || "").trim();
  if (name.length < 3 || name.length > 24) {
    if (hint) { hint.textContent = "Name must be 3–24 characters."; hint.classList.add("error"); }
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const { data, error } = await supabase.rpc("complete_onboarding", {
      p_display_name: name,
      p_skin_id: Number(onboardSkin),
    });
    if (error) throw error;
    state.profile = data;
    if (Array.isArray(data?.skins) && data.skins.length) availableSkins = data.skins.map(Number);
    applySkin(String(data?.skin_id ?? onboardSkin));
    if (els.profileNameInput) els.profileNameInput.value = data?.display_name || name;
    closeOnboarding();
    setStatus(recordSuffix(`Welcome, ${data?.display_name || name}!`));
  } catch (error) {
    console.error("[completeOnboarding]", error);
    // Uniqueness is enforced server-side (complete_onboarding raises
    // 'username_taken', or the unique index raises a duplicate-key error).
    const taken = /username_taken|duplicate key/i.test(error?.message || "");
    if (hint) {
      hint.textContent = taken
        ? "That name is taken — try another."
        : error.message || "Could not save. Try again.";
      hint.classList.add("error");
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Demo match — vs the computer (no networking, no DB)
// ---------------------------------------------------------------------------
function startDemo() {
  state.match = { mode: "demo", status: "active", finished: false };
  state.remoteIds.clear();
  state.started = true;
  game.setView("game");
  game.setLocalUser({ userId: state.user?.id ?? null, displayName: state.profile?.display_name || "You", level: localLevel() });
  game.setMatchNumber(null); // demo matches have no match number
  game.useAiFoe();
  game.setAiCount(4);       // demo battle royale: raiders also fight each other
  game.generateMap("demo-" + Date.now());
  game.resetForMatch();
  game.showMapToggle(true);
  game.showRaiderCount(true);
  game.setMatchPhase("countdown");
  game.setControllable(false);
  runMatchStart(() => {
    game.setMatchPhase("active");
    game.setControllable(true);
    setStatus(isMobileDevice()
      ? "Demo match vs the computer. Tap the battlefield to move."
      : "Demo match vs the computer. Click the battlefield to move.");
    showGlhf();
  });
}

// ---------------------------------------------------------------------------
// PvP — matchmaking vs other players, result written to the DB
// ---------------------------------------------------------------------------
let pvpLobbyTimer = null;

function showPvpLobby(status) {
  els.pvpLobbyStatus.textContent = status || "Searching for an opponent…";
  els.pvpLobbyMeta.textContent = "";
  // Hidden during pre-payment states; shown once the entry fee is paid (waiting).
  els.pvpLobbyWarning?.classList.add("hidden");
  els.pvpLobby.classList.remove("hidden");
  clearInterval(pvpLobbyTimer);
  pvpLobbyTimer = null;
}

function hidePvpLobby() {
  clearInterval(pvpLobbyTimer);
  pvpLobbyTimer = null;
  els.pvpLobby.classList.add("hidden");
  els.pvpLobbyWarning?.classList.add("hidden");
  const potEl = document.getElementById("pvpPrizePool");
  if (potEl) potEl.classList.add("hidden");
}

// Format a millisecond duration as m:ss for the match-time readout.
function fmtDuration(ms) {
  const total = Math.max(0, Math.round((ms || 0) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// The results overlay (spinner + settlement countdown). Kept visible for the
// whole settlement wait — which on a walkover (a rival who never opened the
// match) is several seconds — so the screen never freezes with no feedback.
// The countdown mirrors the server's 15s disconnect-grace window: once it
// lapses the match can settle, so the timer gives the wait a concrete horizon.
const SETTLE_COOLDOWN_S = 15;
let _settleTimer = null;
function startSettleCountdown() {
  if (_settleTimer) return; // already ticking for this match — don't restart
  const countEl = document.getElementById("resultsLoadingCount");
  const barEl   = document.getElementById("resultsLoadingBar");
  const stEl    = document.getElementById("resultsLoadingStatus");
  const subEl   = document.getElementById("resultsLoadingSub");
  const start = Date.now();
  const tick = () => {
    const elapsed = (Date.now() - start) / 1000;
    const remain = Math.max(0, SETTLE_COOLDOWN_S - elapsed);
    if (countEl) countEl.textContent = Math.ceil(remain) + "s";
    if (barEl) barEl.style.width = Math.min(100, (elapsed / SETTLE_COOLDOWN_S) * 100).toFixed(1) + "%";
    if (remain <= 0) {
      // Grace elapsed and the verdict still hasn't landed — the rival never
      // reconnected, so the server is replaying the match to settle it. That
      // takes a while, so drop the ticking clock and ask the player to hold on.
      if (stEl) stEl.textContent = "Opponent disconnected";
      if (countEl) { countEl.textContent = ""; countEl.classList.add("hidden"); }
      if (subEl) {
        subEl.textContent = "Replaying the match to settle it — this can take a moment. Hang tight…";
        subEl.classList.remove("hidden");
      }
      clearInterval(_settleTimer); _settleTimer = null;
    }
  };
  tick();
  _settleTimer = setInterval(tick, 200);
}
function showResultsLoading(statusText = "Settling match…") {
  const el = document.getElementById("resultsLoading");
  if (!el) return;
  const st = document.getElementById("resultsLoadingStatus");
  if (st) st.textContent = statusText;
  const countEl = document.getElementById("resultsLoadingCount");
  if (countEl) { countEl.classList.remove("rl-count-done"); countEl.classList.remove("hidden"); }
  const subEl = document.getElementById("resultsLoadingSub");
  if (subEl) { subEl.textContent = ""; subEl.classList.add("hidden"); }
  el.classList.remove("hidden");
  startSettleCountdown();
}
function hideResultsLoading() {
  if (_settleTimer) { clearInterval(_settleTimer); _settleTimer = null; }
  document.getElementById("resultsLoading")?.classList.add("hidden");
}
// Show the overlay for a minimum suspense beat, then resolve — but leave it up
// so the settlement wait that follows keeps the progress bar on screen.
function showResultsSuspense(ms = 2000, statusText = "Settling match…") {
  showResultsLoading(statusText);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function showGameOver(result, reason, standings = [], prizeAmount = null, kills = null, timeMs = null) {
  hideResultsLoading(); // never leave the settlement overlay covering a results card
  const win = result === "win";
  const disputed = result === "disputed";
  els.gameOverTitle.textContent = win ? "VICTORY" : disputed ? "NO CONTEST" : "DEFEAT";
  els.gameOverTitle.classList.toggle("is-win", win);
  els.gameOverTitle.classList.toggle("is-loss", !win);
  // Tag the whole overlay so the card layout/theme can adapt. Only a real win
  // is gold; defeat and no-contest stay monochrome.
  els.gameOver.classList.toggle("is-win", win);
  els.gameOver.classList.toggle("is-loss", !win);
  els.gameOverReason.textContent = reason || (win ? "Your rival fell in the trench." : "You fell in the trench.");
  // Match number intentionally not shown on the result screen; keep only the
  // lobby-size context for a real (pvp) match, hidden for demo.
  const matchNoEl = document.getElementById("gameOverMatchNo");
  if (matchNoEl) {
    const n = state.match?.matchNo;
    matchNoEl.textContent = n ? `${state.match?.maxPlayers || 2}-PLAYER` : "";
    matchNoEl.classList.toggle("hidden", !n);
  }
  els.gameOverName.textContent = state.profile?.display_name || "Trench Rookie";
  els.gameOverWins.textContent = state.profile?.wins ?? 0;
  els.gameOverLosses.textContent = state.profile?.losses ?? 0;
  // Match summary: kills this match (from our offense ledger) and time taken.
  const killsEl = document.getElementById("gameOverKills");
  const timeEl  = document.getElementById("gameOverTime");
  if (killsEl) killsEl.textContent = kills ?? ledger.kills.size;
  if (timeEl)  timeEl.textContent  = fmtDuration(timeMs ?? (ledger.startMs ? Date.now() - ledger.startMs : 0));
  const dmgEl = document.getElementById("gameOverDamage");
  if (dmgEl && state.match?.mode !== "demo") {
    let dealt = 0;
    ledger.damage.forEach((entry) => { dealt += entry.total || 0; });
    dmgEl.textContent = String(Math.round(dealt));
  }
  document.getElementById("gameOverDamageWrap")?.classList.remove("hidden");
  renderStandings(standings);
  // Prize display. Demo matches never pay out, so a demo win must not open
  // the prize box or show a payout failure.
  const prizeEl  = document.getElementById("gameOverPrize");
  const prizeAmt = document.getElementById("gameOverPrizeAmount");
  const demoResult = state.match?.mode === "demo";
  if (prizeEl && prizeAmt) {
    if (win && !demoResult) {
      prizeAmt.textContent = prizeAmount === "pending" ? "Processing payout…" : prizeAmount !== null
        ? prizeAmount.toLocaleString(undefined, { maximumFractionDigits: 0 }) + " $GULAG"
        : "Payout failed — contact support";
      setGameOverTxLink(null); // revealed once the payout confirms
      prizeEl.classList.remove("hidden");
    } else {
      prizeEl.classList.add("hidden");
      prizeAmt.classList.remove("go-prize-amount--error");
      prizeAmt.textContent = "";
    }
  }
  setGameOverActions(win && prizeAmount === "pending");
  els.gameOver.classList.remove("hidden");
}

function setGameOverActions(payoutPending = false) {
  els.gameOverMenuBtn?.classList.add("hidden");
  els.gameOverPlayAgainBtn?.classList.toggle("hidden", payoutPending);
  els.gameOverPvpBtn?.classList.toggle("hidden", payoutPending);
  if (els.gameOverHomeBtn) {
    els.gameOverHomeBtn.textContent = "Back to Home";
    els.gameOverHomeBtn.classList.remove("hidden");
  }
}

// Re-render the wins/losses on an already-visible game-over card. The winner's
// card is shown before syncProfile() picks up the freshly-applied stats, so we
// call this afterward to update the numbers in place.
function refreshGameOverStats() {
  els.gameOverWins.textContent = state.profile?.wins ?? 0;
  els.gameOverLosses.textContent = state.profile?.losses ?? 0;
}

// Explorer links come from network.js (txExplorerUrl) so they always point at
// the Solscan explorer for the selected Solana cluster.

// Show/hide the "View transaction" link in the victory prize box.
function setGameOverTxLink(sig) {
  const link = document.getElementById("gameOverTxLink");
  if (!link) return;
  if (sig) {
    link.href = txExplorerUrl(sig);
    link.classList.remove("hidden");
  } else {
    link.removeAttribute("href");
    link.classList.add("hidden");
  }
}

function updateGameOverPrize(prizeAmount, payoutTx = null, failReason = null) {
  const prizeEl   = document.getElementById("gameOverPrize");
  const prizeAmt  = document.getElementById("gameOverPrizeAmount");
  const retryBtn  = document.getElementById("gameOverRetryBtn");
  if (!prizeEl || !prizeAmt) return;
  if (state.match?.mode === "demo") {
    prizeEl.classList.add("hidden");
    retryBtn?.classList.add("hidden");
    return;
  }
  if (prizeAmount !== null) {
    prizeAmt.textContent = prizeAmount.toLocaleString(undefined, { maximumFractionDigits: 0 }) + " $GULAG";
    // Big gold-number styling for a real prize; drop any error styling from a
    // previous failed attempt.
    prizeAmt.classList.remove("go-prize-amount--error");
    retryBtn?.classList.add("hidden");
    setGameOverTxLink(payoutTx);
  } else {
    // Name the actual reason (from the treasurer) so a stuck payout is
    // self-diagnosing instead of a blank "failed".
    prizeAmt.textContent = failReason
      ? `Payout failed: ${failReason} — tap Retry or contact support`
      : "Payout failed — tap Retry or contact support";
    // A failure is a full sentence, not a short number — render it small,
    // wrapping and non-gradient instead of at the 2rem prize size (#font-fix).
    prizeAmt.classList.add("go-prize-amount--error");
    retryBtn?.classList.remove("hidden");
    setGameOverTxLink(null);
  }
  setGameOverActions(false);
}

// f10treasurer returns business failures as a non-2xx status, so supabase-js
// surfaces them as `error` (a FunctionsHttpError) with `data` == null and the
// real reason only inside the Response body. Without reading that body every
// failure looks like a generic "non-2xx status code", which is why a stuck
// payout is impossible to diagnose from the logs. This pulls out the actual
// message so both the console and the on-screen text name the true cause.
async function describePayoutFailure(payoutErr, payoutData) {
  if (payoutData && payoutData.ok === false && payoutData.error) return String(payoutData.error);
  try {
    const body = await payoutErr?.context?.json?.();
    if (body?.error) return String(body.error);
  } catch (_) { /* body not JSON / already consumed */ }
  return payoutErr?.message ? String(payoutErr.message) : "unknown error";
}

// Fix 10: allow winner to retry a failed payout without reloading the page.
async function retryPayout() {
  if (!state.match?.id) return;
  const retryBtn = document.getElementById("gameOverRetryBtn");
  const prizeAmt = document.getElementById("gameOverPrizeAmount");
  if (retryBtn) retryBtn.classList.add("hidden");
  if (prizeAmt) prizeAmt.textContent = "Processing payout…";
  els.gameOverMenuBtn.classList.add("hidden");
  let prizeAmount = null;
  let payoutTx = null;
  let failReason = null;
  try {
    const { data: payoutData, error: payoutErr } = await supabase.functions.invoke("f10treasurer", {
      body: { match_id: state.match.id },
    });
    if (!payoutErr && payoutData?.winner_amount && payoutData?.decimals != null) {
      prizeAmount = tokensFromRaw(payoutData.winner_amount, payoutData.decimals);
      payoutTx = payoutData.payout_tx ?? null;
    } else {
      failReason = await describePayoutFailure(payoutErr, payoutData);
      console.error(`Retry payout failed (match ${state.match.id}):`, failReason);
    }
  } catch (err) {
    failReason = String(err?.message || err);
    console.error("Retry payout error:", err);
  }
  updateGameOverPrize(prizeAmount, payoutTx, failReason);
}

// Polls until the match row is marked 'finished', guarding against read-after-write lag.
// Uses exponential backoff (800ms → 1.6s → 3.2s → …) capped at 5s per interval.
// Wait for the server to settle the match. Returns the settled row
// ({ status, winner_user_id }) once status is 'finished' or 'disputed', or null
// on timeout. Phase 2: the winner is decided server-side from the combat ledger,
// so the client must read the verdict here rather than trust its own detection.
async function awaitSettlement(matchId, timeoutMs = 24000) {
  const deadline = Date.now() + timeoutMs;
  let delay = 800;
  while (Date.now() < deadline) {
    const { data } = await supabase
      .from("matches")
      .select("status, winner_user_id, shadow_meta")
      .eq("id", matchId)
      .single();
    if (data?.status === "finished" || data?.status === "disputed") return data;
    // Not settled yet — nudge finalize in case an opponent disconnected (settles
    // once their heartbeat is stale past the grace window; idempotent otherwise).
    try { await supabase.rpc("try_finalize", { p_match_id: matchId }); } catch (_) {}
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 4000);
  }
  return null;
}

// The actual participants of a match (bounded by max_players ≤ 5). This is the
// authoritative roster used to build the game-over standings — NOT the local
// game state, which can accumulate ghost/duplicate opponents.
async function fetchMatchPlayers(matchId) {
  try {
    const { data } = await supabase
      .from("match_players").select("user_id, display_name, seat").eq("match_id", matchId);
    return data || [];
  } catch (_) { return []; }
}

// Build standings STRICTLY from the match's real players, attaching each one's
// server-derived HP (matches.shadow_meta.hp) when available so the winner and
// loser screens agree. Bounding to match_players prevents phantom rows.
function buildBoundedStandings(players, settled) {
  const hpByUser = {};
  const arr = settled?.shadow_meta?.hp;
  if (Array.isArray(arr)) {
    arr.forEach((e) => { hpByUser[e.user_id] = { hp: Math.max(0, e.hp), flagged: !!e.flagged, dc: !!e.dc }; });
  }
  const rows = players.map((p) => ({
    name: p.display_name,
    seat: p.seat ?? 0,
    hp: hpByUser[p.user_id]?.hp ?? null,
    flagged: hpByUser[p.user_id]?.flagged ?? false,
    dc: hpByUser[p.user_id]?.dc ?? false,
    me: p.user_id === state.user?.id,
  }));
  rows.sort((a, b) => ((b.hp ?? -1) - (a.hp ?? -1)) || (a.seat - b.seat));
  return rows.map((r, i) => ({ rank: i + 1, name: r.name, hp: r.hp ?? 0, me: r.me, flagged: r.flagged, dc: r.dc }));
}

function renderStandings(standings) {
  const el = document.getElementById("gameOverStandings");
  if (!el) return;
  if (!standings.length) { el.innerHTML = ""; return; }
  el.innerHTML = standings.map((s) =>
    `<div class="standing-row${s.me ? " standing-me" : ""}${s.flagged ? " standing-flagged" : ""}${s.dc ? " standing-dc" : ""}">` +
    `<span class="standing-rank">#${s.rank}</span>` +
    `<span class="standing-name">${escapeHtml(s.name)}${s.flagged ? " ⚠" : ""}${s.dc ? '<span class="standing-dc-tag">DISCONNECTED</span>' : ""}</span>` +
    `</div>`
  ).join("");
}

function hideGameOver() {
  els.gameOver.classList.add("hidden");
}

async function startPvp() {
  if (!state.user) { signIn(); return; }
  // Paid-config gate (#3): the entry fee and winner share MUST be the exact
  // pvp_config values the server will verify the deposit against — never a
  // baked-in guess. If they haven't loaded (slow/failed boot read), try once
  // more here, and refuse to open the paid flow if still unavailable rather
  // than let the player deposit a wrong amount and get stuck.
  if (!(await ensurePvpConfigReady())) {
    setStatus("Paid matches are temporarily unavailable — please try again in a moment.");
    return;
  }
  // Balance gate BEFORE the lobby-size picker: entering PvP costs 10,000
  // $GULAG, so a wallet that can't cover it gets the buy prompt right away
  // instead of a payment flow that would only fail later. A held (already
  // confirmed) deposit skips the check, and an unreadable balance falls
  // through to the authoritative re-check inside depositEntryFee — this gate
  // must never block a legitimate join on an RPC hiccup.
  if (!state.pendingDepositTx && !(isXLayer() ? !xlayerConfigured() : GULAG_TOKEN.startsWith("<"))) {
    const addr = await getWalletAddress();
    if (addr) {
      try {
        setStatus("Checking $GULAG balance…");
        const raw = await getGulagBalance(addr);
        const feeRaw = isXLayer()
          ? BigInt(ENTRY_FEE) * BigInt(10) ** BigInt(XLAYER_DECIMALS)
          : ENTRY_FEE_RAW;
        if (raw < feeRaw) {
          const have = tokensFromRaw(raw, activeDecimals());
          setStatus(`Insufficient $GULAG — need ${ENTRY_FEE.toLocaleString()}, have ${have.toFixed(0)}.`);
          showBuyGulag(have);
          return;
        }
      } catch (err) {
        console.error("[startPvp balance check]", err);
      }
    }
  }
  els.pvpSizeOverlay.classList.add("show");
  fetchLobbyCounts().catch(() => {});
}

// Where to buy $GULAG — override with VITE_BUY_GULAG_URL (e.g. a Jupiter /
// Raydium swap link); defaults to the token's Solscan page once the mint is
// configured, the explorer home before launch.
const BUY_GULAG_URL =
  import.meta.env?.VITE_BUY_GULAG_URL?.trim() ||
  import.meta.env?.VITE_BUY_FIGHT10_URL?.trim() ||
  (GULAG_TOKEN.startsWith("<")
    ? NETWORK.explorerBase
    : `${NETWORK.explorerBase}/token/${GULAG_TOKEN}`);

// "Not enough $GULAG" popup with a buy link. haveTokens (optional) is the
// wallet's current balance in whole tokens, shown for context.
function showBuyGulag(haveTokens = null) {
  const balEl = document.getElementById("buyGulagBalance");
  if (balEl) {
    balEl.textContent = haveTokens != null
      ? `Your balance: ${haveTokens.toLocaleString(undefined, { maximumFractionDigits: 0 })} $GULAG`
      : "";
  }
  const link = document.getElementById("buyGulagLink");
  if (link) link.href = isXLayer() ? xlayerBuyUrl() : BUY_GULAG_URL;
  document.getElementById("buyGulagOverlay")?.classList.add("show");
}

// ---------------------------------------------------------------------------
// Leaderboard — three boards: points, wins / win%, and $GULAG held. The two
// stat tabs come from the get_leaderboard RPC (the profiles table itself is
// RLS'd to own-row reads); the holdings tab ranks the wallets returned by
// get_holdings_wallets by their on-chain $GULAG balance.
// ---------------------------------------------------------------------------
const LB_TITLES = {
  points:   "TOP FIGHTERS · POINTS",
  wins:     "TOP FIGHTERS · WINS",
  holdings: "TOP HOLDERS · $GULAG",
};
let lbTab = "points";
let lbRows = [];        // last loaded rows for the active tab
let lbFilterQuery = ""; // free-text filter (name or wallet)
let lbMineOnly = false; // "YOUR WALLET" quick filter

async function openLeaderboard(tab = "points") {
  document.getElementById("leaderboardOverlay")?.classList.add("show");
  await selectLeaderboardTab(tab);
}

async function selectLeaderboardTab(tab) {
  lbTab = tab;
  lbRows = [];
  document.querySelectorAll("[data-lbtab]").forEach((b) => b.classList.toggle("active", b.dataset.lbtab === tab));
  const title = document.getElementById("leaderboardTitle");
  if (title) title.textContent = LB_TITLES[tab] ?? LB_TITLES.points;
  const list = document.getElementById("leaderboardList");
  if (!list) return;
  list.innerHTML = '<div class="lb-empty">Loading…</div>';
  try {
    const board = tab === "holdings" ? await loadHoldingsBoard() : await loadStatsBoard(tab);
    if (lbTab !== tab) return; // user switched tabs while this one loaded
    if (board.empty) { list.innerHTML = board.empty; return; }
    lbRows = board.rows;
    renderLeaderboardList();
  } catch (err) {
    console.error("[leaderboard]", err);
    if (lbTab === tab) list.innerHTML = '<div class="lb-empty">Could not load the leaderboard — try again.</div>';
  }
}

// Applies the wallet/name filter and the "YOUR WALLET" toggle to the loaded
// rows. Purely client-side: switching filters never refetches.
function renderLeaderboardList() {
  const list = document.getElementById("leaderboardList");
  if (!list) return;
  let rows = lbRows;
  if (lbMineOnly) rows = rows.filter((x) => x.r.is_me);
  const q = lbFilterQuery.trim().toLowerCase();
  if (q) rows = rows.filter((x) => x.search.includes(q));
  if (!rows.length && lbRows.length) {
    list.innerHTML = lbMineOnly && !lbRows.some((x) => x.r.is_me)
      ? '<div class="lb-empty">Your wallet isn\'t on this board yet.</div>'
      : '<div class="lb-empty">No fighters match that filter.</div>';
    return;
  }
  list.innerHTML = rows.map((x) => lbRowHtml(x.rank, x.r, x.mid, x.value)).join("");
}

function lbRowHtml(rank, r, mid, value) {
  return `<div class="lb-row${r.is_me ? " lb-me" : ""}">` +
    `<span class="lb-rank">#${rank}</span>` +
    `<span class="lb-name">${escapeHtml(r.display_name)}${r.is_me ? '<span class="lb-you-tag">YOU</span>' : ""}</span>` +
    `<span class="lb-level">${mid}</span>` +
    `<span class="lb-points">${value}</span>` +
    `</div>`;
}

// Points and wins tabs — ranked server-side by the get_leaderboard RPC.
async function loadStatsBoard(tab) {
  const { data, error } = await supabase.rpc("get_leaderboard", { p_limit: 20, p_sort: tab });
  if (error || !Array.isArray(data)) throw error ?? new Error("bad get_leaderboard response");
  if (!data.length) return { empty: '<div class="lb-empty">No fighters ranked yet — win matches to get on the board.</div>' };
  return { rows: data.map((r) => {
    const games = (r.wins ?? 0) + (r.losses ?? 0);
    const value = tab === "wins"
      ? `${r.wins} W · ${games ? Math.round((r.wins / games) * 100) : 0}%`
      : `${Number(r.points).toLocaleString()} PTS`;
    return { rank: r.rank, r, mid: `LVL ${r.level}`, value, search: (r.display_name ?? "").toLowerCase() };
  }) };
}

// Holdings tab — balances live on-chain, so rank client-side: one SPL token
// balance read per wallet, all in parallel against the RPC connection.
async function loadHoldingsBoard() {
  if (isXLayer()) {
    if (!xlayerConfigured()) return { empty: '<div class="lb-empty">X Layer holder rankings go live when the token is configured.</div>' };
  } else if (GULAG_TOKEN.startsWith("<")) {
    return { empty: '<div class="lb-empty">Holder rankings go live at token launch.</div>' };
  }
  const { data, error } = await supabase.rpc("get_holdings_wallets", { p_limit: 100 });
  if (error || !Array.isArray(data)) throw error ?? new Error("bad get_holdings_wallets response");
  if (isXLayer()) {
    const holders = data
      .map((r) => ({ ...r, addr: normWallet(r.wallet_address) }))
      .filter((r) => /^0x[0-9a-f]{40}$/.test(r.addr));
    if (!holders.length) return { empty: '<div class="lb-empty">No X Layer holders ranked yet.</div>' };
    const entries = await Promise.all(holders.map(async (r) => {
      try { return { r, balance: await readXlayerBalance(r.addr) }; }
      catch { return { r, balance: 0n }; }
    }));
    const ranked = entries.filter((e) => e.balance > 0n)
      .sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0))
      .slice(0, 20);
    if (!ranked.length) return { empty: '<div class="lb-empty">No holders ranked yet — grab some $GULAG to top this board.</div>' };
    return { rows: ranked.map((e, i) => {
      const amt = formatTokens(e.balance, XLAYER_DECIMALS);
      const w = e.r.addr;
      return {
        rank: i + 1, r: e.r, mid: `${w.slice(0, 6)}…${w.slice(-4)}`,
        value: `${amt} GULAG`,
        search: `${(e.r.display_name ?? "").toLowerCase()} ${w}`,
      };
    }) };
  }
  const solana = await loadSolana();
  // wallet_address may carry a "solana:" prefix — same normalization as the
  // deposit flow: keep only the base58 address tail (no lowercasing). Skip any
  // value that isn't a valid Solana public key.
  const holders = data
    .map((r) => ({ ...r, addr: normWallet(r.wallet_address) }))
    .filter((r) => {
      try { new solana.PublicKey(r.addr); return true; } catch { return false; }
    });
  if (!holders.length) return { empty: '<div class="lb-empty">No holders ranked yet — connect a wallet and grab some $GULAG.</div>' };
  // Batch every holder's balance into a SINGLE getMultipleParsedAccounts call by
  // deriving each wallet's ATA, instead of one getParsedTokenAccountsByOwner per
  // holder (up to 100 RPC calls that rate-limited and partially failed). Derive
  // ATAs with the mint's real token program so Token-2022 mints resolve too.
  // A failed read ranks that wallet as zero rather than sinking the board.
  let entries;
  try {
    const connection = await getConnection();
    const programId  = await getTokenProgramId();
    const mintPk     = new solana.PublicKey(GULAG_TOKEN);
    const atas = await Promise.all(
      holders.map((r) => solana.getAssociatedTokenAddress(mintPk, new solana.PublicKey(r.addr), false, programId)),
    );
    const { value } = await connection.getMultipleParsedAccounts(atas);
    entries = holders.map((r, i) => {
      const amt = value?.[i]?.data?.parsed?.info?.tokenAmount?.amount;
      return { r, balance: amt ? BigInt(amt) : 0n };
    });
  } catch (err) {
    console.error("[loadHoldingsBoard] batch balance read failed", err);
    entries = holders.map((r) => ({ r, balance: 0n }));
  }
  const ranked = entries.filter((e) => e.balance > 0n)
    .sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0))
    .slice(0, 20);
  if (!ranked.length) return { empty: '<div class="lb-empty">No holders ranked yet — grab some $GULAG to top this board.</div>' };
  return { rows: ranked.map((e, i) => {
    const amt = formatTokens(e.balance, GULAG_DECIMALS);
    const w = e.r.addr;
    return {
      rank: i + 1,
      r: e.r,
      mid: `${w.slice(0, 4)}…${w.slice(-4)}`,
      value: `${amt} GULAG`,
      search: `${(e.r.display_name ?? "").toLowerCase()} ${w.toLowerCase()}`,
    };
  }) };
}

async function fetchLobbyCounts() {
  // Aggregate seat counts come from the SECURITY DEFINER RPC pvp_waiting_counts()
  // rather than a direct table scan: RLS restricts matches/match_players to
  // participants, so a non-member can no longer enumerate every waiting lobby.
  // The RPC returns counts only ({ "2": n, "5": n }), never rows.
  const { data, error } = await supabase.rpc("pvp_waiting_counts", { p_chain: payChain });
  if (error) return;
  const counts = data || {};
  [2, 5].forEach((sz) => {
    const el = document.getElementById("pvpWaiting" + sz);
    if (!el) return;
    const n = Number(counts[sz] ?? counts[String(sz)] ?? 0);
    el.textContent = n > 0 ? n + " waiting" : "";
  });
}

// Returns this wallet's open ('waiting'/'active') seat as
// { match_id, seat, status, max_players }, or null. RLS lets a member read
// their own match rows, so this works even for a not-yet-visible lobby.
async function findMyOpenSeat() {
  const { data, error } = await supabase
    .from("match_players")
    .select("match_id, seat, matches!inner(status, max_players)")
    .eq("user_id", state.user.id)
    .in("matches.status", ["waiting", "active"])
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return {
    match_id: data.match_id,
    seat: data.seat,
    status: data.matches.status,
    max_players: data.matches.max_players,
  };
}

async function joinPvp(maxPlayers) {
  if (!state.user) { signIn(); return; }
  const size = [2, 5].includes(maxPlayers) ? maxPlayers : 2;
  // Block banned wallets before any on-chain deposit so they never pay to be
  // rejected. The server re-checks at admission (this is just UX).
  try {
    const { data: banned } = await supabase.rpc("is_banned", { p_user_id: state.user.id });
    if (banned === true) { setStatus("This wallet is banned from play."); return; }
  } catch (_) { /* if the check is unavailable, fall through to server enforcement */ }
  try {
    // ── Step 0: resume any seat we already hold BEFORE paying ────────────────
    // The entry fee is non-refundable, and join_pvp_match returns the existing
    // seat ("rejoining") when this wallet already holds one — so paying first
    // would burn a second deposit only to land back in the same match. If that
    // match is actually over (e.g. everyone disconnected and nobody nudged
    // settlement), try_finalize settles it and we fall through to a fresh join.
    if (!state.pendingDepositTx) {
      let open = null;
      try {
        open = await findMyOpenSeat();
        if (open && open.status === "active") {
          // Idempotent: only settles a match that is really over/abandoned.
          try { await supabase.rpc("try_finalize", { p_match_id: open.match_id }); } catch (_) {}
          const { data: m } = await supabase
            .from("matches").select("status").eq("id", open.match_id).maybeSingle();
          if (m?.status) open.status = m.status;
        }
      } catch (_) {
        open = null; // best-effort; the server-side rejoin check still applies
      }
      if (open && (open.status === "waiting" || open.status === "active")) {
        showPvpLobby("Resuming your existing match…");
        state.match = {
          id: open.match_id, mode: "pvp", finished: false,
          status: open.status, maxPlayers: open.max_players
        };
        state.seat = open.seat;
        await enterArena(open.match_id, false);
        return;
      }
      // Any old match just settled (finished/disputed) — join fresh below.
    }

    // ── Step 1: deposit on-chain (if not already done from a previous failed attempt) ──
    let txSig = state.pendingDepositTx;
    if (!txSig) {
      // Capacity check BEFORE payment — the entry fee is non-refundable, so a
      // full server must never even get to the payment prompt. Advisory only:
      // join_pvp_match enforces the real cap server-side, so a failure here
      // (or a race that lets someone slip past) just falls through to that
      // authoritative check instead of wrongly blocking a legitimate join.
      try {
        const { data: capacity } = await supabase.rpc("pvp_capacity", { p_chain: payChain });
        const roomsOpen = size === 5 ? Number(capacity?.rooms_5) : Number(capacity?.rooms_2);
        const roomsCap = Number(capacity?.rooms_per_mode) || 20;
        if (capacity && Number.isFinite(roomsOpen) && roomsOpen >= roomsCap) {
          let waitingSeats = 0;
          try {
            const { data: counts } = await supabase.rpc("pvp_waiting_counts");
            waitingSeats = Number(counts?.[size] ?? counts?.[String(size)] ?? 0);
          } catch (_) {}
          if (waitingSeats <= 0) {
            const msg = `All ${roomsCap} ${size}-player rooms are full. Try again in a few minutes.`;
            setStatus(msg);
            const retry = await retryDialog("Rooms are full", msg);
            if (retry) { joinPvp(size); }
            return;
          }
        }
        if (capacity && capacity.active >= capacity.cap) {
          const msg = `Servers are full (${capacity.active}/${capacity.cap} players online). Try again in a few minutes.`;
          setStatus(msg);
          // Surface it as a pop-up with a Retry button so the player can
          // re-attempt without navigating away. Retry re-runs the whole join
          // (nothing has been paid yet at this point, so this is safe).
          const retry = await retryDialog("Servers are full", msg);
          if (retry) { joinPvp(size); }
          return;
        }
      } catch (_) { /* best-effort; server-side join_pvp_match is authoritative */ }
      // Warn BEFORE payment — the entry fee is non-refundable once paid.
      // Uses the non-blocking confirmDialog (window.confirm freezes the render loop).
      const ok = await confirmDialog(
        `Heads up: the ${ENTRY_FEE.toLocaleString()} $GULAG entry fee is NON-REFUNDABLE. ` +
        "Once you pay, leaving the queue or the match will NOT refund your entry. " +
        "Continue and pay the entry fee?"
      );
      if (!ok) return;
      showPvpLobby("Preparing deposit…");
      txSig = await depositEntryFee(size);
      if (!txSig) {
        hidePvpLobby();
        return; // depositEntryFee already set the error/cancel status
      }
      // depositEntryFee persisted the signature (memory + localStorage) the
      // moment it confirmed, so a network failure — or a full reload — before
      // the join lands never forces a re-payment.
    } else {
      showPvpLobby("Retrying queue entry with confirmed deposit…");
    }

    // ── Step 2: enter the queue with the confirmed deposit ────────────────────
    // The deposit is verified on-chain by the f10join edge function BEFORE a seat
    // is taken — the browser never calls join_pvp_match directly, so a fake tx
    // signature can't fill a lobby.
    showPvpLobby(`Finding a ${size}-player match…`);
    const { data: resp, error } = await supabase.functions.invoke("f10join", {
      body: {
        max_players: size,
        deposit_tx: txSig,
        deposit_wallet: state.pendingDepositWallet,
        display_name: state.profile?.display_name ?? null,
        chain: payChain,
      },
    });
    if (error) throw error;
    if (!resp?.ok) throw new Error(resp?.error || "Could not join a PvP match.");
    const data = resp;

    // Joined successfully — the deposit is spent; clear it everywhere.
    // Exception: `rejoining` means we were returned to a match we were already
    // in, and the deposit we just sent was NOT consumed — keep it so it can
    // still be used for a later entry.
    if (!data.rejoining) savePendingDeposit(null, null);

    state.match = {
      id: data.match_id, mode: "pvp", finished: false,
      status: data.status === "active" ? "active" : "waiting",
      maxPlayers: data.max_players || size
    };
    state.seat = data.seat;

    // Pass iRoomFiller into enterArena; teardownMatch inside it resets the flag
    // so it must be restored there, after the reset, before loadRoster() runs.
    // data.rejoining is set when we're resuming an existing match, not filling the room.
    await enterArena(data.match_id, data.status === "active" && !data.rejoining);
  } catch (err) {
    hidePvpLobby();
    console.error("[joinPvp]", err);
    // state.pendingDepositTx is intentionally kept: if the deposit confirmed but
    // join_pvp_match failed (network blip), the next click retries the join
    // without asking for another on-chain payment.
    state.match = null;
    state.seat = null;
    setStatus(
      state.pendingDepositTx
        ? "Queue entry failed — click Play Again to retry (no extra payment needed)."
        : (err.message || "Could not join a PvP match.")
    );
  }
}

// ---------------------------------------------------------------------------
// $GULAG deposit — transfer ENTRY_FEE from player wallet to escrow on-chain
// Poll getSignatureStatuses over HTTP — no WebSocket subscriptions needed.
// Errors are tagged so callers can tell a DEFINITIVE on-chain failure (the tx
// executed with an error — tokens never moved, safe to forget the signature)
// from a timeout / RPC hiccup (the tx may still land — the signature must be
// kept). A confirmed status with a non-null `err` is a hard failure.
async function pollTxConfirmation(connection, signature, timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })
      .catch(() => ({ value: [null] }));
    const st = value?.[0];
    if (st) {
      if (st.err) {
        const e = new Error("Transaction failed on-chain: " + signature);
        e.failedOnChain = true;
        throw e;
      }
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
        return st; // executed successfully
      }
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  const e = new Error(`Tx not confirmed after ${timeoutMs / 1000}s — signature: ${signature}`);
  e.confirmTimeout = true;
  throw e;
}

// Transfers 10000 $GULAG to the escrow on-chain and waits for confirmation.
// Returns the confirmed tx signature on success, or null if cancelled/failed.
// Does NOT record the deposit in the DB — that happens inside join_pvp_match().
async function depositEntryFee(numPlayers = 2) {
  if (isXLayer()) return depositXlayerEntryFee(numPlayers);
  const wallet = getSolanaWallet();
  const playerAddress = await getWalletAddress(wallet);
  if (!playerAddress) {
    setStatus("Wallet not connected — cannot deposit.");
    return null;
  }

  // One wallet per player: the deposit must come from the same wallet the player
  // signed in with. Catch a mismatch here (before any on-chain payment) so the
  // user isn't charged only to be rejected by join_pvp_match. wallet_address may
  // carry a "solana:" prefix — compare the base58 address tail exactly (Solana
  // addresses are CASE-SENSITIVE, so no lowercasing).
  const loginWallet = normWallet(state.profile?.wallet_address);
  if (loginWallet && playerAddress !== loginWallet) {
    setStatus("Wrong wallet — switch back to your signed-in wallet to deposit, or sign out and sign in with this one.");
    return null;
  }

  if (GULAG_TOKEN.startsWith("<") || ESCROW_WALLET.startsWith("<")) {
    setStatus("Game not configured for live deposits yet (missing token/escrow address).");
    return null;
  }

  // Final money-movement guard (#3): never transfer against a fee that isn't the
  // authoritative DB value. startPvp() already gates on this, but re-check here
  // so no future call path can reach an on-chain transfer with a guessed fee.
  if (!(await ensurePvpConfigReady())) {
    setStatus("Paid matches are temporarily unavailable — please try again in a moment.");
    return null;
  }

  setStatus("Checking $GULAG balance…");
  let balance;
  try {
    balance = await getGulagBalance(playerAddress);
  } catch (err) {
    console.error("[getGulagBalance]", err);
    setStatus("Could not check $GULAG balance — " + (err?.message || "try again."));
    return null;
  }
  if (balance < ENTRY_FEE_RAW) {
    const have = tokensFromRaw(balance, GULAG_DECIMALS);
    setStatus(`Insufficient $GULAG balance — need ${ENTRY_FEE.toLocaleString()}, have ${have.toFixed(0)}.`);
    showBuyGulag(have);
    return null;
  }

  try {
    updatePrizePot(numPlayers);
    setStatus(`Depositing ${ENTRY_FEE.toLocaleString()} $GULAG… approve in wallet.`);
    els.pvpLobbyStatus.textContent = "Approve deposit in your wallet…";

    const solana = await loadSolana();
    const connection = await getConnection();
    // Correct decimals from the mint first: transferChecked's decimals argument
    // must equal the mint's real decimals or the token program rejects the tx,
    // and ENTRY_FEE_RAW must be scaled to the same figure.
    await resolveTokenDecimals();
    const owner = new solana.PublicKey(playerAddress);
    const mint = new solana.PublicKey(GULAG_TOKEN);
    const escrowOwner = new solana.PublicKey(ESCROW_WALLET);
    // The mint's token program (classic SPL or Token-2022). ATAs are derived
    // with it in their seeds, and each SPL instruction must target it, or a
    // Token-2022 mint's deposit is built against the wrong program and rejected.
    const tokenProgramId = await getTokenProgramId();

    // Source = the player's ATA, destination = the escrow's ATA for the mint.
    const fromAta = await solana.getAssociatedTokenAddress(mint, owner, false, tokenProgramId);
    const toAta = await solana.getAssociatedTokenAddress(mint, escrowOwner, false, tokenProgramId);

    const instructions = [];
    // Create the escrow's ATA if it doesn't exist yet (idempotent — a no-op if
    // present). The player pays the one-time rent; on an escrow that has already
    // received a deposit this adds nothing. transferChecked binds the mint +
    // decimals so a wrong-mint or wrong-amount transfer can't slip through.
    // The token program is passed explicitly so Token-2022 mints work.
    instructions.push(
      solana.createAssociatedTokenAccountIdempotentInstruction(owner, toAta, escrowOwner, mint, tokenProgramId),
    );
    instructions.push(
      solana.createTransferCheckedInstruction(fromAta, mint, toAta, owner, ENTRY_FEE_RAW, GULAG_DECIMALS, [], tokenProgramId),
    );

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const tx = new solana.Transaction({ feePayer: owner, blockhash, lastValidBlockHeight });
    tx.add(...instructions);

    // Sign + send through the wallet adapter. signAndSendTransaction is the
    // Wallet-Standard method Phantom/Solflare/Backpack expose; fall back to
    // signTransaction + raw send for older adapters. Returns a base58 signature.
    let signature;
    if (typeof wallet.signAndSendTransaction === "function") {
      const res = await wallet.signAndSendTransaction(tx);
      signature = typeof res === "string" ? res : res?.signature;
    } else {
      const signed = await wallet.signTransaction(tx);
      signature = await connection.sendRawTransaction(signed.serialize());
    }
    if (!signature) throw new Error("Wallet did not return a transaction signature.");

    // Persist the signature + signing wallet the moment the tx is broadcast
    // (memory AND localStorage), BEFORE waiting for confirmation. If the poll
    // below times out (congestion / RPC hiccup) but the transfer lands anyway,
    // an unsaved signature would mean the player pays AGAIN on the next attempt.
    // f10join re-verifies confirmation server-side either way, and a
    // definitive on-chain failure clears the saved signature in the catch.
    savePendingDeposit(signature, playerAddress);

    setStatus("Confirming deposit on-chain…");
    els.pvpLobbyStatus.textContent = "Confirming on-chain…";
    await pollTxConfirmation(connection, signature);

    setStatus("Deposit confirmed — entering queue.");
    return signature;
  } catch (err) {
    console.error("[depositEntryFee]", err);
    const msg = err?.message || String(err);
    if (err?.failedOnChain) {
      // The tx executed on-chain with an error — no tokens moved, so the saved
      // signature is worthless; forget it to keep the next attempt clean.
      savePendingDeposit(null, null);
      setStatus("Deposit failed on-chain — you were not charged. Try again.");
    } else if (err?.code === 4001 || err?.code === "ACTION_REJECTED" || /user rejected|reject|cancelled|declined/i.test(msg)) {
      setStatus("Deposit cancelled.");
    } else if (state.pendingDepositTx) {
      // Broadcast but not (yet) confirmed. The signature is saved, so the next
      // Play PvP click retries the join with it instead of charging again.
      setStatus("Deposit sent but not confirmed yet — your payment is saved. Click Play PvP again in a moment to retry without paying twice.");
    } else {
      setStatus("Deposit failed: " + msg);
    }
    return null;
  }
}

async function depositXlayerEntryFee(numPlayers = 2) {
  if (!xlayerConfigured()) {
    setStatus("X Layer payments are not configured yet (missing token/escrow address).");
    return null;
  }
  if (!(await ensurePvpConfigReady())) {
    setStatus("Paid matches are temporarily unavailable — please try again in a moment.");
    return null;
  }
  let playerAddress;
  try {
    const connected = await connectEvmWallet();
    playerAddress = connected.address;
  } catch (err) {
    setStatus(err?.message || "Wallet not connected — cannot deposit.");
    return null;
  }
  const loginWallet = normWallet(state.profile?.wallet_address);
  if (loginWallet && playerAddress !== loginWallet) {
    setStatus("Wrong wallet — switch back to your signed-in wallet to deposit, or sign out and sign in with this one.");
    return null;
  }
  setStatus("Checking $GULAG balance…");
  let balance;
  try {
    balance = await readXlayerBalance(playerAddress);
  } catch (err) {
    setStatus("Could not check $GULAG balance — " + (err?.message || "try again."));
    return null;
  }
  const feeRaw = BigInt(ENTRY_FEE) * BigInt(10) ** BigInt(XLAYER_DECIMALS);
  if (balance < feeRaw) {
    const have = tokensFromRaw(balance, XLAYER_DECIMALS);
    setStatus(`Insufficient $GULAG balance — need ${ENTRY_FEE.toLocaleString()}, have ${have.toFixed(0)}.`);
    showBuyGulag(have);
    return null;
  }
  try {
    updatePrizePot(numPlayers);
    setStatus(`Depositing ${ENTRY_FEE.toLocaleString()} $GULAG on X Layer… approve in wallet.`);
    const sent = await depositXlayer(playerAddress, feeRaw);
    savePendingDeposit(sent.hash, playerAddress);
    setStatus("Confirming deposit on-chain…");
    const receipt = await sent.wait();
    if (!receipt || receipt.status !== 1) {
      savePendingDeposit(null, null);
      setStatus("Deposit failed on-chain — you were not charged. Try again.");
      return null;
    }
    setStatus("Deposit confirmed — entering queue.");
    return sent.hash;
  } catch (err) {
    const msg = err?.message || String(err);
    if (err?.code === 4001 || err?.code === "ACTION_REJECTED" || /user rejected|reject|cancelled|denied/i.test(msg)) {
      setStatus("Deposit cancelled.");
    } else if (state.pendingDepositTx) {
      setStatus("Deposit sent but not confirmed yet — your payment is saved. Click Play PvP again in a moment to retry without paying twice.");
    } else {
      setStatus("Deposit failed: " + msg);
    }
    return null;
  }
}

// A wallet that never held $GULAG has no SPL token account for the mint, and
// the RPC answers getTokenAccountBalance with "could not find account" — that is
// a genuine zero balance, not a failure. Every OTHER error (rate-limit, 403/429,
// timeout, node behind) is a real read failure that must NOT be papered over as
// zero: doing so shows a funded wallet as empty and, in the pre-join gate,
// wrongly blocks players out of paid matches. So only the missing-account case
// maps to 0n; anything else propagates.
function isMissingTokenAccountError(err) {
  const msg = (err?.message || String(err ?? "")).toLowerCase();
  return err?.code === -32602 ||
    msg.includes("could not find account") ||
    msg.includes("account not found") ||
    msg.includes("does not exist");
}

async function getGulagBalance(walletAddress) {
  if (isXLayer()) return readXlayerBalance(walletAddress);
  const solana = await loadSolana();
  const connection = await getConnection();
  // Correct GULAG_DECIMALS (and ENTRY_FEE_RAW) from the mint before the caller
  // formats this balance or compares it to the entry fee, so a seed/env mismatch
  // can't render a funded wallet as 1000× too small or "insufficient".
  await resolveTokenDecimals();
  const owner = walletAddress instanceof solana.PublicKey
    ? walletAddress
    : new solana.PublicKey(walletAddress);
  const mint = new solana.PublicKey(GULAG_TOKEN);
  // Enumerate the wallet's token accounts FOR THIS MINT instead of deriving a
  // single ATA and reading it. Filtering by mint is program-agnostic, so it
  // returns the real account whether the mint is classic SPL or Token-2022 —
  // deriving one ATA with the wrong token program points at a nonexistent
  // address and reads a false 0 (the Token-2022 bug that hid real balances).
  const { value: accounts } = await connection.getParsedTokenAccountsByOwner(owner, { mint });
  return accounts.reduce(
    (sum, a) => sum + BigInt(a.account?.data?.parsed?.info?.tokenAmount?.amount ?? "0"),
    0n,
  );
}

function updatePrizePot(numPlayers) {
  const potEl = document.getElementById("pvpPrizePool");
  const amtEl = document.getElementById("pvpPrizeAmount");
  if (!potEl || !amtEl) return;
  // Show what the winner actually receives (the treasurer pays WINNER_SHARE of
  // the pot), not the raw pot — the two must never be conflated in the UI.
  amtEl.textContent = Math.floor(numPlayers * ENTRY_FEE * WINNER_SHARE).toLocaleString();
  potEl.classList.remove("hidden");
}

function setGulagBalanceLabel(balEl, text) {
  const amountEl = balEl.querySelector(".gulag-balance-amount");
  if (amountEl) amountEl.textContent = text;
  else balEl.textContent = text;
}

async function refreshGulagBalance() {
  const balEl = document.getElementById("gulagBalance");
  if (!balEl || !state.user) return;
  const addr = await getDisplayWalletAddress();
  if (!addr) return;
  // Pre-launch: the mint isn't configured yet, so there is no on-chain balance
  // to read. Mirror the holdings tab and leave the chip hidden rather than
  // building an invalid PublicKey (which threw and was swallowed here, so the
  // chip silently "never loaded"). The holdings tab explains the pre-launch state.
  if (isXLayer() ? !xlayerConfigured() : GULAG_TOKEN.startsWith("<")) return;
  try {
    const raw = await getGulagBalance(addr);
    setGulagBalanceLabel(balEl, formatTokens(raw, activeDecimals()) + " $GULAG");
    balEl.title = "View your $GULAG holdings";
    balEl.classList.remove("hidden");
  } catch (err) {
    console.error("[refreshGulagBalance]", err);
    // Make a real read failure VISIBLE instead of leaving the chip invisible: a
    // rate-limited / 403 / timed-out RPC used to fail silently here, so a funded
    // wallet looked like it simply never loaded. Show a dash the player can hover
    // for the reason and click to retry via the holdings tab.
    setGulagBalanceLabel(balEl, "— $GULAG");
    balEl.title = `Balance unavailable — ${err?.message || "tap to retry"}`;
    balEl.classList.remove("hidden");
  }
}

// Fills the profile "$GULAG" tab: on-chain balance plus the wallet it came from.
async function loadHoldings() {
  const amtEl    = document.getElementById("holdingsAmount");
  const walletEl = document.getElementById("holdingsWallet");
  const noteEl   = document.getElementById("holdingsNote");
  const buyEl    = document.getElementById("holdingsBuyLink");
  if (buyEl) buyEl.href = isXLayer() ? xlayerDexUrl() : DEXSCREENER_URL;
  if (!amtEl) return;
  const addr = await getDisplayWalletAddress();
  if (walletEl) walletEl.textContent = addr ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : "";
  if (!addr) {
    amtEl.textContent = "—";
    if (noteEl) noteEl.textContent = "Connect your wallet to see your holdings.";
    return;
  }
  if (isXLayer() ? !xlayerConfigured() : GULAG_TOKEN.startsWith("<")) {
    amtEl.textContent = "—";
    if (noteEl) noteEl.textContent = "Live balances go on-chain at token launch.";
    return;
  }
  amtEl.textContent = "…";
  if (noteEl) noteEl.textContent = "";
  try {
    const raw = await getGulagBalance(addr);
    amtEl.textContent = formatTokens(raw, activeDecimals());
  } catch (err) {
    console.error("[loadHoldings]", err);
    amtEl.textContent = "—";
    if (noteEl) noteEl.textContent = "Could not load balance — reopen the tab to retry.";
  }
}

async function enterArena(matchId, iRoomFiller = false) {
  await teardownMatch(true);
  // teardownMatch resets iRoomFiller; restore it now so loadRoster() sees
  // the correct value when deciding who broadcasts the "start" event.
  state.iRoomFiller = iRoomFiller;
  state.remoteIds.clear();
  state.started = false;
  // Stay in lobby view while waiting; setView("game") fires when the room fills.
  game.setLocalUser({ userId: state.user.id, displayName: state.profile?.display_name || "You", level: localLevel() });
  game.usePvpFoes();
  game.setMatchPhase("waiting");

  // Private channel: Supabase authorizes join/send against the realtime.messages
  // RLS policy, which only lets an authenticated user who holds a seat in THIS
  // match onto the `match-<id>` topic (see the realtime authorization migration).
  // This binds every message to an authenticated match session, so an outsider
  // can neither observe gameplay nor inject events into a match they never paid
  // to enter. The per-event roster checks below are defense-in-depth on top.
  state.channel = supabase.channel(`match-${matchId}`, {
    config: { private: true, broadcast: { self: false }, presence: { key: state.user.id } }
  });
  // A sender's identity in a broadcast payload is self-declared, so only accept
  // state/attack from a user we admitted from the authenticated DB roster
  // (state.remoteIds). Events naming an unknown / nonparticipant sender — or the
  // local player's own id — are dropped rather than fed into the simulation.
  const fromParticipant = (id) => !!id && id !== state.user.id && state.remoteIds.has(id);
  state.channel
    .on("broadcast", { event: "state" }, ({ payload }) => {
      if (gameServerUrl()) return;
      if (fromParticipant(payload?.userId)) game.receivePlayerState(payload.userId, payload.snapshot);
    })
    .on("broadcast", { event: "attack" }, ({ payload }) => {
      if (gameServerUrl()) return;
      if (fromParticipant(payload?.fromId)) game.receiveAttack(payload);
    })
    .on("broadcast", { event: "start" }, ({ payload }) => beginMatch(false, payload?.startAt))
    .on("broadcast", { event: "match-over" }, () => { handleMatchOver().catch(console.error); })
    // Echo pings back so the sender can measure RTT
    .on("broadcast", { event: "ping" }, ({ payload }) => {
      if (payload?.from !== state.user?.id) {
        state.channel.send({ type: "broadcast", event: "ping-echo", payload: { nonce: payload?.nonce } });
      }
    })
    .on("presence", { event: "sync" }, () => { loadRoster(matchId).catch((e) => console.error(e)); })
    .on("presence", { event: "leave" }, ({ leftPresences }) => {
      (leftPresences || []).forEach((p) => { if (state.remoteIds.has(p.user_id)) handleOpponentLeft(p.user_id); });
    })
    .subscribe((status) => {
      if (status === "SUBSCRIBED") state.channel.track({ user_id: state.user.id, display_name: state.profile?.display_name });
    });

  await loadRoster(matchId);
}

async function loadRoster(matchId) {
  const [matchRes, playersRes] = await Promise.all([
    supabase.from("matches").select("status, max_players, match_no").eq("id", matchId).maybeSingle(),
    supabase.from("match_players").select("user_id, seat, display_name").eq("match_id", matchId).order("seat", { ascending: true })
  ]);
  if (playersRes.error) { console.warn(playersRes.error); return; }
  const players = playersRes.data || [];
  const matchRow = matchRes.data;
  const max = matchRow?.max_players || state.match?.maxPlayers || 2;
  if (state.match) state.match.maxPlayers = max;
  // Friendly match number — shown in the HUD and on the result screen so the
  // match can be referenced in history/support.
  if (state.match && matchRow?.match_no) {
    state.match.matchNo = matchRow.match_no;
    game.setMatchNumber(matchRow.match_no);
  }

  // Add any opponents we haven't seen yet (removals come via presence leave).
  for (const p of players) {
    if (p.user_id === state.user.id) continue;
    state.remoteNames.set(p.user_id, p.display_name);
    if (!state.remoteIds.has(p.user_id)) {
      // Re-adding a rival we already saw this match means they reconnected.
      const returning = state.started && state.remoteSeen.has(p.user_id);
      state.remoteIds.add(p.user_id);
      state.remoteSeen.add(p.user_id);
      game.addOpponent({ userId: p.user_id, displayName: p.display_name, seat: p.seat, matchId: state.match?.id });
      if (returning) setStatus(`${p.display_name} reconnected.`);
    }
  }

  renderLobbyPlayers(players, max);

  if (matchRow?.status === "active") {
    // All seats filled = all players have paid (deposit is recorded at join time).
    clearInterval(state.depositPollTimer);
    state.depositPollTimer = null;
    if (state.iRoomFiller) {
      // Room-filler owns the start: broadcasts a shared startAt so all clients
      // count down to the same wall-clock moment.
      beginMatch(false);
    } else if (!state.started && !state.startFallbackTimer) {
      // Non-room-fillers wait for the "start" broadcast. Fall back after 4.5s
      // in case the broadcast is dropped.
      state.startFallbackTimer = setTimeout(() => {
        state.startFallbackTimer = null;
        if (!state.started) beginMatch(true);
      }, 4500);
    }
  } else {
    // Still waiting for more players to join and pay.
    els.pvpLobbyStatus.textContent = "Waiting for players…";
    els.pvpLobbyMeta.textContent = `${players.length} / ${max} paid and ready`;
    // We've paid and are in the queue — remind that leaving forfeits the entry.
    els.pvpLobbyWarning?.classList.remove("hidden");
    if (!state.depositPollTimer) {
      // Poll for up to 10 minutes; after that bail out so the lobby doesn't wait forever.
      const POLL_TIMEOUT_MS = 10 * 60 * 1000;
      const pollStart = Date.now();
      state.depositPollTimer = setInterval(() => {
        if (Date.now() - pollStart > POLL_TIMEOUT_MS) {
          clearInterval(state.depositPollTimer);
          state.depositPollTimer = null;
          hidePvpLobby();
          setStatus("Lobby timed out — not enough players joined. Your paid entry has been flagged for a refund review.");
          // Close the stale lobby server-side (flags each paid seat for refund
          // review) so the entry isn't silently lost — then tear down the UI.
          // The match becomes 'finished', so it can't be rejoined and the spent
          // deposit stays single-use; a fresh game needs a new payment.
          (async () => {
            try { await supabase.rpc("abandon_stale_lobby", { p_match_id: matchId }); }
            catch (e) { console.error("[abandon_stale_lobby]", e); }
            await leaveMatch({ silent: true });
          })();
          return;
        }
        loadRoster(matchId).catch(console.error);
      }, 2500);
    }
  }
}

// One row per joined wallet (a wallet can only hold one seat at a time).
function renderLobbyPlayers(players, max) {
  els.lobbyPlayers.innerHTML = "";
  const sorted = [...players].sort((a, b) => a.seat - b.seat);
  for (const p of sorted) {
    const row = document.createElement("div");
    row.className = "lobby-player" + (p.user_id === state.user.id ? " is-you" : "");
    row.innerHTML =
      `<span class="lp-dot"></span>` +
      `<span class="lp-name">${escapeHtml(p.display_name)}${p.user_id === state.user.id ? " (you)" : ""}</span>`;
    els.lobbyPlayers.appendChild(row);
  }
  for (let i = sorted.length; i < max; i++) {
    const row = document.createElement("div");
    row.className = "lobby-player lp-empty";
    row.innerHTML = `<span class="lp-dot"></span><span class="lp-name">Waiting…</span>`;
    els.lobbyPlayers.appendChild(row);
  }
}

// Per-size match length: 2p → 5min, 5p → 7min.
// Match length for a lobby size, from match_config (single source of truth,
// shared with the server's settlement deadline). When the timer hits 0 the
// client reports in and the server settles from the ledger at once.
function matchDuration(max) {
  return state.matchDurations[max] ?? state.matchDurations[2] ?? 300;
}

// Flip from the waiting lobby into the live arena (once only), behind a short
// "MATCH STARTING" transition so every client starts together.
function startPingLoop() {
  stopPingLoop();

  // Pending echo callbacks keyed by nonce
  const pending = new Map();

  // Listen for ping-echo on the current match channel
  if (state.channel) {
    state.channel.on("broadcast", { event: "ping-echo" }, ({ payload }) => {
      const cb = pending.get(payload?.nonce);
      if (cb) { cb(); pending.delete(payload?.nonce); }
    });
  }

  const probe = async () => {
    // Use Realtime broadcast round-trip when in a match channel
    if (state.channel) {
      const nonce = Math.random().toString(36).slice(2);
      const t0 = performance.now();
      const timeout = setTimeout(() => { pending.delete(nonce); }, 4000);
      pending.set(nonce, () => {
        clearTimeout(timeout);
        game.setPing(Math.round(performance.now() - t0));
      });
      state.channel.send({ type: "broadcast", event: "ping", payload: { nonce, from: state.user?.id } });
    } else {
      // Fallback: plain Supabase HTTP round-trip
      try {
        const t0 = performance.now();
        await supabase.from("profiles").select("user_id").eq("user_id", state.user?.id).limit(1);
        game.setPing(Math.round(performance.now() - t0));
      } catch (_) {}
    }
  };

  probe();
  state.pingInterval = setInterval(probe, 3000);
}

function stopPingLoop() {
  if (state.pingInterval) { clearInterval(state.pingInterval); state.pingInterval = null; }
  game.setPing(null);
}

let roomClient = null;
let roomIntentTimer = null;

function disconnectAuthoritativeRoom() {
  if (roomIntentTimer) { clearInterval(roomIntentTimer); roomIntentTimer = null; }
  try { game.setNetIntentFlush(null); } catch (_) {}
  try { roomClient?.close(); } catch (_) {}
  roomClient = null;
}

let _protocolPromptShown = false;
function showProtocolReloadPrompt(clientVer, serverVer) {
  if (_protocolPromptShown) return;
  _protocolPromptShown = true;
  try {
    const el = document.createElement("div");
    el.setAttribute("role", "alertdialog");
    el.style.cssText =
      "position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;" +
      "background:rgba(0,0,0,0.88);color:#ffffff;font-family:var(--font-head);font-size:18px;" +
      "text-align:center;padding:24px;letter-spacing:0.04em";
    const box = document.createElement("div");
    box.style.cssText = "max-width:420px;display:flex;flex-direction:column;gap:16px;align-items:center";
    const msg = document.createElement("p");
    msg.style.margin = "0";
    msg.textContent =
      `This page is out of date with the match server (client ${clientVer}, server ${serverVer ?? "unknown"}). Reload to continue.`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Reload";
    btn.style.cssText =
      "cursor:pointer;border:0;border-radius:8px;padding:10px 22px;font:inherit;background:#f0c040;color:#111";
    btn.addEventListener("click", () => { try { window.location.reload(); } catch (_) {} });
    box.append(msg, btn);
    el.appendChild(box);
    document.body.appendChild(el);
  } catch (_) {}
}

function connectAuthoritativeRoom() {
  disconnectAuthoritativeRoom();
  const url = gameServerUrl();
  if (!url || state.match?.mode !== "pvp" || !state.match?.id) {
    game.setAuthoritative(false);
    return;
  }
  game.setAuthoritative(true);
  roomClient = createRoomClient({
    url,
    matchId: state.match.id,
    getToken: async () => {
      const { data } = await supabase.auth.getSession();
      return data?.session?.access_token || "";
    },
    getIntent: () => game.collectLocalIntent(),
    onSnapshot: (snap) => game.applyAuthoritativeSnapshot(snap, state.user?.id),
    onIntentSent: (intent, _t, seq) => game.recordSentIntent(intent, seq),
    onEvent: (ev) => game.applyAuthoritativeEvent(ev),
    onMatchResult: (msg) => {
      const won = msg?.winnerId === state.user?.id;
      reportResult(won ? "win" : "loss", { standings: game.standings() }).catch((e) => console.error(e));
    },
    onProtocolMismatch: ({ client, server }) => showProtocolReloadPrompt(client, server),
  });
  const client = roomClient;
  game.setNetRttProvider(() => client?.getRtt?.() ?? null);
  game.setNetIntentFlush(() => client?.flushIntent?.());
}

async function beginMatch(skipCountdown = false, startAt = null) {
  if (state.started) return;
  state.started = true;
  if (state.startFallbackTimer) { clearTimeout(state.startFallbackTimer); state.startFallbackTimer = null; }
  if (state.match) state.match.status = "active";
  // Tell every other client to start too (presence sync alone can miss one).
  // Only the room-filler triggers the start broadcast; every other client that
  // receives it and calls beginMatch() must NOT re-broadcast, otherwise each
  // peer triggers another round of start events (O(N²) messages in a 10-player game).
  // startAt is a shared wall-clock timestamp so all clients enter "active" simultaneously.
  if (state.iRoomFiller) {
    const broadcastStartAt = Date.now() + 3000;
    state.channel?.send({ type: "broadcast", event: "start", payload: { startAt: broadcastStartAt } });
    startAt = broadcastStartAt;
  }
  hidePvpLobby();
  game.setView("game");
  // Re-assert PvP arena state right before the reset: anything that flipped
  // the arena back to the AI showcase during the waiting lobby (a stray auth
  // refresh, an overlapping UI flow) would otherwise start the match with
  // foeMode "ai" — invisible rivals, a leftover Raider, and a frozen player.
  game.usePvpFoes();
  game.setMode("player");
  game.generateMap(state.match?.id || "pvp");  // seed by match id so all clients match
  game.resetForMatch(state.match?.id, state.seat);
  ledger.reset();
  connectAuthoritativeRoom();
  // Never let anti-cheat / heartbeat setup abort the match start (which would
  // leave the player uncontrollable).
  if (state.match?.mode === "pvp") {
    try { startIntegrityWatch(); } catch (e) { console.error(e); }
    try { startHeartbeat(state.match?.id); } catch (e) { console.error(e); }
  }
  game.setMatchPhase("countdown");
  game.setControllable(false);
  startPingLoop();

  // Anchor the visible countdown to the server deadline (started_at + duration)
  // so it matches the settlement time exactly and stays correct across tab
  // switches. Falls back to a local clock if started_at can't be read.
  const dur = matchDuration(state.match?.maxPlayers || 2);
  let endsAtMs = Date.now() + dur * 1000;
  try {
    const { data } = await supabase.from("matches").select("started_at").eq("id", state.match?.id).single();
    if (data?.started_at) endsAtMs = Date.parse(data.started_at) + dur * 1000;
  } catch (_) { /* keep the local fallback */ }
  if (state.match) state.match.endsAtMs = endsAtMs;

  if (skipCountdown) {
    // Late joiner who missed the "start" broadcast — match already in progress,
    // drop straight into active rather than showing a stale countdown.
    game.setMatchPhase("active");
    game.setControllable(true);
    game.setMatchTimer(dur, endsAtMs);
    setStatus("Fight! Last one standing wins.");
  } else {
    runMatchStart(() => {
      game.setMatchPhase("active");
      game.setControllable(true);
      game.setMatchTimer(dur, endsAtMs);
      setStatus("Fight! Last one standing wins.");
      showGlhf();
    }, startAt);
  }
}

// ---------------------------------------------------------------------------
// Result handling (PvP only) — loser is whoever hits 0 HP or disconnects
// ---------------------------------------------------------------------------
// A rival dropped the connection: remove their avatar. If they were the last
// rival and we're still standing, report our result so the server settles — the
// disconnected player is excluded server-side (stale heartbeat) and we win.
// If the server has ALREADY settled, surface its authoritative verdict instead
// of assuming a win.
async function handleOpponentLeft(userId) {
  state.remoteIds.delete(userId);
  const remaining = game.removeOpponent(userId);
  if (state.match?.mode !== "pvp" || state.match.finished || !state.started) return;
  // Tell the player what just happened instead of the rival silently vanishing.
  // Server rule: a disconnected player is eliminated once their heartbeat goes
  // stale (~15s) — unless they reconnect first, which loadRoster announces.
  const name = state.remoteNames.get(userId) || "A rival";
  if (remaining > 0) {
    setStatus(`${name} disconnected — they're eliminated unless they reconnect shortly.`);
  } else if (game.playerAlive()) {
    setStatus(`${name} disconnected — you're the last one standing. Claiming the win…`);
  }
  if (remaining === 0 && game.playerAlive()) {
    const { data: matchRow } = await supabase
      .from("matches")
      .select("status, winner_user_id")
      .eq("id", state.match.id)
      .maybeSingle();
    if (matchRow?.status === "finished" || matchRow?.status === "disputed") {
      if (matchRow.winner_user_id !== state.user?.id) {
        reportResult("loss", { standings: game.standings() }).catch(console.error);
      }
      return;
    }
    // Rival genuinely disconnected mid-game — report and let the server crown us
    // (walkover / ledger-backed win once their heartbeat goes stale).
    reportResult("win", { standings: game.standings() }).catch((e) => console.error(e));
  }
}

// A peer signalled the match is over (someone won, or the timer crowned a
// winner). The broadcast itself is UNAUTHENTICATED — any client in the channel
// can send it — so it is treated as a hint, never as truth. Before reporting we
// verify against the server: either the match row is already settled, or the
// combat ledger (which only opponents can write about us) shows we took lethal
// damage. A spoofed early "match-over" fails both checks and is ignored, so a
// griefer can no longer push every honest client into reporting seconds into
// the match and voiding it. (finalize_match has a matching server-side guard.)
async function handleMatchOver() {
  if (state.match?.mode !== "pvp" || !state.match.id || state.match.finished) return;
  const matchId = state.match.id;

  // Settled already? Reconcile with the authoritative verdict.
  try {
    const { data: row } = await supabase
      .from("matches").select("status").eq("id", matchId).maybeSingle();
    if (row?.status === "finished" || row?.status === "disputed") {
      await reportResult("loss", { standings: game.standings() });
      return;
    }
  } catch (_) { /* fall through to the ledger check */ }

  // Not settled. If we're locally alive, only accept the signal when the
  // ledger AND our own state agree we're (nearly) dead — a true desync means
  // we missed a packet or two, not most of our health. A lethal ledger total
  // against a locally-healthy player is fabricated offense (rows invented to
  // stay under the settlement rate caps), not a desync: keep playing, log it,
  // and let settlement's self-report corroboration dispute the match instead
  // of conceding to it. The sender flushes their ledger BEFORE broadcasting,
  // so a genuine kill is always visible here by the time the event arrives.
  if (game.playerAlive()) {
    let received = 0;
    try {
      const { data: dmg } = await supabase
        .from("match_damage").select("total_damage")
        .eq("match_id", matchId).eq("victim", state.user.id);
      received = (dmg || []).reduce((sum, r) => sum + (r.total_damage || 0), 0);
    } catch (_) {}
    if (received < 100 || game.currentHp() > 25) {
      // Premature, spoofed, or implausible — keep playing, log it for review.
      reportIntegritySignal("spoofed_match_over", { received, local_hp: game.currentHp() });
      return;
    }
  }

  // Conceding to a ledger-verified death: report HP 0 (we accept the ledger's
  // verdict) so the self-report matches the ledger and can't trip the
  // settlement mismatch check over the few packets we missed.
  await reportResult("loss", { standings: game.standings(), finalHp: 0 });
}

// Phase 2: the winner is decided SERVER-SIDE from the combat ledger. Each
// participant reports "done" + flushes its offense ledger; the server derives
// HP from what *others* dealt and crowns the winner (or marks the match
// 'disputed' when the ledger is implausible). The client never trusts its own
// win/loss detection for the result — `resultHint` only chooses whether to show
// the winner's suspense spinner; the screen shown comes from the server verdict.
async function reportResult(resultHint, { standings = [], finalHp = null } = {}) {
  if (state.match?.mode !== "pvp" || !state.match.id || state.match.finished) return;
  state.match.finished = true;
  const matchId = state.match.id;

  // Capture the match summary at the moment it ends, before any awaits inflate it.
  const matchKills = ledger.kills.size;
  const matchTimeMs = ledger.startMs ? Date.now() - ledger.startMs : 0;

  const authoritative = !!gameServerUrl();
  if (!authoritative) {
    // Flush our offense ledger, then report "done". final_hp no longer decides
    // the winner, but settlement now CORROBORATES it against the ledger-derived
    // HP: a loser whose self-report sits far above the damage others claim to
    // have dealt them marks the match disputed (fabricated-offense guard).
    // finalHp overrides the local value when the caller has already reconciled
    // with the ledger (e.g. conceding a verified death as 0).
    await flushLedger(matchId);
    if (_kicked) return; // flushLedger removed us for a server-flagged manipulation
    try {
      const { error } = await supabase.rpc("finish_match", {
        p_match_id: matchId,
        p_final_hp: finalHp ?? game.currentHp(),
      });
      if (error) {
        if (isIntegrityError(error)) return kickForManipulation("Removed: invalid actions detected.");
        console.error("finish_match error:", error);
      }
    } catch (e) {
      if (isIntegrityError(e)) return kickForManipulation("Removed: invalid actions detected.");
      console.error("finish_match error:", e);
    }
  }

  // If we believe we won, nudge everyone else to report so the server can settle
  // without waiting on stragglers.
  if (resultHint === "win") {
    state.channel?.send({ type: "broadcast", event: "match-over" });
    await showResultsSuspense(2000); // suspense before the verdict; overlay stays up
  }

  // A player eliminated mid-match in a bigger lobby waits for the survivors to
  // finish — settlement can legitimately be minutes away, not seconds. Poll
  // until the match's own deadline (+ grace for the settle itself), and show an
  // interim "eliminated" card so the wait is explained instead of the old
  // behavior (24s timeout → a confusing "still settling" dead end). The card is
  // re-rendered with the real verdict below once the server settles.
  const remainingMs = Math.max(0, (state.match?.endsAtMs ?? 0) - Date.now());
  if (resultHint !== "win" && remainingMs > 5000) {
    hideResultsLoading();
    showGameOver("loss", "Eliminated — the match is still in progress. Final results when it ends.",
      standings, null, matchKills, matchTimeMs);
  } else {
    // Otherwise keep the settlement progress bar on screen for the whole wait.
    // This is the walkover case (a rival who never opened the match): the server
    // holds until their join heartbeat goes stale, which can take several
    // seconds — the bar makes that wait visible instead of a frozen game view.
    showResultsLoading("Settling match…");
  }

  // Read the authoritative verdict.
  const settled = await awaitSettlement(matchId, Math.max(24000, remainingMs + 30000));
  const serverKills = await fetchVerifiedKills(matchId);
  try { await syncProfile(); } catch (e) { console.error(e); }

  // Standings built strictly from the match's real players (bounded ≤ 10), with
  // server-derived HP + duration so both screens agree and no phantom rows appear.
  const matchPlayers = await fetchMatchPlayers(matchId);
  const finalStandings = matchPlayers.length ? buildBoundedStandings(matchPlayers, settled) : standings;
  const srvSecs = settled?.shadow_meta?.secs;
  const finalTimeMs = Number.isFinite(srvSecs) ? Math.round(srvSecs * 1000) : matchTimeMs;

  // Disputed: the ledger could not produce a clean, plausible winner (e.g. a
  // cheat was detected). Nobody is paid; deposits are held.
  if (settled?.status === "disputed") {
    showGameOver("disputed", "Match disputed — no winner could be verified. Deposits are held for review.",
      finalStandings, null, serverKills ?? matchKills, finalTimeMs);
    return;
  }

  // Couldn't confirm settlement in time — neutral fallback, no payout.
  if (!settled) {
    showGameOver("disputed", "Result still settling — check your match history shortly.",
      standings, null, serverKills ?? matchKills, matchTimeMs);
    return;
  }

  const won = settled.winner_user_id === state.user?.id;
  if (!won) {
    showGameOver("loss", "You were defeated.", finalStandings, null, serverKills ?? matchKills, finalTimeMs);
    return;
  }

  // Authoritative win → victory screen + payout. Name the walkover case so a
  // fight-less win is explained instead of looking like a glitch.
  const winReason = settled?.shadow_meta?.reason === "walkover"
    ? "All rivals disconnected — you win by walkover."
    : "Last one standing — you won!";
  showGameOver("win", winReason, finalStandings, "pending", serverKills ?? matchKills, finalTimeMs);
  let prizeAmount = null;
  let payoutTx = null;
  let failReason = null;
  try {
    setStatus("Claiming prize…");
    try { refreshGameOverStats(); } catch (e) { console.error(e); }
    const { data: payoutData, error: payoutErr } = await supabase.functions.invoke("f10treasurer", {
      body: { match_id: matchId },
    });
    if (!payoutErr && payoutData?.winner_amount && payoutData?.decimals != null) {
      prizeAmount = tokensFromRaw(payoutData.winner_amount, payoutData.decimals);
      payoutTx = payoutData.payout_tx ?? null;
    } else {
      failReason = await describePayoutFailure(payoutErr, payoutData);
      console.error(`Payout failed (match ${matchId}):`, failReason);
    }
    await syncProfile();
    refreshGameOverStats();
  } catch (error) {
    failReason = String(error?.message || error);
    console.error(error);
  }
  updateGameOverPrize(prizeAmount, payoutTx, failReason);
}

async function leaveMatch({ silent = false, skipConfirm = false } = {}) {
  hidePvpLobby();
  hideGameOver();
  cancelMatchStart();
  if (!state.match) { if (!silent) setStatus("You're not in a match."); return false; }
  if (state.match.mode === "pvp") {
    if (state.match.status === "waiting" && state.pendingDepositTx == null && !silent && !skipConfirm) {
      const ok = await confirmDialog(
        "You have already paid the entry fee. Leaving now forfeits your deposit. Continue?"
      );
      if (!ok) return false;
    }
    try { await supabase.rpc("leave_my_matches"); } catch (error) { console.error(error); }
    try { await syncProfile(); } catch (error) { console.error(error); } // pick up any recorded loss
  }
  await teardownMatch();
  game.clearAll();
  game.showMapToggle(false);
  game.showRaiderCount(false);
  game.setAiCount(1);
  game.setMapVariant("game");
  showLobby();
  if (!silent) setStatus(recordSuffix("Left the match."));
  return true;
}

async function teardownMatch(keepMatch = false) {
  stopPingLoop();
  stopIntegrityWatch();
  stopHeartbeat();
  if (state.depositPollTimer) { clearInterval(state.depositPollTimer); state.depositPollTimer = null; }
  if (state.startFallbackTimer) { clearTimeout(state.startFallbackTimer); state.startFallbackTimer = null; }
  // NB: the pending deposit is deliberately NOT cleared here. Its lifecycle is
  // owned by savePendingDeposit() — cleared exactly when a join succeeds. A
  // teardown (e.g. leaving a demo match) must not wipe the in-memory copy of a
  // still-unused deposit, or the next PvP join would charge the player again.
  disconnectAuthoritativeRoom();
  game.setAuthoritative(false);
  if (state.channel) {
    await supabase.removeChannel(state.channel);
    state.channel = null;
  }
  state.remoteIds.clear();
  state.remoteNames.clear();
  state.remoteSeen.clear();
  state.started = false;
  state.iRoomFiller = false;
  game.clearRemote();
  if (!keepMatch) { state.match = null; state.seat = null; }
}

// ---------------------------------------------------------------------------
// Lobby UI
// ---------------------------------------------------------------------------
function showLobby() {
  const connected = !!state.user;
  toggle(els.signInWalletBtn, !connected);
  toggle(els.howToPlayBtn, true);
  toggle(els.profileBtn, true);
  toggle(els.demoBtn, true);
  // One hero CTA: connects the wallet first, becomes PLAY PVP after —
  // startPvp() falls back to signIn() when no wallet is connected.
  toggle(els.pvpBtn, true);
  els.pvpBtn.textContent = connected ? "PLAY PVP" : "CONNECT WALLET";
  toggle(els.signOutBtn, connected);
  const balEl = document.getElementById("gulagBalance");
  if (balEl && !connected) balEl.classList.add("hidden");
  // Show the living showcase arena behind the landing chrome.
  game.showHomeScene();
}

// ---------------------------------------------------------------------------
// Profile — edit username (saved to the DB) and view stats
// ---------------------------------------------------------------------------
function openProfile(tab = "stats") {
  if (!state.user) { signIn(); return; }
  renderProfileStats();
  els.profileNameInput.value = state.profile?.display_name || "";
  els.profileHint.textContent = "Saved to your wallet profile. Usernames are unique.";
  els.profileHint.classList.remove("error");
  selectProfileTab(tab);
  els.profileOverlay.classList.add("show");
  if (tab === "stats") els.profileNameInput.focus();
}

function renderProfileStats() {
  const p = state.profile || {};
  const wins = p.wins ?? 0;
  const losses = p.losses ?? 0;
  const total = wins + losses;
  els.profileWins.textContent = wins;
  els.profileLosses.textContent = losses;
  els.profileWinRate.textContent = total ? `${Math.round((wins / total) * 100)}%` : "—";
  els.profileGames.textContent = p.games_played ?? 0;
  els.profileStreak.textContent = p.win_streak ?? 0;
  els.profileBest.textContent = p.best_streak ?? 0;

  // Level + progress to next level (triangular curve: L reached at 50*(L-1)*L).
  const points = p.points ?? 0;
  const level = p.level ?? levelForPoints(points);
  const floorPts = cumPointsForLevel(level);
  const nextPts = cumPointsForLevel(level + 1);
  const span = Math.max(1, nextPts - floorPts);
  const into = Math.max(0, points - floorPts);
  els.profileLevel.textContent = level;
  els.profilePoints.textContent = points;
  if (level >= 30) {
    els.profileLevelFill.style.width = "100%";
    els.profileLevelNext.textContent = "MAX LEVEL";
  } else {
    els.profileLevelFill.style.width = `${Math.min(100, (into / span) * 100)}%`;
    els.profileLevelNext.textContent = `${into} / ${span} to level ${level + 1}`;
  }
}

// Mirrors public.level_for_points(): level L is reached at 50*(L-1)*L points.
function levelForPoints(p) {
  return Math.min(30, Math.max(1, Math.floor((1 + Math.sqrt(1 + 0.08 * Math.max(0, p))) / 2)));
}
function cumPointsForLevel(level) {
  return 50 * (level - 1) * level;
}
// The local player's current level, straight from their profile (falling back
// to a points-derived value), for the name tag shown above their fighter.
function localLevel() {
  return state.profile?.level ?? levelForPoints(state.profile?.points ?? 0);
}

// Match history (portfolio): the matches this wallet played, newest first.
async function loadHistory() {
  if (!state.user) return;
  els.pfWins.textContent = `${state.profile?.wins ?? 0} W`;
  els.pfLosses.textContent = `${state.profile?.losses ?? 0} L`;
  els.historyList.innerHTML = '<div class="history-empty">Loading…</div>';
  const { data, error } = await supabase
    .from("match_players")
    .select("joined_at, matches(id, match_no, status, max_players, winner_user_id, ended_at)")
    .eq("user_id", state.user.id)
    .order("joined_at", { ascending: false })
    .limit(25);
  if (error) {
    console.error(error);
    els.historyList.innerHTML = '<div class="history-empty">Could not load history.</div>';
    return;
  }
  const rows = (data || [])
    .map((r) => r.matches)
    .filter((m) => m && (m.status === "finished" || m.status === "disputed"));
  if (!rows.length) {
    els.historyList.innerHTML = '<div class="history-empty">No matches played yet.</div>';
    return;
  }

  // Pull this player's payout records (tx + amount) so wins can link to the
  // on-chain transaction. Keyed by match_id; best-effort.
  const payoutByMatch = {};
  try {
    const { data: payouts } = await supabase
      .from("payouts")
      .select("match_id, payout_tx, amount_raw, decimals")
      .eq("winner_user_id", state.user.id);
    (payouts || []).forEach((p) => { payoutByMatch[p.match_id] = p; });
  } catch (e) { console.error("payouts fetch error:", e); }

  els.historyList.innerHTML = "";
  for (const m of rows) {
    const win = m.winner_user_id === state.user.id;
    const noContest = m.status === "disputed" || !m.winner_user_id;
    const row = document.createElement("div");
    row.className = "history-row " + (noContest ? "hr-void" : win ? "hr-win" : "hr-loss");
    const result = noContest ? "—" : win ? "WIN" : "LOSS";
    const when = m.ended_at ? new Date(m.ended_at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
    const label = m.match_no ? `#${m.match_no} · ${m.max_players}-player` : `${m.max_players}-player`;

    // Winner payout: show amount + a link to the on-chain transaction.
    const po = win ? payoutByMatch[m.id] : null;
    let payoutHtml = "";
    if (po?.payout_tx) {
      const amt = tokensFromRaw(po.amount_raw, po.decimals ?? 6);
      const amtStr = amt.toLocaleString(undefined, { maximumFractionDigits: 0 });
      payoutHtml =
        `<a class="hr-tx" href="${txExplorerUrl(po.payout_tx)}" target="_blank" rel="noopener noreferrer" title="View payout transaction">+${amtStr} ↗</a>`;
    }

    row.innerHTML =
      `<span class="hr-result">${result}</span>` +
      `<span class="hr-mode">${label}</span>` +
      payoutHtml +
      `<span class="hr-date">${when}</span>`;
    els.historyList.appendChild(row);
  }
}

async function saveProfile() {
  const name = els.profileNameInput.value.trim();
  if (name.length < 3 || name.length > 24) {
    els.profileHint.textContent = "Username must be 3–24 characters.";
    els.profileHint.classList.add("error");
    return;
  }
  els.profileSaveBtn.disabled = true;
  try {
    const { data, error } = await supabase.rpc("sync_my_profile", { p_display_name: name });
    if (error) throw error;
    state.profile = data;
    renderProfileStats();
    els.profileHint.textContent = "Saved.";
    els.profileHint.classList.remove("error");
    setStatus(recordSuffix(`Username set to ${state.profile.display_name}.`));
  } catch (error) {
    console.error(error);
    // Uniqueness is enforced server-side: sync_my_profile raises
    // 'username_taken' (or the unique index raises a duplicate-key error).
    const taken = /username_taken|duplicate key/i.test(error?.message || "");
    els.profileHint.textContent = taken
      ? "That username is already taken — try another."
      : error.message || "Could not save username.";
    els.profileHint.classList.add("error");
  } finally {
    els.profileSaveBtn.disabled = false;
  }
}

function recordSuffix(message) {
  if (!state.profile || (state.profile.wins == null && state.profile.losses == null)) return message;
  return `${message}  ·  Record ${state.profile.wins ?? 0}-${state.profile.losses ?? 0}`;
}

// "MATCH STARTING" transition: a fast spinning ring dimming the whole screen
// for 3 seconds while the arena is set up, then the match begins.
let matchStartTimer = null;
function runMatchStart(onDone, startAt = null) {
  const ov = els.matchStarting;
  cancelMatchStart();
  const count = els.matchStartCount;
  const deadline = startAt ?? (Date.now() + 3000);
  ov.classList.add("show");

  function tick() {
    const remaining = Math.ceil((deadline - Date.now()) / 1000);
    if (remaining <= 0) {
      clearInterval(matchStartTimer);
      matchStartTimer = null;
      ov.classList.remove("show");
      onDone?.();
      return;
    }
    if (count) count.textContent = String(remaining);
  }

  tick();
  // Poll at 200ms so we fire promptly when the deadline passes regardless of drift.
  matchStartTimer = setInterval(tick, 200);
}

function showGlhf() {
  const el = document.getElementById("glhfBanner");
  if (!el) return;
  el.classList.remove("glhf-pop", "glhf-fade");
  requestAnimationFrame(() => {
    el.classList.add("glhf-pop");
    setTimeout(() => {
      el.classList.remove("glhf-pop");
      el.classList.add("glhf-fade");
      setTimeout(() => el.classList.remove("glhf-fade"), 420);
    }, 1500);
  });
}

function cancelMatchStart() {
  clearInterval(matchStartTimer);
  matchStartTimer = null;
  els.matchStarting?.classList.remove("show");
}

function toggle(el, show) {
  if (el) el.classList.toggle("hidden", !show);
}

// Give a dynamically-built overlay proper modal-dialog semantics: dialog role,
// an accessible name, Escape-to-dismiss, a Tab focus trap so keyboard focus
// can't wander behind the modal, and focus restoration to whatever was focused
// before it opened. Returns a teardown fn to call from the dialog's close path.
function applyModalA11y(backdrop, box, { label, onDismiss }) {
  const prevFocus = document.activeElement;
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  if (label) box.setAttribute("aria-label", label);
  const focusables = () => [...box.querySelectorAll(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
  )].filter((el) => !el.disabled && el.offsetParent !== null);
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); onDismiss?.(); return; }
    if (e.key !== "Tab") return;
    const items = focusables();
    if (items.length === 0) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  backdrop.addEventListener("keydown", onKey);
  return () => {
    backdrop.removeEventListener("keydown", onKey);
    // Restore focus to the element that opened the dialog (if still around).
    if (prevFocus && typeof prevFocus.focus === "function" && document.contains(prevFocus)) {
      try { prevFocus.focus(); } catch (_) {}
    }
  };
}

// Non-blocking replacement for window.confirm() — returns a Promise<boolean>.
function confirmDialog(message) {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.style.cssText =
      "position:fixed;inset:0;background:rgba(0,0,0,.72);display:flex;align-items:center;" +
      "justify-content:center;z-index:9999;font-family:var(--font-body)";
    const box = document.createElement("div");
    box.style.cssText =
      "background:#160c0d;border:1px solid rgba(255,255,255,.18);border-radius:8px;" +
      "padding:28px 32px;max-width:380px;text-align:center;color:#f7efef;line-height:1.5";
    const msg = document.createElement("p");
    msg.style.cssText = "margin:0 0 20px;font-size:14px;";
    msg.textContent = message;
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:10px;justify-content:center;";
    const btnOk = document.createElement("button");
    btnOk.textContent = "Confirm";
    btnOk.style.cssText =
      "padding:8px 22px;background:#b80915;color:#000000;border:none;border-radius:5px;cursor:pointer;font-size:13px;";
    const btnCancel = document.createElement("button");
    btnCancel.textContent = "Stay";
    btnCancel.style.cssText =
      "padding:8px 22px;background:rgba(255,255,255,.12);color:#f7efef;border:1px solid rgba(255,255,255,.2);border-radius:5px;cursor:pointer;font-size:13px;";
    row.append(btnOk, btnCancel);
    box.append(msg, row);
    backdrop.appendChild(box);
    document.body.appendChild(backdrop);
    const teardown = applyModalA11y(backdrop, box, { label: message, onDismiss: () => close(false) });
    const close = (result) => { teardown(); document.body.removeChild(backdrop); resolve(result); };
    btnOk.addEventListener("click", () => close(true));
    btnCancel.addEventListener("click", () => close(false));
    btnCancel.focus();
  });
}

// Pop-up notification with a Retry button. Resolves true when the player
// clicks Retry, false when they dismiss it. Mirrors confirmDialog's styling so
// the whole app shares one modal look.
function retryDialog(title, message) {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.style.cssText =
      "position:fixed;inset:0;background:rgba(0,0,0,.72);display:flex;align-items:center;" +
      "justify-content:center;z-index:9999;font-family:var(--font-body)";
    const box = document.createElement("div");
    box.style.cssText =
      "background:#160c0d;border:1px solid rgba(255,255,255,.18);border-radius:8px;" +
      "padding:28px 32px;max-width:380px;text-align:center;color:#f7efef;line-height:1.5";
    const heading = document.createElement("h3");
    heading.style.cssText = "margin:0 0 12px;font-size:16px;";
    heading.textContent = title;
    const msg = document.createElement("p");
    msg.style.cssText = "margin:0 0 20px;font-size:14px;";
    msg.textContent = message;
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:10px;justify-content:center;";
    const btnRetry = document.createElement("button");
    btnRetry.textContent = "Retry";
    btnRetry.style.cssText =
      "padding:8px 22px;background:#b80915;color:#000000;border:none;border-radius:5px;cursor:pointer;font-size:13px;";
    const btnCancel = document.createElement("button");
    btnCancel.textContent = "Close";
    btnCancel.style.cssText =
      "padding:8px 22px;background:rgba(255,255,255,.12);color:#f7efef;border:1px solid rgba(255,255,255,.2);border-radius:5px;cursor:pointer;font-size:13px;";
    row.append(btnRetry, btnCancel);
    box.append(heading, msg, row);
    backdrop.appendChild(box);
    document.body.appendChild(backdrop);
    const teardown = applyModalA11y(backdrop, box, { label: title, onDismiss: () => close(false) });
    const close = (result) => { teardown(); document.body.removeChild(backdrop); resolve(result); };
    btnRetry.addEventListener("click", () => close(true));
    btnCancel.addEventListener("click", () => close(false));
    btnRetry.focus();
  });
}

function setStatus(message) {
  if (els.appStatus) els.appStatus.textContent = message;
  pushLog(message);
}

// Top-left log feed: shows the latest few status lines, each fading out.
function pushLog(message) {
  if (!els.logFeed || !message) return;
  const line = document.createElement("div");
  line.className = "log-line";
  line.textContent = message;
  els.logFeed.appendChild(line);
  while (els.logFeed.children.length > 4) els.logFeed.removeChild(els.logFeed.firstChild);
  setTimeout(() => {
    line.classList.add("fade");
    setTimeout(() => line.remove(), 600);
  }, 4200);
}
