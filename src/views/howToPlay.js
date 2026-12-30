export const html = `
  <!-- How to Play -->
  <div class="overlay" id="howToOverlay">
    <div class="panel">
      <div class="panel-head">How to Play<button class="close" id="howToClose" type="button">&times;</button></div>
      <div class="tab-body">
        <div class="row"><span>Move</span><span class="k">click a tile</span></div>
        <div class="row"><span>Attack / shoot</span><span class="k">click the rival</span></div>
        <div class="row"><span>Pan camera</span><span class="k">click + drag</span></div>
        <div class="row"><span>Zoom</span><span class="k">mouse wheel</span></div>
        <div class="row"><span>Switch weapon</span><span class="k">press 1 – 4 (or click the hotbar)</span></div>
        <div class="row"><span>Dash</span><span class="k">Space or Shift · 3.5s cooldown</span></div>
        <div class="row"><span>Menu</span><span class="k">Esc</span></div>
        <div class="divider"></div>
        <div class="section">WEAPONS — SWAP ANYTIME WITH 1 – 4</div>
        <div class="row"><span>1 · Frag</span><span class="k">lobbed AoE grenade — clears clustered rivals</span></div>
        <div class="row"><span>2 · Sword</span><span class="k">fast melee — highest damage, must close in</span></div>
        <div class="row"><span>3 · Pistol</span><span class="k">quick mid-range shots — no charge-up</span></div>
        <div class="row"><span>4 · Sniper</span><span class="k">long-range — hold still to charge, then fire</span></div>
        <div class="divider"></div>
        <div class="section">RULES</div>
        <div class="row"><span>Loadout</span><span class="k">everyone carries all 4 weapons — same HP &amp; stats</span></div>
        <div class="row"><span>Fair fight</span><span class="k">no pay-to-win · the match server decides hits and the winner</span></div>
        <div class="row"><span>Win</span><span class="k">last one standing · winner takes 90% of the pot</span></div>
        <div class="row"><span>Protocol fee</span><span class="k">10% of the pot funds the arena</span></div>
        <div class="row"><span>Disconnect</span><span class="k">reconnect within 15s or you are eliminated</span></div>
        <div class="row"><span>Leave</span><span class="k">forfeits the fight · your entry stays in the pot</span></div>
        <div class="divider"></div>
        <div class="section">MODES</div>
        <div class="row"><span>Demo Match</span><span class="k">vs the computer</span></div>
        <div class="row"><span>Play PvP</span><span class="k">2 / 5 players · free-for-all · 20 rooms each, per chain</span></div>
        <div class="row"><span>Chains</span><span class="k">Solana or X Layer · one chain per match · pots never mix</span></div>
        <div class="divider"></div>
        <div class="section">MATCH TIMER</div>
        <div class="row"><span>2 players</span><span class="k">5 minutes</span></div>
        <div class="row"><span>5 players</span><span class="k">7 minutes</span></div>
        <div class="row"><span>Time runs out</span><span class="k">highest HP survivor wins · ties go to damage dealt</span></div>
        <div class="divider"></div>
        <div class="section">MAP HAZARDS</div>
        <div class="row"><span>Trees &amp; snow mountains</span><span class="k">block movement &amp; deflect attacks</span></div>
        <div class="row"><span>River</span><span class="k">halves your speed &amp; damage</span></div>
        <div class="divider"></div>
        <div class="section">PROGRESSION</div>
        <div class="row"><span>Play a match</span><span class="k">+10 pts</span></div>
        <div class="row"><span>Win a match</span><span class="k">+60 pts</span></div>
        <div class="row"><span>Win streak</span><span class="k">+10 pts × streak (escalates)</span></div>
        <div class="row"><span>A loss</span><span class="k">resets your streak</span></div>
        <div class="row"><span>Levels</span><span class="k">L2 100 · L3 300 · L4 600 · L5 1000 · …</span></div>
      </div>
    </div>
  </div>
`;
