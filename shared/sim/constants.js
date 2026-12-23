// Pure simulation constants shared by the browser client and the Cloudflare
// match-room server. Values match src/game.js (weapons, river, body radius,
// map size, player speed/HP) plus Stage-2 authoritative extras (dash, zone,
// tick rate, disconnect grace).

export const TILE = 2;
export const MAP_TILES = 50;
export const MAP_WORLD = MAP_TILES * TILE; // 100
export const MAP_HALF = MAP_WORLD / 2; // 50
export const MAP_LIMIT = MAP_HALF - 0.5;

export const PLAYER_HP = 100;
export const PLAYER_SPEED = 6.5;
export const BODY_R = 0.6;
export const RIVER_SLOW = 0.5;
export const RIVER_ATK = 0.5;
export const PROP_SCALE = 1.25;
export const FISH_BLOCK_R = 0.85;
export const ARRIVE = 0.06;

export const TICK_HZ = 20;
export const TICK_DT = 1 / TICK_HZ; // 50ms
export const TICK_MS = 50;
export const DISCONNECT_GRACE_SEC = 15;

// Matches src/game.js combat-feel dash: 7.2 units over 0.16s, 3.5s cooldown.
export const DASH_DIST = 7.2;
export const DASH_DURATION = 0.16;
export const DASH_SPEED = DASH_DIST / DASH_DURATION;
export const DASH_COOLDOWN = 3.5;

// Shrinking danger zone — last 120s of a PvP match, same as src/game.js.
// Outside the current radius, fighters take ZONE_TICK_DAMAGE every ZONE_TICK_SEC.
export const ZONE_TICK_SEC = 1;
export const ZONE_TICK_DAMAGE = 4;
export const ZONE_SHRINK_SEC = 120;
export const ZONE_START_RADIUS = MAP_HALF * 0.92;
export const ZONE_END_RADIUS = 9;

export const WEAPONS = {
  sword:  { id: "sword",   name: "Sword",   atk: 25, atkVar: 3, cd: 0.7,  range: 2.4, ranged: false },
  pistol: { id: "pistol",  name: "Pistol",  atk: 15, atkVar: 4, cd: 0.9,  range: 18,  ranged: true,  bulletSpeed: 46, bulletSize: 0.13, chargeTime: 0    },
  sniper: { id: "sniper",  name: "Sniper",  atk: 20, atkVar: 2, cd: 2.2,  range: 60,  ranged: true,  bulletSpeed: 90, bulletSize: 0.22, chargeTime: 0.45 },
  frag:   { id: "frag",    name: "Frag",    atk: 22, atkVar: 4, cd: 3.5,  range: 23,  ranged: false, isGrenade: true, fuseTime: 1.0, blastRadius: 5 },
};
Object.values(WEAPONS).forEach(Object.freeze);
Object.freeze(WEAPONS);

export const SLOT_WEAPONS = {
  1: "frag",
  2: "sword",
  3: "pistol",
  4: "sniper",
};

export const WEAPON_SLOTS = {
  frag: 1,
  sword: 2,
  pistol: 3,
  sniper: 4,
};

export const MATCH_DURATIONS = { 2: 300, 5: 420 };
export const ALLOWED_MAX_PLAYERS = Object.freeze([2, 5]);
export const ROOMS_PER_MODE = 20;
export const PLAYER_CAP = 140; // 20 rooms × 2p + 20 rooms × 5p

export function isAllowedMaxPlayers(n) {
  return n === 2 || n === 5;
}

export function weaponForSlot(slot) {
  const id = SLOT_WEAPONS[slot] || "sword";
  return WEAPONS[id];
}

export function zoneStateAt(elapsedSec, durationSec) {
  const dur = Math.max(1, durationSec || 300);
  const windowSec = Math.min(ZONE_SHRINK_SEC, dur);
  const startAt = Math.max(0, dur - windowSec);
  if (elapsedSec < startAt) {
    return { active: false, radius: MAP_HALF };
  }
  const t = Math.min(1, (elapsedSec - startAt) / Math.max(0.001, windowSec));
  return {
    active: true,
    radius: ZONE_START_RADIUS + (ZONE_END_RADIUS - ZONE_START_RADIUS) * t,
  };
}

export function zoneRadiusAt(elapsedSec, durationSec) {
  return zoneStateAt(elapsedSec, durationSec).radius;
}
