// WebSocket client for the authoritative Cloudflare Durable Object room.
// Used only when VITE_GAME_SERVER_URL is set. Fallback / demo never import-call
// this path.

const INPUT_HZ_MS = 50;
const HEARTBEAT_MS = 5000;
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

export function createRoomClient({ url, matchId, getToken, onSnapshot, onEvent, onMatchResult, onStatus }) {
  let ws = null;
  let closed = false;
  let reconnects = 0;
  let inputTimer = null;
  let beatTimer = null;
  let seq = 0;
  let lastIntent = null;
  let connected = false;

  function emitStatus(s) { try { onStatus?.(s); } catch (_) {} }

  function send(obj) {
    if (!ws || ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(obj)); } catch (_) {}
  }

  function startLoops() {
    stopLoops();
    inputTimer = setInterval(() => {
      if (!lastIntent) return;
      seq += 1;
      send({ type: "input", seq, ...lastIntent });
    }, INPUT_HZ_MS);
    beatTimer = setInterval(() => send({ type: "ping", t: Date.now() }), HEARTBEAT_MS);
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
      if (msg.type === "snapshot" || msg.type === "welcome") {
        onSnapshot?.(msg.snapshot || msg);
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
    isConnected() { return connected; },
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
