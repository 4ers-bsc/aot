import { MatchRoom } from "./MatchRoom.js";
import { assertMaxPlayers, roomsAtCapacity, ROOMS_PER_MODE } from "../../shared/sim/rooms.js";
import { sanitizeSkin } from "../../shared/sim/engine.js";

export { MatchRoom };

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function parseOrigins(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function originAllowed(request, env) {
  const allowed = parseOrigins(env.ALLOWED_ORIGINS);
  if (!allowed.length) return true;
  const origin = request.headers.get("Origin") || "";
  return allowed.includes(origin);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = parseOrigins(env.ALLOWED_ORIGINS);
  const allow = !allowed.length || allowed.includes(origin) ? (origin || "*") : allowed[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
  };
}

// Token sources, in order: Authorization header (non-browser clients), the
// `token.<jwt>` WebSocket subprotocol (browser clients — keeps the JWT out of
// the URL, which ends up in logs), and, only while ALLOW_QUERY_TOKEN is not
// "false", the legacy `?token=` query parameter for cached older clients.
function offeredProtocols(request) {
  return String(request.headers.get("Sec-WebSocket-Protocol") || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
}

function bearerToken(request, url, env) {
  const header = request.headers.get("Authorization") || "";
  if (header.toLowerCase().startsWith("bearer ")) return { token: header.slice(7).trim(), protocol: null };
  const tokenPart = offeredProtocols(request).find((p) => p.startsWith("token."));
  if (tokenPart) return { token: tokenPart.slice("token.".length), protocol: tokenPart };
  const q = url.searchParams.get("token");
  if (q && String(env?.ALLOW_QUERY_TOKEN ?? "true").toLowerCase() !== "false") {
    return { token: q.trim(), protocol: null };
  }
  return { token: "", protocol: null };
}

async function supabaseGet(env, path) {
  const url = `${env.SUPABASE_URL.replace(/\/$/, "")}${path}`;
  const res = await fetch(url, {
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`supabase ${res.status}: ${text}`);
  }
  return res.json();
}

async function verifyUser(env, token) {
  const res = await fetch(`${env.SUPABASE_URL.replace(/\/$/, "")}/auth/v1/user`, {
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    },
  });
  if (!res.ok) return null;
  return res.json();
}

async function countOpenRooms(env, maxPlayers, chain) {
  // Room caps are 20 per mode per payment chain. Counting both chains together
  // would reject a valid room once Solana and X Layer together exceed 20.
  const chainFilter = chain ? `&chain=eq.${encodeURIComponent(chain)}` : "";
  const rows = await supabaseGet(
    env,
    `/rest/v1/matches?select=id&status=in.(waiting,active)&max_players=eq.${maxPlayers}${chainFilter}`
  );
  return Array.isArray(rows) ? rows.length : 0;
}

// match_players.user_id references auth.users, not profiles, so a PostgREST
// embed from the seat row cannot join skin_id. Look profiles up by user_id
// with the service role (clients cannot read other players' skins under RLS).
async function attachProfileSkins(env, seats) {
  const rows = Array.isArray(seats) ? seats : [];
  const ids = [...new Set(rows.map((s) => s?.user_id).filter(Boolean))];
  if (!ids.length) return rows.map((s) => ({ ...s, skin: 1 }));
  const profiles = await supabaseGet(
    env,
    `/rest/v1/profiles?user_id=in.(${ids.join(",")})&select=user_id,skin_id`
  );
  const byUser = new Map();
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (p?.user_id) byUser.set(p.user_id, p.skin_id);
  }
  return rows.map((s) => ({
    ...s,
    skin: sanitizeSkin(byUser.has(s.user_id) ? byUser.get(s.user_id) : 1),
  }));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, service: "gulag-match-server" }, 200, corsHeaders(request, env));
    }

    const roomMatch = url.pathname.match(/^\/room\/([0-9a-fA-F-]{36})$/);
    if (roomMatch && request.method === "GET") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return json({ ok: false, error: "expected websocket upgrade" }, 426, corsHeaders(request, env));
      }
      if (!originAllowed(request, env)) {
        return json({ ok: false, error: "origin not allowed" }, 403);
      }
      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
        return json({ ok: false, error: "server misconfigured" }, 500);
      }

      const matchId = roomMatch[1];
      const { token, protocol } = bearerToken(request, url, env);
      if (!token) return json({ ok: false, error: "missing token" }, 401);

      const user = await verifyUser(env, token);
      if (!user?.id) return json({ ok: false, error: "invalid token" }, 401);

      let matches;
      let seats;
      try {
        matches = await supabaseGet(
          env,
          `/rest/v1/matches?id=eq.${matchId}&select=id,status,max_players,duration_seconds,started_at,chain`
        );
        seats = await supabaseGet(
          env,
          `/rest/v1/match_players?match_id=eq.${matchId}&select=user_id,seat,display_name`
        );
        seats = await attachProfileSkins(env, seats);
      } catch (err) {
        return json({ ok: false, error: "match lookup failed" }, 502);
      }

      const match = Array.isArray(matches) ? matches[0] : null;
      if (!match) return json({ ok: false, error: "match not found" }, 404);

      let maxPlayers;
      try {
        maxPlayers = assertMaxPlayers(match.max_players);
      } catch (_) {
        return json({ ok: false, error: "max_players must be 2 or 5" }, 400);
      }

      const seat = (seats || []).find((s) => s.user_id === user.id);
      if (!seat) return json({ ok: false, error: "not a participant" }, 403);
      // Only running matches get a room. A `waiting` lobby is not full yet;
      // connecting early let a single seated player be crowned on tick one.
      if (match.status !== "active") {
        return json({ ok: false, error: "match is not open" }, 409);
      }

      try {
        const openRooms = await countOpenRooms(env, maxPlayers, match.chain || "solana");
        // The current match is already one of the open rooms. Reject only when
        // the mode is over the 20-room cap (defense in depth behind SQL).
        if (openRooms > ROOMS_PER_MODE) {
          return json({ ok: false, error: `all ${ROOMS_PER_MODE} ${maxPlayers}-player rooms are full` }, 409);
        }
      } catch (_) { /* SQL remains authoritative if the count probe fails */ }

      const id = env.MATCH_ROOM.idFromName(matchId);
      const stub = env.MATCH_ROOM.get(id);
      const headers = new Headers(request.headers);
      headers.set("X-Match-Id", matchId);
      headers.set("X-User-Id", user.id);
      headers.set("X-Seat", String(seat.seat));
      headers.set("X-Display-Name", seat.display_name || "Fighter");
      headers.set("X-Skin", String(sanitizeSkin(seat.skin)));
      headers.set("X-Max-Players", String(maxPlayers));
      headers.set("X-Duration-Sec", String(match.duration_seconds || (maxPlayers === 5 ? 420 : 300)));
      headers.set("X-Match-Status", match.status);
      if (match.started_at) headers.set("X-Started-At", String(match.started_at));
      if (protocol) headers.set("X-Selected-Protocol", protocol);
      headers.set("X-Roster", JSON.stringify(seats || []));
      return stub.fetch(new Request(request, { headers }));
    }

    return json({ ok: false, error: "not found" }, 404, corsHeaders(request, env));
  },
};
