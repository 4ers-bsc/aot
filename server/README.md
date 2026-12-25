# Gulag authoritative match-room server

Cloudflare Worker + Durable Object that runs PvP matches when the Vercel client
sets `VITE_GAME_SERVER_URL`. Auth, matchmaking, escrow, and payouts stay on
Supabase. Demo mode never talks to this server.

Each active match is a `MatchRoom` Durable Object. The room loads the roster
from Supabase, seeds the shared simulation in `shared/sim/` from the match id,
and ticks at 20 Hz. Browsers send inputs only. The server owns movement, hits,
damage, kills, disconnect grace (15 s), and the winner. When the sim ends, the
room settles through the service-role RPC `settle_authoritative_match`.

## Deploy checklist

1. **Secrets** (from `server/`):

   ```sh
   npx wrangler secret put SUPABASE_URL
   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   npx wrangler secret put ALLOWED_ORIGINS
   ```

   `ALLOWED_ORIGINS` is a comma-separated list, e.g.
   `https://gulag.world,http://localhost:3000`.

2. **Apply the Supabase migration** `supabase/migrations/20261223_authoritative_match_and_room_caps.sql`
   (creates `settle_authoritative_match`, drops 10-player mode, caps each mode
   at 20 open/active rooms, sets `player_cap` to 140).

3. **Deploy the Worker**, then point the Vercel client at it:

   ```sh
   npx wrangler deploy
   ```

   Set `VITE_GAME_SERVER_URL=wss://ws.gulag.world` (or the workers.dev URL) on
   Vercel and rebuild. Production PvP uses this match server. Leave the
   variable unset only if you intend the legacy Supabase Realtime fallback.

## Local

```sh
npm test
npx wrangler dev
```

## Stress test

`npm run stress` starts a local mock Supabase, launches `wrangler dev` with
SQLite Durable Objects, and drives 40 rooms / 140 WebSocket bots (20×1v1 +
20×FFA) for 40 seconds. Production databases are never contacted.

```sh
npm install
npm run stress
node scripts/stress-test.mjs --rooms-2p 2 --rooms-5p 1 --duration 10
node scripts/stress-test.mjs --url http://127.0.0.1:8787 --duration 30
```

## Review fixes (2026-12-24)

- Rooms only accept sockets for `active` matches (`waiting` lobbies get 409).
- Seated players who have not connected count as disconnected from
  `started_at`; after the 15 s grace they are eliminated and cannot win.
- The match clock is anchored to `matches.started_at`.
- Room state is persisted to Durable Object storage (about once a second, on
  connect/disconnect/end) and restored after a restart.
- Browser clients send the session token as the `token.<jwt>` WebSocket
  subprotocol instead of `?token=`. The Worker still accepts `?token=` for
  older cached clients; set the `ALLOW_QUERY_TOKEN` variable to `false` to
  turn that off once the new client is live.
- Deploy this Worker **before** the new Vercel client: the new client only
  uses the subprotocol, and the old Worker does not echo it back.
- Also apply `supabase/migrations/20261223_authoritative_match_and_room_caps.sql`
  if not already applied (it creates `settle_authoritative_match`).
