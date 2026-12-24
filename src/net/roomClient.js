// WebSocket client for the authoritative Cloudflare Durable Object room.
// Used only when VITE_GAME_SERVER_URL is set. Fallback / demo never import-call
// this path.

import { PROTOCOL_VERSION } from "../../shared/sim/constants.js";

const INPUT_HZ_MS = 50;
const RECONNECT_MS = 800;
const MAX_RECONNECTS = 12;

function wsUrl(base, matchId, token) {
  const root = String(base || "").replace(/\/$/, "");
  const u = new URL(root.includes("://") ? root : `wss://${root}`);
  if (u.protocol === "https:") u.protocol = "wss:";
  if (u.protocol === "http:") u.protocol = "ws:";
  u.pathname = `/room/${matchId}`;
  // The session token travels in the WebSocket subprotocol, not the URL, so it
  // is not written to request logs.
  return u.toString();
}

// Subprotocol values must be RFC 6455 tokens; JWTs (base64url + dots) qualify.
export function tokenProtocol(token) {
  return `token.${token}`;
}

function emitBundledEvents(msg, onEvent) {
  const events = Array.isArray(msg?.events)
    ? msg.events
    : (Array.isArray(msg?.snapshot?.events) ? msg.snapshot.events : null);
  if (!events || !onEvent) return;
  for (const ev of events) {
    try { onEvent(ev); } catch (_) {}
  }
}

export function createRoomClient({
  url, matchId, getToken, getIntent, onSnapshot, onEvent, onMatchResult, onStatus, onIntentSent, onProtocolMismatch,
}) {
  let ws = null;
  let closed = false;
  let reconnects = 0;
  let inputTimer = null;
  let beatTimer = null;
  let seq = 0;
  let lastIntent = null;
  let connected = false;
  let rttMs = null;
  const pendingPings = new Map();

  function emitStatus(s) { try { onStatus?.(s); } catch (_) {} }

  function send(obj) {
    if (!ws || ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(obj)); } catch (_) {}
  }

  function currentIntent() {
    if (typeof getIntent === "function") {
      try {
        const intent = getIntent();
        if (intent) lastIntent = intent;
      } catch (_) {}
    }
    return lastIntent;
  }

  function flushIntent() {
    const intent = currentIntent();
    if (!intent) return;
    seq += 1;
    const payload = { ...intent };
    send({ type: "input", seq, ...payload });
    try { onIntentSent?.(payload, performance.now(), seq); } catch (_) {}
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
    beatTimer = setInterval(ping, 1000);
  }

  function stopLoops() {
    if (inputTimer) { clearInterval(inputTimer); inputTimer = null; }
    if (beatTimer) { clearInterval(beatTimer); beatTimer = null; }
  }

  async function connect() {
    if (closed) return;
    const token = await getToken?.();
    if (!token) {
      emitStatus("missing auth token");
      return;
    }
    emitStatus("connecting");
    try {
      ws = new WebSocket(wsUrl(url, matchId, token), [tokenProtocol(token)]);
    } catch (err) {
      scheduleReconnect();
      return;
    }
    ws.addEventListener("open", () => {
      connected = true;
      reconnects = 0;
      emitStatus("connected");
      startLoops();
    });
    ws.addEventListener("message", (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch (_) { return; }
      if (msg.type === "pong") {
        const t0 = pendingPings.get(msg.t);
        if (t0 != null) {
          pendingPings.delete(msg.t);
          const sample = performance.now() - t0;
          // Smoothed round trip to the match server, used for reconciliation.
          rttMs = rttMs == null ? sample : rttMs * 0.7 + sample * 0.3;
        }
        return;
      }
      if (msg.type === "welcome") {
        const serverVer = msg.protocolVersion;
        if (serverVer !== PROTOCOL_VERSION) {
          console.warn(
            `[gulag] match protocol mismatch: client=${PROTOCOL_VERSION} server=${serverVer ?? "missing"}. Reload to pick up the latest client.`,
          );
          try { onProtocolMismatch?.({ client: PROTOCOL_VERSION, server: serverVer ?? null }); } catch (_) {}
        }
        onSnapshot?.(msg.snapshot || msg);
        emitBundledEvents(msg, onEvent);
      } else if (msg.type === "snapshot") {
        onSnapshot?.(msg.snapshot || msg);
        emitBundledEvents(msg, onEvent);
      } else if (msg.type === "event") {
        onEvent?.(msg.event);
      } else if (msg.type === "match_result") {
        onMatchResult?.(msg);
      }
    });
    ws.addEventListener("close", () => {
      connected = false;
      stopLoops();
      if (!closed) scheduleReconnect();
    });
    ws.addEventListener("error", () => {
      try { ws.close(); } catch (_) {}
    });
  }

  function scheduleReconnect() {
    if (closed) return;
    if (reconnects >= MAX_RECONNECTS) {
      emitStatus("disconnected");
      return;
    }
    reconnects += 1;
    emitStatus("reconnecting");
    setTimeout(() => connect().catch(() => {}), RECONNECT_MS * Math.min(reconnects, 5));
  }

  connect().catch(() => {});

  return {
    setIntent(intent) { lastIntent = intent; },
    flushIntent,
    isConnected() { return connected; },
    getRtt() { return rttMs; },
    close() {
      closed = true;
      stopLoops();
      try { ws?.close(); } catch (_) {}
      ws = null;
    },
  };
}

export function gameServerUrl() {
  return (typeof import.meta !== "undefined" && import.meta.env?.VITE_GAME_SERVER_URL?.trim()) || "";
}

export { PROTOCOL_VERSION };
