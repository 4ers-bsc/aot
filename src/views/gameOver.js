export const html = `
  <!-- Game over -->
  <div class="game-over hidden" id="gameOver">
    <div class="game-over-card">
      <div class="go-card-shine" aria-hidden="true"></div>
      <div class="go-badge">THE GULAG</div>
      <div class="game-over-title" id="gameOverTitle">VICTORY</div>
      <div class="go-matchno hidden" id="gameOverMatchNo"></div>
      <div class="game-over-reason" id="gameOverReason"></div>
      <div class="game-over-prize hidden" id="gameOverPrize">
        <div class="go-prize-label">YOU WON</div>
        <div class="go-prize-amount" id="gameOverPrizeAmount">Processing payout…</div>
        <a class="go-prize-tx hidden" id="gameOverTxLink" href="#" target="_blank" rel="noopener noreferrer">View transaction ↗</a>
      </div>
      <div class="go-summary">
        <div class="go-summary-item">
          <span class="go-summary-num" id="gameOverKills">0</span>
          <span class="go-summary-label">Kills</span>
        </div>
        <div class="go-summary-item">
          <span class="go-summary-num" id="gameOverTime">0:00</span>
          <span class="go-summary-label">Time</span>
        </div>
        <div class="go-summary-item" id="gameOverDamageWrap">
          <span class="go-summary-num" id="gameOverDamage">0</span>
          <span class="go-summary-label">Damage</span>
        </div>
      </div>
      <div class="standings-list" id="gameOverStandings"></div>
      <div class="game-over-stats">
        <div class="go-name" id="gameOverName">Trench Rookie</div>
        <div class="go-record">
          <div class="go-stat go-win">
            <span class="go-num" id="gameOverWins">0</span>
            <span class="go-label">Wins</span>
          </div>
          <div class="go-stat go-loss">
            <span class="go-num" id="gameOverLosses">0</span>
            <span class="go-label">Losses</span>
          </div>
        </div>
      </div>
      <button class="game-over-retry hidden" id="gameOverRetryBtn" type="button">Retry Payout</button>
      <div class="game-over-actions">
        <button class="game-over-menu go-btn-primary hidden" id="gameOverPlayAgainBtn" type="button">Play Again</button>
        <button class="game-over-menu go-btn-secondary hidden" id="gameOverPvpBtn" type="button">Play PvP</button>
        <button class="game-over-menu go-btn-ghost hidden" id="gameOverHomeBtn" type="button">Back to Home</button>
        <button class="game-over-menu hidden" id="gameOverMenuBtn" type="button">Main Menu</button>
      </div>
    </div>
  </div>
`;
