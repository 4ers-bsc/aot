export const html = `
  <!-- First-sign-in onboarding: pick name + avatar. Lived in the old chat
       view; restored here so new players can still choose a fighter. -->
  <div class="onboard-overlay" id="onboardOverlay">
    <div class="onboard-box">
      <div class="onboard-kicker">WELCOME TO THE GULAG</div>
      <h2 class="onboard-title">CLAIM YOUR IDENTITY</h2>
      <p class="onboard-sub">Pick a call sign and a fighter. You can change both later in your profile.</p>

      <label class="onboard-label" for="onboardName">CALL SIGN</label>
      <input class="onboard-input" id="onboardName" type="text" maxlength="24" autocomplete="off" spellcheck="false" placeholder="3–24 characters, unique" />
      <div class="onboard-hint" id="onboardHint"></div>

      <div class="onboard-label">FIGHTER</div>
      <div class="onboard-preview" id="onboardPreview"></div>
      <div class="onboard-skins" id="onboardSkins">
        <button class="onboard-skin" type="button" data-skin="1"><span class="onboard-skin-num">1</span><span class="onboard-skin-name">FIGHTER</span></button>
        <button class="onboard-skin" type="button" data-skin="2"><span class="onboard-skin-num">2</span><span class="onboard-skin-name">KNIGHT</span></button>
        <button class="onboard-skin" type="button" data-skin="3"><span class="onboard-skin-num">3</span><span class="onboard-skin-name">DEGENTX</span></button>
        <button class="onboard-skin" type="button" data-skin="4"><span class="onboard-skin-num">4</span><span class="onboard-skin-name">DEGENTY</span></button>
      </div>

      <button class="onboard-continue" id="onboardContinueBtn" type="button">ENTER THE ARENA</button>
    </div>
  </div>
`;
