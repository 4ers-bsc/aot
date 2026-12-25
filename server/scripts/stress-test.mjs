#!/usr/bin/env node
// Local Durable Object stress harness for gulag-match-server.
//
// Spins up a mock Supabase HTTP API, starts `wrangler dev` against it (unless
// --url is passed), then drives concurrent WebSocket bots that speak the same
// protocol as the browser client. No production database is contacted.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, ROOMS_PER_MODE, PLAYER_CAP } from "../../shared/sim/constants.js";

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_ORIGIN = "http://localhost:3000";
const SERVICE_ROLE = "stress-local-service-role";
const INPUT_HZ_MS = 50;
const PING_HZ_MS = 1000;
const SNAPSHOT_TARGET_MS = 50;
const STALL_MS = 100;
const EVENT_TYPES = ["shot", "hit", "swing", "dash", "grenade", "elim"];

function parseArgs(argv) {
  const out = {
    rooms2p: ROOMS_PER_MODE,
    rooms5p: ROOMS_PER_MODE,
    durationSec: 40,
    url: "",
    port: 8787,
    supabasePort: 0,
    matchDuration2p: 300,
    matchDuration5p: 420,
    connectTimeoutMs: 25000,
    help: false,
    json: false,
    noMock: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v == null) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--json") out.json = true;
    else if (a === "--no-mock") out.noMock = true;
    else if (a === "--rooms-2p") out.rooms2p = Number(next());
    else if (a === "--rooms-5p") out.rooms5p = Number(next());
    else if (a === "--duration") out.durationSec = Number(next());
    else if (a === "--url") out.url = String(next());
    else if (a === "--port") out.port = Number(next());
    else if (a === "--supabase-port") out.supabasePort = Number(next());
    else if (a === "--match-duration-2p") out.matchDuration2p = Number(next());
    else if (a === "--match-duration-5p") out.matchDuration5p = Number(next());
    else if (a === "--connect-timeout") out.connectTimeoutMs = Number(next()) * 1000;
    else throw new Error(`unknown argument: ${a}`);
  }
  for (const [k, v] of Object.entries({
    rooms2p: out.rooms2p, rooms5p: out.rooms5p, durationSec: out.durationSec,
    port: out.port, matchDuration2p: out.matchDuration2p, matchDuration5p: out.matchDuration5p,
  })) {
    if (!Number.isFinite(v) || v < 0) throw new Error(`invalid --${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  if (out.rooms2p + out.rooms5p < 1) throw new Error("need at least one room");
  return out;
}

function printHelp() {
  console.log(`Usage: node scripts/stress-test.mjs [options]

  --rooms-2p N              1v1 rooms (default ${ROOMS_PER_MODE})
  --rooms-5p N              5-player FFA rooms (default ${ROOMS_PER_MODE})
  --duration SEC            sustained load window after connect (default 40)
  --url URL                 connect to an already-running match server
  --port N                  local wrangler port (default 8787)
  --supabase-port N         mock Supabase port (default: ephemeral)
  --match-duration-2p SEC   matches.duration_seconds for 1v1 (default 300)
  --match-duration-5p SEC   matches.duration_seconds for FFA (default 420)
  --connect-timeout SEC     welcome wait (default 25)
  --no-mock                 do not start the mock Supabase (requires --url)
  --json                    print the metrics object as JSON
  --help                    show this message

Default load is ${ROOMS_PER_MODE}×2p + ${ROOMS_PER_MODE}×5p = ${PLAYER_CAP} bots.`);
}

function uuid() {
  return crypto.randomUUID();
}

function fakeJwt(userId) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: userId, role: "authenticated" })).toString("base64url");
  return `${header}.${payload}.stress`;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(samples) {
  const sorted = samples.filter((n) => Number.isFinite(n)).slice().sort((a, b) => a - b);
  if (!sorted.length) {
    return { n: 0, p50: null, p95: null, p99: null, max: null };
  }
  return {
    n: sorted.length,
    p50: roundMs(percentile(sorted, 50)),
    p95: roundMs(percentile(sorted, 95)),
    p99: roundMs(percentile(sorted, 99)),
    max: roundMs(sorted[sorted.length - 1]),
  };
}

function roundMs(n) {
  return n == null ? null : Math.round(n * 100) / 100;
}

function parseEq(raw) {
  const s = String(raw || "");
  return s.startsWith("eq.") ? s.slice(3) : s;
}

function parseInList(raw) {
  const s = String(raw || "");
  const m = s.match(/^in\.\((.*)\)$/);
  if (!m) return null;
  return m[1].split(",").map((x) => x.trim()).filter(Boolean);
}

function project(row, select) {
  if (!select || select === "*") return { ...row };
  const cols = select.split(",").map((s) => s.trim()).filter(Boolean);
  const out = {};
  for (const c of cols) out[c] = row[c];
  return out;
}

function json(res, status, body) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
  });
  res.end(raw);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function createMockSupabase() {
  const tokens = new Map(); // token -> userId
  const matches = new Map();
  const seats = new Map(); // matchId -> [{user_id, seat, display_name}]
  const profiles = new Map(); // userId -> { user_id, skin_id }
  const settlements = [];
  const requests = [];

  function seedRoom({ maxPlayers, durationSec, startedAt }) {
    const matchId = uuid();
    const roster = [];
    for (let seat = 1; seat <= maxPlayers; seat++) {
      const userId = uuid();
      const token = fakeJwt(userId);
      tokens.set(token, userId);
      const skin = ((seat - 1) % 4) + 1;
      profiles.set(userId, { user_id: userId, skin_id: skin });
      roster.push({
        user_id: userId,
        seat,
        display_name: `Bot ${maxPlayers}p-${seat}`,
        token,
        skin,
      });
    }
    matches.set(matchId, {
      id: matchId,
      status: "active",
      max_players: maxPlayers,
      duration_seconds: durationSec,
      started_at: startedAt,
    });
    seats.set(matchId, roster.map(({ user_id, seat, display_name }) => ({ user_id, seat, display_name })));
    return { matchId, maxPlayers, roster };
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      requests.push({ method: req.method, path: url.pathname, search: url.search });

      if (req.method === "GET" && url.pathname === "/health") {
        return json(res, 200, { ok: true, service: "mock-supabase" });
      }

      if (req.method === "GET" && url.pathname === "/auth/v1/user") {
        const auth = String(req.headers.authorization || "");
        const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
        const userId = tokens.get(token);
        if (!userId) return json(res, 401, { error: "invalid token" });
        return json(res, 200, { id: userId, role: "authenticated" });
      }

      if (req.method === "GET" && url.pathname === "/rest/v1/matches") {
        const select = url.searchParams.get("select") || "*";
        let rows = [...matches.values()];
        if (url.searchParams.has("id")) {
          const id = parseEq(url.searchParams.get("id"));
          rows = rows.filter((m) => m.id === id);
        }
        if (url.searchParams.has("status")) {
          const list = parseInList(url.searchParams.get("status"));
          if (list) rows = rows.filter((m) => list.includes(m.status));
          else rows = rows.filter((m) => m.status === parseEq(url.searchParams.get("status")));
        }
        if (url.searchParams.has("max_players")) {
          const n = Number(parseEq(url.searchParams.get("max_players")));
          rows = rows.filter((m) => m.max_players === n);
        }
        return json(res, 200, rows.map((r) => project(r, select)));
      }

      if (req.method === "GET" && url.pathname === "/rest/v1/match_players") {
        const select = url.searchParams.get("select") || "*";
        const matchId = parseEq(url.searchParams.get("match_id"));
        const rows = seats.get(matchId) || [];
        return json(res, 200, rows.map((r) => project(r, select)));
      }

      if (req.method === "GET" && url.pathname === "/rest/v1/profiles") {
        const select = url.searchParams.get("select") || "*";
        const ids = parseInList(url.searchParams.get("user_id")) || [];
        const rows = ids.map((id) => profiles.get(id)).filter(Boolean);
        return json(res, 200, rows.map((r) => project(r, select)));
      }

      if (req.method === "POST" && url.pathname === "/rest/v1/rpc/settle_authoritative_match") {
        const raw = await readBody(req);
        let body = {};
        try { body = JSON.parse(raw || "{}"); } catch (_) {
          return json(res, 400, { error: "invalid json" });
        }
        const matchId = body.p_match_id;
        const match = matches.get(matchId);
        if (!match) return json(res, 404, { error: "match not found" });
        const record = {
          match_id: matchId,
          winner_id: body.p_winner_id,
          summary: body.p_summary || null,
          settled_at: new Date().toISOString(),
        };
        settlements.push(record);
        match.status = "finished";
        return json(res, 200, { ok: true, ...record });
      }

      json(res, 404, { error: "not found", path: url.pathname });
    } catch (err) {
      json(res, 500, { error: String(err?.message || err) });
    }
  });

  return {
    server,
    tokens,
    matches,
    settlements,
    requests,
    seedRoom,
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          const addr = server.address();
          resolve(typeof addr === "object" && addr ? addr.port : port);
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function wranglerBin() {
  return join(SERVER_ROOT, "node_modules", ".bin", "wrangler");
}

async function waitForHttp(url, timeoutMs, label) {
  const start = Date.now();
  let lastErr = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = String(err?.message || err);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${label} did not become ready: ${lastErr}`);
}

function startWrangler({ port, envFile, persistDir, logChunks }) {
  const bin = wranglerBin();
  const child = spawn(bin, [
    "dev",
    "--local",
    "--ip", "127.0.0.1",
    "--port", String(port),
    "--persist-to", persistDir,
    "--env-file", envFile,
    "--show-interactive-dev-session", "false",
    "--log-level", "info",
  ], {
    cwd: SERVER_ROOT,
    env: {
      ...process.env,
      CI: "1",
      WRANGLER_SEND_METRICS: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const onData = (buf) => {
    const text = buf.toString("utf8");
    logChunks.push(text);
    if (logChunks.join("").length > 200_000) logChunks.splice(0, logChunks.length - 20);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  return child;
}

function stopChild(child) {
  if (!child || child.killed || child.exitCode != null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch (_) {}
    }, 4000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try { child.kill("SIGTERM"); } catch (_) { resolve(); }
  });
}

function wsUrl(base, matchId) {
  const root = String(base || "").replace(/\/$/, "");
  const u = new URL(root.includes("://") ? root : `http://${root}`);
  if (u.protocol === "https:") u.protocol = "wss:";
  if (u.protocol === "http:") u.protocol = "ws:";
  u.pathname = `/room/${matchId}`;
  u.search = "";
  return u.toString();
}

function createBot({ url, matchId, token, userId, seat, connectTimeoutMs }) {
  const stats = {
    userId,
    matchId,
    seat,
    welcomed: false,
    protocolOk: false,
    connectMs: null,
    rtts: [],
    snapshotIntervals: [],
    inputsSent: 0,
    snapshotsReceived: 0,
    events: Object.fromEntries(EVENT_TYPES.map((t) => [t, 0])),
    unexpectedDisconnects: 0,
    errors: [],
    matchResult: null,
    closed: false,
  };

  let ws = null;
  let seq = 0;
  let lastIntent = null;
  let inputTimer = null;
  let pingTimer = null;
  let lastSnapAt = null;
  let matchEnded = false;
  let intentionalClose = false;
  let welcomeWait = null;
  const pendingPings = new Map();
  const connectStarted = performance.now();
  let lastPlayers = [];

  function noteError(msg) {
    stats.errors.push(msg);
  }

  function send(obj) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      noteError(`send failed: ${err?.message || err}`);
      return false;
    }
  }

  function pickTarget() {
    let best = null;
    let bestD = Infinity;
    const me = lastPlayers.find((p) => p.id === userId);
    for (const p of lastPlayers) {
      if (!p || p.id === userId || p.dead) continue;
      const d = me ? Math.hypot(p.x - me.x, p.z - me.z) : 0;
      if (d < bestD) { bestD = d; best = p; }
    }
    return { me, target: best };
  }

  function nextIntent() {
    const t = performance.now() / 1000;
    const { me, target } = pickTarget();
    const slot = 1 + (Math.floor(t / 1.6 + seat) % 4);
    let moveX = Math.sin(t * 0.7 + seat);
    let moveZ = Math.cos(t * 0.9 + seat * 1.3);
    let aimX = me?.x ?? 0;
    let aimZ = me?.z ?? 0;
    if (target && me) {
      const dx = target.x - me.x;
      const dz = target.z - me.z;
      const len = Math.hypot(dx, dz) || 1;
      moveX = dx / len;
      moveZ = dz / len;
      aimX = target.x;
      aimZ = target.z;
    }
    const mag = Math.hypot(moveX, moveZ) || 1;
    moveX /= mag;
    moveZ /= mag;
    const phase = t % 3.2;
    let attack = false;
    if (slot === 3) attack = (Math.floor(t * 20) % 18) < 3;
    else if (slot === 4) attack = phase < 0.7;
    else if (slot === 1) attack = (Math.floor(t * 20) % 70) < 2;
    const dash = slot === 2 && (Math.floor(t * 20 + seat) % 70) === 0;
    return { moveX, moveZ, aimX, aimZ, slot, attack, dash };
  }

  function flushIntent() {
    lastIntent = nextIntent();
    seq += 1;
    if (send({ type: "input", seq, ...lastIntent })) stats.inputsSent += 1;
  }

  function startLoops() {
    stopLoops();
    inputTimer = setInterval(flushIntent, INPUT_HZ_MS);
    const ping = () => {
      const t = performance.now();
      pendingPings.set(t, t);
      send({ type: "ping", t });
    };
    ping();
    pingTimer = setInterval(ping, PING_HZ_MS);
  }

  function stopLoops() {
    if (inputTimer) { clearInterval(inputTimer); inputTimer = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  }

  function onSnapshot(snap, at) {
    stats.snapshotsReceived += 1;
    if (Array.isArray(snap?.players)) lastPlayers = snap.players;
    if (snap?.ended) matchEnded = true;
    if (lastSnapAt != null && !matchEnded) stats.snapshotIntervals.push(at - lastSnapAt);
    lastSnapAt = at;
  }

  function countEvents(events) {
    if (!Array.isArray(events)) return;
    for (const ev of events) {
      const t = ev?.type;
      if (t && stats.events[t] != null) stats.events[t] += 1;
    }
  }

  const welcomePromise = new Promise((resolve, reject) => {
    welcomeWait = { resolve, reject };
  });
  const timer = setTimeout(() => {
    welcomeWait?.reject(new Error("welcome timeout"));
  }, connectTimeoutMs);

  try {
    ws = new WebSocket(wsUrl(url, matchId), {
      protocols: [`token.${token}`],
      headers: { Origin: TEST_ORIGIN },
    });
  } catch (err) {
    clearTimeout(timer);
    noteError(`websocket construct failed: ${err?.message || err}`);
    return {
      stats,
      welcomePromise: Promise.reject(err),
      close() {},
    };
  }

  ws.addEventListener("open", () => {
    startLoops();
  });
  ws.addEventListener("message", (evt) => {
    let msg;
    try { msg = JSON.parse(typeof evt.data === "string" ? evt.data : String(evt.data)); }
    catch (_) { noteError("invalid json from server"); return; }
    const now = performance.now();
    if (msg.type === "pong") {
      const t0 = pendingPings.get(msg.t);
      if (t0 != null) {
        pendingPings.delete(msg.t);
        stats.rtts.push(now - t0);
      }
      return;
    }
    if (msg.type === "welcome") {
      stats.welcomed = true;
      stats.connectMs = now - connectStarted;
      stats.protocolOk = msg.protocolVersion === PROTOCOL_VERSION;
      if (!stats.protocolOk) {
        noteError(`protocol mismatch client=${PROTOCOL_VERSION} server=${msg.protocolVersion ?? "missing"}`);
      }
      onSnapshot(msg.snapshot || msg, now);
      countEvents(msg.events);
      clearTimeout(timer);
      welcomeWait?.resolve();
      welcomeWait = null;
      return;
    }
    if (msg.type === "snapshot") {
      onSnapshot(msg.snapshot || msg, now);
      countEvents(msg.events || msg.snapshot?.events);
      return;
    }
    if (msg.type === "event") {
      countEvents([msg.event]);
      return;
    }
    if (msg.type === "match_result") {
      stats.matchResult = msg;
      matchEnded = true;
    }
  });
  ws.addEventListener("error", () => {
    noteError("websocket error");
  });
  ws.addEventListener("close", (evt) => {
    stats.closed = true;
    stopLoops();
    if (!intentionalClose) {
      stats.unexpectedDisconnects += 1;
      if (!stats.welcomed) {
        clearTimeout(timer);
        welcomeWait?.reject(new Error(`closed before welcome (${evt.code} ${evt.reason || ""})`.trim()));
        welcomeWait = null;
      }
    }
  });

  return {
    stats,
    welcomePromise,
    close() {
      intentionalClose = true;
      stopLoops();
      try { ws?.close(); } catch (_) {}
    },
  };
}

function aggregate(bots, extra) {
  const connect = [];
  const rtts = [];
  const intervals = [];
  const events = Object.fromEntries(EVENT_TYPES.map((t) => [t, 0]));
  let inputsSent = 0;
  let snapshotsReceived = 0;
  let unexpectedDisconnects = 0;
  let errors = 0;
  let welcomed = 0;
  let protocolMismatches = 0;
  const errorSamples = [];
  const settledMatchIds = new Set();

  for (const bot of bots) {
    const s = bot.stats;
    if (s.welcomed) welcomed += 1;
    if (s.connectMs != null) connect.push(s.connectMs);
    rtts.push(...s.rtts);
    intervals.push(...s.snapshotIntervals);
    inputsSent += s.inputsSent;
    snapshotsReceived += s.snapshotsReceived;
    unexpectedDisconnects += s.unexpectedDisconnects;
    errors += s.errors.length;
    if (!s.protocolOk && s.welcomed) protocolMismatches += 1;
    for (const t of EVENT_TYPES) events[t] += s.events[t];
    for (const e of s.errors) {
      if (errorSamples.length < 12) errorSamples.push(`${s.userId.slice(0, 8)}: ${e}`);
    }
    if (s.matchResult?.settled && !s.matchResult?.error) settledMatchIds.add(s.matchId);
  }

  const stallCount = intervals.filter((n) => n > STALL_MS).length;
  return {
    ...extra,
    welcomed,
    protocolVersion: PROTOCOL_VERSION,
    protocolMismatches,
    connectMs: summarize(connect),
    pingRttMs: summarize(rtts),
    snapshotIntervalMs: {
      ...summarize(intervals),
      targetMs: SNAPSHOT_TARGET_MS,
      stallOver100Ms: stallCount,
      stallPct: intervals.length ? Math.round((stallCount / intervals.length) * 10000) / 100 : 0,
    },
    inputsSent,
    snapshotsReceived,
    events,
    eventsTotal: EVENT_TYPES.reduce((n, t) => n + events[t], 0),
    unexpectedDisconnects,
    errors,
    errorSamples,
    matchesSettledFromClients: settledMatchIds.size,
  };
}

function fmt(n, suffix = "") {
  return n == null ? "n/a" : `${n}${suffix}`;
}

function printTable(m) {
  const rows = [
    ["rooms 2p / 5p / total", `${m.rooms2p} / ${m.rooms5p} / ${m.rooms}`],
    ["players", String(m.players)],
    ["connect successes", `${m.welcomed} / ${m.players}`],
    ["load duration (s)", String(m.durationSec)],
    ["wall time (s)", String(m.wallSec)],
    ["connect p50 / p95 / p99 / max (ms)", `${fmt(m.connectMs.p50)} / ${fmt(m.connectMs.p95)} / ${fmt(m.connectMs.p99)} / ${fmt(m.connectMs.max)}`],
    ["ping RTT p50 / p95 / p99 / max (ms)", `${fmt(m.pingRttMs.p50)} / ${fmt(m.pingRttMs.p95)} / ${fmt(m.pingRttMs.p99)} / ${fmt(m.pingRttMs.max)}`],
    ["snapshot interval p50 / p95 / p99 / max (ms)", `${fmt(m.snapshotIntervalMs.p50)} / ${fmt(m.snapshotIntervalMs.p95)} / ${fmt(m.snapshotIntervalMs.p99)} / ${fmt(m.snapshotIntervalMs.max)}`],
    ["snapshot target / >100ms stalls", `${m.snapshotIntervalMs.targetMs} ms / ${m.snapshotIntervalMs.stallOver100Ms} (${m.snapshotIntervalMs.stallPct}%)`],
    ["inputs sent", String(m.inputsSent)],
    ["snapshots received", String(m.snapshotsReceived)],
    ["events shot/hit/swing/dash/grenade/elim", `${m.events.shot}/${m.events.hit}/${m.events.swing}/${m.events.dash}/${m.events.grenade}/${m.events.elim}`],
    ["events total", String(m.eventsTotal)],
    ["unexpected disconnects", String(m.unexpectedDisconnects)],
    ["errors", String(m.errors)],
    ["protocol mismatches", String(m.protocolMismatches)],
    ["matches settled (mock)", String(m.matchesSettled)],
    ["matches settled (client match_result)", String(m.matchesSettledFromClients)],
  ];
  const width = Math.max(...rows.map((r) => r[0].length));
  console.log("\n=== gulag-match-server stress results ===");
  for (const [k, v] of rows) console.log(`${k.padEnd(width)}  ${v}`);
  if (m.errorSamples.length) {
    console.log("error samples:");
    for (const e of m.errorSamples) console.log(`  - ${e}`);
  }
  if (m.notes?.length) {
    console.log("notes:");
    for (const n of m.notes) console.log(`  - ${n}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.noMock && !opts.url) throw new Error("--no-mock requires --url");

  const rooms = [];
  const players = opts.rooms2p * 2 + opts.rooms5p * 5;
  const notes = [];
  const cleanup = [];
  const wranglerLogs = [];
  let mock = null;
  let wrangler = null;
  let persistDir = null;
  let envFile = null;
  const bots = [];
  const wallStart = Date.now();

  const shutdown = async () => {
    for (const bot of bots) bot.close();
    if (wrangler) await stopChild(wrangler);
    if (mock) await mock.close();
    for (const fn of cleanup) {
      try { await fn(); } catch (_) {}
    }
  };

  process.on("SIGINT", () => { shutdown().finally(() => process.exit(130)); });
  process.on("SIGTERM", () => { shutdown().finally(() => process.exit(143)); });

  try {
    if (!opts.noMock) {
      mock = createMockSupabase();
      const sbPort = await mock.listen(opts.supabasePort);
      const supabaseUrl = `http://127.0.0.1:${sbPort}`;
      console.log(`mock supabase  ${supabaseUrl}`);
      await waitForHttp(`${supabaseUrl}/health`, 5000, "mock supabase");
    }

    let serverUrl = opts.url;
    if (!serverUrl) {
      persistDir = await mkdtemp(join(tmpdir(), "gulag-do-"));
      const envDir = await mkdtemp(join(tmpdir(), "gulag-env-"));
      envFile = join(envDir, ".env");
      const supabaseUrl = `http://127.0.0.1:${mock.server.address().port}`;
      await writeFile(envFile, [
        `SUPABASE_URL=${supabaseUrl}`,
        `SUPABASE_SERVICE_ROLE_KEY=${SERVICE_ROLE}`,
        `ALLOWED_ORIGINS=${TEST_ORIGIN},http://127.0.0.1:${opts.port}`,
        "ALLOW_QUERY_TOKEN=false",
        "",
      ].join("\n"));
      cleanup.push(() => rm(persistDir, { recursive: true, force: true }));
      cleanup.push(() => rm(envDir, { recursive: true, force: true }));

      wrangler = startWrangler({
        port: opts.port,
        envFile,
        persistDir,
        logChunks: wranglerLogs,
      });
      wrangler.on("exit", (code, signal) => {
        if (code && code !== 0) notes.push(`wrangler exited code=${code} signal=${signal || ""}`.trim());
      });
      serverUrl = `http://127.0.0.1:${opts.port}`;
      console.log(`starting wrangler  ${serverUrl}`);
      try {
        await waitForHttp(`${serverUrl}/health`, 45000, "wrangler");
      } catch (err) {
        console.error(wranglerLogs.join(""));
        throw err;
      }
      console.log("wrangler ready");
    } else {
      serverUrl = serverUrl.replace(/\/$/, "");
      console.log(`using match server  ${serverUrl}`);
    }

    if (!mock) {
      throw new Error("bot roster lives in the mock Supabase; omit --no-mock or seed matches yourself");
    }
    const startedAt = new Date().toISOString();
    for (let i = 0; i < opts.rooms2p; i++) {
      rooms.push(mock.seedRoom({ maxPlayers: 2, durationSec: opts.matchDuration2p, startedAt }));
    }
    for (let i = 0; i < opts.rooms5p; i++) {
      rooms.push(mock.seedRoom({ maxPlayers: 5, durationSec: opts.matchDuration5p, startedAt }));
    }

    console.log(`connecting ${players} bots across ${rooms.length} rooms`);
    const connectAll = [];
    for (const room of rooms) {
      for (const seat of room.roster) {
        const bot = createBot({
          url: serverUrl,
          matchId: room.matchId,
          token: seat.token,
          userId: seat.user_id,
          seat: seat.seat,
          connectTimeoutMs: opts.connectTimeoutMs,
        });
        bots.push(bot);
        connectAll.push(bot.welcomePromise.catch((err) => {
          bot.stats.errors.push(String(err?.message || err));
        }));
      }
    }

    await Promise.all(connectAll);
    const welcomed = bots.filter((b) => b.stats.welcomed).length;
    console.log(`welcomed ${welcomed}/${players}; holding load for ${opts.durationSec}s`);
    if (welcomed < players) notes.push(`${players - welcomed} bots failed to receive welcome`);

    await new Promise((r) => setTimeout(r, opts.durationSec * 1000));

    // Give in-flight settlements a brief window to land.
    await new Promise((r) => setTimeout(r, 1500));

    for (const bot of bots) bot.close();
    await new Promise((r) => setTimeout(r, 250));

    const metrics = aggregate(bots, {
      rooms2p: opts.rooms2p,
      rooms5p: opts.rooms5p,
      rooms: rooms.length,
      players,
      durationSec: opts.durationSec,
      wallSec: Math.round((Date.now() - wallStart) / 100) / 10,
      serverUrl,
      matchesSettled: mock ? mock.settlements.length : 0,
      mockRequests: mock ? mock.requests.length : 0,
      notes,
    });

    if (metrics.snapshotIntervalMs.p95 != null && metrics.snapshotIntervalMs.p95 > 80) {
      notes.push(`snapshot p95 ${metrics.snapshotIntervalMs.p95} ms is above the 50 ms tick`);
    }
    if (metrics.unexpectedDisconnects) {
      notes.push(`${metrics.unexpectedDisconnects} unexpected disconnects`);
    }
    if (wranglerLogs.some((s) => /error|exception|ECONNREFUSED/i.test(s))) {
      notes.push("wrangler logs contain error-like lines; inspect stderr if results look off");
    }

    printTable(metrics);
    if (opts.json) console.log(JSON.stringify(metrics, null, 2));

    const failed = metrics.welcomed < metrics.players || metrics.protocolMismatches > 0;
    await shutdown();
    process.exit(failed ? 1 : 0);
  } catch (err) {
    console.error(err?.stack || err);
    if (wranglerLogs.length) console.error(wranglerLogs.join("").slice(-4000));
    await shutdown();
    process.exit(1);
  }
}

main();
