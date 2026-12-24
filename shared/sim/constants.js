// Pure simulation constants shared by the browser client and the Cloudflare
// match-room server. Values match src/game.js (weapons, river, body radius,
// map size, player speed/HP) plus Stage-2 authoritative extras (dash,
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
// River fish were scaled to 55% of their previous size in #267, and the client
// (src/game.js) scaled its fish blocking radius with them. Keep the shared
// simulation in step so the authoritative server blocks at the same distance.
export const FISH_SCALE = 0.55;
export const FISH_BLOCK_R = 0.85 * FISH_SCALE;
export const ARRIVE = 0.06;

export const TICK_HZ = 20;
export const TICK_DT = 1 / TICK_HZ; // 50ms
export const TICK_MS = 50;
export const DISCONNECT_GRACE_SEC = 15;

// Wire protocol between the browser client and the Cloudflare match Worker.
// Bump when welcome / snapshot / event / input shapes change incompatibly.
// v2: tick events are bundled on the snapshot message (`events` array).
// Clients still accept standalone `{ type: "event" }` frames from older servers.
export const PROTOCOL_VERSION = 2;

// Matches src/game.js combat-feel dash: 7.2 units over 0.16s, 3.5s cooldown.
export const DASH_DIST = 7.2;
export const DASH_DURATION = 0.16;
export const DASH_SPEED = DASH_DIST / DASH_DURATION;
export const DASH_COOLDOWN = 3.5;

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
