# Money-path tests

Automated tests for the paths where tokens move. SQL/RPC layer, plus the match-server tests in `server/test/`:

```
npm test            # build + server tests + SQL tests
npm run test:sql    # SQL/RPC tests (needs local PostgreSQL server binaries)
npm run test:server # match-server + shared simulation tests
```

## `tests/sql/` — SQL/RPC tests

Exercises the database functions from `supabase/fresh_setup.sql` exactly as
deployed. `run.sh` boots a **throwaway PostgreSQL cluster** (no Docker, no
Supabase CLI), applies:

1. `harness/00_auth_shim.sql` — stand-in for the Supabase-managed pieces:
   `anon`/`authenticated`/`service_role` roles, `auth.users`,
   `auth.identities`, and an `auth.uid()` that reads a GUC so tests can
   impersonate any player (`tests.set_uid(...)`);
2. `supabase/fresh_setup.sql` — the real schema, RPCs, triggers and grants;
3. `harness/01_test_helpers.sql` — assertions (`tests.ok/is/throws`) and
   fixtures (`tests.create_player`, `tests.join`, `tests.make_active_1v1`, …).

Each file in `cases/` is independent (wrapped in `begin … rollback`) and covers:

| case | covers |
|---|---|
| `01_join_valid_deposit` | seat + pot + consumed signature, activation on full lobby, bad-input rejects |
| `02_join_reused_deposit` | signature single-use forever (live seat, released seat, own retry), rejoin does not burn a new deposit |
| `03_join_wrong_wallet` | deposit wallet must equal login wallet, chain-prefix normalisation, nothing consumed on reject |
| `04_leave_waiting_match` | seat freed + pot decremented, empty lobby closed, gap seat reuse, active match unaffected |
| `05_finalize_normal_winner` | legacy ledger-derived winner, self-reported HP overridden, stats once, idempotent settlement, stale writes rejected |
| `06_finalize_disconnect_winner` | legacy stale-heartbeat elimination, walkover, reported-then-left keeps the win |
| `07_finalize_no_combat_disputed` | legacy disputed (no winner/stats/payout), sweeper backstop, early-report hold-open guard |
| `08_finalize_impossible_dps` | legacy write-time hard ceiling, DPS-cap forfeit + auto-ban + no rejoin, honest player paid, all-cheater dispute |

Live PvP no longer settles through that ledger path. When `VITE_GAME_SERVER_URL`
is set, the Durable Object room decides the winner in `shared/sim/` and records
it with `settle_authoritative_match`. Cases 05–08 still cover the SQL fallback
used when the match-server URL is unset.
| `09_payout_claims` | winner-only claim, double-claim rejected (pending + completed), stale reservation recovery, released-slot retry |

Requirements: PostgreSQL 14+ server binaries with `pgcrypto`
(`postgresql` + `postgresql-contrib` packages). Set `PGBIN` if they're not on
`PATH` or under `/usr/lib/postgresql/*/bin`.

## What is deliberately not covered

* On-chain RPC calls themselves (signature status, transaction parsing) — the
  edge functions' network layer is exercised against fixtures, not a validator.
* Frontend/visuals — per project priority, money paths first.

## Review-fix cases (added 2026-12-24)

| case | covers |
|---|---|
| `10_review_fixes_security` | profiles: no table-wide UPDATE for players, skin/name still editable, guard trigger; `enforce_rate_limit` not callable by players; `login_wallets_of` service-role only; money tables protected from admin wipes; pot uses the saved entry fee; `settle_authoritative_match` present |
| `11_pot_leave_saved_fee` | leaving a waiting lobby subtracts the fee saved on the match |
| `12_degentx_skin` | skin 3 (degentx) can be saved and chosen at onboarding; unknown ids stay rejected |
| `13_degenty_skin` | skin 4 (degenty) can be saved and chosen at onboarding; unknown ids stay rejected |
| `14_lockdown_admin_and_legacy_rpcs` | anon/authenticated cannot execute admin data-ops or `finish_match` / `try_finalize`; `service_role` can |

The runner also executes every file in `supabase/tests/` after the cases above.

The runner forces `timezone=UTC` because `started_at` is written with
`timezone('utc', now())` into `timestamptz`, which shifts by the session offset
in other zones. It also sets `gulag.allow_fresh_setup=yes`, which
`fresh_setup.sql` now requires before it drops anything.

The edge deposit-verification unit tests from the original money-path branch
were not restored: they depend on a `_shared/deposit_verify.ts` refactor of
`f10join`/`f10treasurer` that was never merged.
