// Player skins. Skin "1" is the black/gold martial artist, skin "2" the
// black/gold armored knight, skin "3" degentx — the diamond-white crowned ape
// with a grey face, iridescent spiked crown, and glitch-label bottle — and
// skin "4" degenty — the cobalt mosaic ape with white face, crimson shades,
// camo bow tie, and neon spray can.
// Each skin's palette is fixed; the hex ints feed straight into
// game.setPlayerAppearance() → the fighter's material map.
export const APPEARANCE_PRESETS = {
  1: { skin: 0xd69a55, hair: 0x0b0b0d, gi: 0x17181c, trim: 0xd9a821, pants: 0x101114 },
  2: { skin: 0x1f2026, hair: 0x0e0e12, gi: 0x17181c, trim: 0xd9a821, pants: 0x101114 },
  // degentx: skin = matte grey ape face, hair/gi/pants = the diamond-white suit
  // and fur (kept near-white so the rhinestone maps stay bright), trim unused
  // by the signature crown/bottle materials which keep their own colours.
  3: { skin: 0x8d9094, hair: 0xf4f6f8, gi: 0xf7f8fa, trim: 0x2a2433, pants: 0xeef1f4 },
  // degenty: skin = stark white ape face, hair/gi/pants = cobalt mosaic suit,
  // trim = the brown camo bow tie. Signature shades and spray can keep their
  // own colours.
  4: { skin: 0xf4f6f8, hair: 0x0818d8, gi: 0x0000cc, trim: 0x6b4423, pants: 0x0818d8 }
};

export const SKIN_IDS = Object.keys(APPEARANCE_PRESETS);

// A skin id from anywhere — a number from the DB, a string from the DOM, local
// storage or an untrusted network snapshot — as its preset key ("1", "2", …),
// or null when it isn't a known skin. Own-property check, so junk like
// "__proto__" never matches.
export function skinKey(id) {
  const key = String(id);
  return Object.prototype.hasOwnProperty.call(APPEARANCE_PRESETS, key) ? key : null;
}

// Same as skinKey, but unknown ids fall back to the default fighter.
export function normalizeSkin(id) {
  return skinKey(id) || "1";
}
