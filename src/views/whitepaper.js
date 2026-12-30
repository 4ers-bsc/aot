export const html = `
  <!-- Whitepaper / Technical -->
  <div class="overlay" id="whitepaperOverlay">
    <div class="panel panel-wide">
      <div class="panel-head">Whitepaper<button class="close" id="whitepaperClose" type="button">&times;</button></div>
      <div class="tab-body wp-body">

        <p class="wp-intro">
          The Gulag is a skill-based, last-one-standing arena where every fighter
          spawns identical and each player pays an equal entry. The winner takes
          90% of the pot; a 10% protocol fee funds operations. This paper describes
          how the system stays fair and custodial-safe: paid seats are verified
          on-chain, PvP combat is simulated on an authoritative match server, and
          only a recorded winner can be paid from escrow.
          Implementation identifiers are intentionally masked.
        </p>

        <div class="wp-section">01 · Economic model</div>
        <p class="wp-text">
          Every player pays a fixed entry of the in-game token. All entries for a
          match form a single pot. On a verified result the pot is paid to the sole
          survivor, less a 10% protocol fee. Entries are non-refundable once a
          match is joined. Leaving a live fight forfeits the stake to the pot.
          There is no paid loadout, boost, or other pay-to-win path: every seat
          buys the same fight.
        </p>

        <div class="wp-section">02 · Custody &amp; escrow</div>
        <p class="wp-text">
          Payments are transferred on-chain into an escrow wallet on the chain
          the player selected. A match is seated on Solana or on X Layer, never
          both, so a pot cannot mix the two tokens.
          The escrow signer is held only by a privileged server process; it is never
          exposed to the browser. Payouts are the only outflow, and they are gated by
          a verified, finished match with a single confirmed winner.
        </p>

        <div class="wp-section">03 · Deposit-before-join (verified admission)</div>
        <p class="wp-text">
          A seat can only be taken <em>after</em> the payment is verified on-chain — the
          browser cannot self-admit. The flow:
        </p>
        <div class="wp-flow">
          <div class="wp-step"><span>1</span> Client signs the payment transfer to escrow.</div>
          <div class="wp-step"><span>2</span> A verification service re-checks the transaction on-chain: confirmed status, exact amount, correct destination, and that the signer matches the player's own wallet.</div>
          <div class="wp-step"><span>3</span> Only then does a privileged admission routine grant the seat.</div>
        </div>
        <p class="wp-text">
          The admission routine is not callable by clients — it is restricted to the
          server role. A fabricated transaction reference therefore fails at step 2
          and never reaches a lobby. One wallet maps to one active match at a time.
        </p>

        <div class="wp-section">04 · Matchmaking &amp; seat allocation</div>
        <p class="wp-text">
          PvP is free-for-all in two modes only: 2-player duels and 5-player
          skirmishes, with a fixed cap of open rooms in each mode. Joiners are
          matched into the oldest open lobby of the requested size under a
          row lock, so concurrent joins fan out instead of colliding. Seats are
          assigned to the lowest free index rather than a running count, so a player
          leaving a waiting lobby never creates a gap or a duplicate seat. A lobby
          activates the instant its final seat is filled. Demo matches against the
          computer never touch escrow or the match server.
        </p>

        <div class="wp-section">05 · Authoritative match simulation</div>
        <p class="wp-text">
          Once a lobby is full, the fight itself runs on an authoritative match
          server, not in the browsers. Each live match is a dedicated room that
          steps a shared simulation at 20 ticks per second. Clients send only
          inputs — move, aim, weapon slot, attack, dash — and receive snapshots
          of the server's world. The browser predicts local movement for feel and
          then reconciles to the server; it never decides a hit.
        </p>
        <p class="wp-text">
          The same simulation code builds the arena and resolves combat on the
          server. Map layout, spawns, and weapon damage variance are drawn from
          deterministic seeds derived from the match, so every fighter shares one
          yard and one set of rolls. The server applies movement, line of sight,
          cooldowns, river penalties, hits, damage, and eliminations. A client
          cannot inflate its own health, invent a kill, or report a winner.
        </p>
        <p class="wp-text">
          The last fighter standing wins. If the clock expires with more than one
          survivor, the server ranks remaining health, then damage dealt. The
          match room then records that winner through a privileged settlement
          routine that clients cannot call. The recorded result is what unlocks
          payout.
        </p>

        <div class="wp-section">06 · Disconnects, forfeits &amp; anti-manipulation</div>
        <p class="wp-text">The browser and its console are treated as hostile. Enforcement lives on the server in layers:</p>
        <ul class="wp-list">
          <li><strong>Inputs, not outcomes.</strong> Impossible movement is clamped to the simulation. Attacks that miss range, line of sight, or cooldown simply do not land. Clients cannot write combat results.</li>
          <li><strong>Rate limiting.</strong> Match inputs, admission, and other authoritative actions are throttled per player to blunt scripted abuse.</li>
          <li><strong>Disconnect grace.</strong> A dropped fighter has a short window to reconnect. After that grace the match server eliminates them. A seat that never connects is treated as disconnected from the start and cannot take the pot over someone who played.</li>
          <li><strong>Leave is a forfeit.</strong> Walking out of a live match drops the connection; after the grace the leaver is eliminated and their entry stays in the pot. Honest opponents are not voided because someone else quit.</li>
          <li><strong>Soft telemetry.</strong> Client-side tamper signals are reported for review only. They never auto-penalize, to avoid false-positive bans on honest players.</li>
        </ul>

        <div class="wp-section">07 · Payout integrity</div>
        <p class="wp-text">
          After the match server records a winner, the payout process re-verifies
          every payment on-chain, confirms the caller is the recorded winner, and
          atomically reserves a single payout slot so concurrent or repeated claims
          cannot double-pay. The escrow transfer is broadcast and then polled to
          confirmation; the result is recorded with retries so a confirmed transfer
          is never lost or repeated. A durable payout queue also records finished
          matches that still owe a prize, so settlement does not depend solely on
          the winner remaining on the results screen.
        </p>

        <div class="wp-section">08 · Infrastructure resilience</div>
        <p class="wp-text">
          On-chain reads and writes are spread across multiple independent chain
          endpoints with round-robin selection and automatic failover, raising
          throughput at peak join times and surviving a single provider being rate
          limited or unavailable. Match-room state is persisted so a room can
          restore after a restart and continue from the same clock.
        </p>

        <div class="wp-section">09 · Security posture</div>
        <ul class="wp-list">
          <li>Server authority for everything that touches funds, combat, or results.</li>
          <li>PvP clients send inputs only; the match server owns hits, health, eliminations, and the winner.</li>
          <li>Row-level isolation: a player can only read their own data and only write records attributed to themselves.</li>
          <li>Least privilege: sensitive routines, including authoritative settlement, are restricted to the server role and never granted to clients.</li>
          <li>Secrets (escrow signer, service credentials, endpoint keys) live only in the server environment.</li>
        </ul>

        <p class="wp-foot">This document is informational and describes system design at a high level. It is not financial advice. Exact thresholds, identifiers, and parameters are withheld by design.</p>
      </div>
    </div>
  </div>
`;
