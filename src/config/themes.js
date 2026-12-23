// Visual / UI theme registry for THE GULAG.
// Look-and-feel only: CSS tokens live in src/themes.css; the `scene` block is
// consumed by setVisualTheme() in game.js so the Three.js arena atmosphere
// tracks the same theme id. Gameplay, weapons, and networking are untouched.

export const THEME_STORAGE_KEY = "gulag_ui_theme";
export const THEME_EVENT = "gulag:themechange";
export const DEFAULT_THEME = "brutalist";

export const THEMES = [
  {
    id: "brutalist",
    name: "Brutalist",
    style: "Industrial",
    swatch: "#d93829",
    scene: {
      bg: 0x8a9299,
      skyTop: "#6d767e",
      skyMid: "#9aa3aa",
      skyBot: "#c5c8c4",
      stars: false,
      fog: 0x8b949c,
      fogNear: 48,
      fogFar: 118,
      ambient: { color: 0xd5dde4, intensity: 0.72 },
      hemi: { sky: 0xc5d0d8, ground: 0x4a5158, intensity: 0.55 },
      sun: { color: 0xe8eef2, intensity: 0.95, offset: [18, 42, 10] },
      snow: { color: 0xf4f7fa, opacity: 0.92, size: 0.34 },
    },
  },
  {
    id: "tactical",
    name: "Tactical",
    style: "Esports",
    swatch: "#38bdf8",
    scene: {
      bg: 0x07111c,
      skyTop: "#02060d",
      skyMid: "#0a1a2e",
      skyBot: "#16324a",
      stars: true,
      starColor: "180,220,255",
      fog: 0x0d2438,
      fogNear: 42,
      fogFar: 112,
      ambient: { color: 0x7ea0c0, intensity: 0.42 },
      hemi: { sky: 0x4d7ea8, ground: 0x0a121c, intensity: 0.62 },
      sun: { color: 0xb9d7f2, intensity: 1.05, offset: [22, 38, 8] },
      snow: { color: 0xd7ecff, opacity: 0.78, size: 0.3 },
    },
  },
  {
    id: "woodblock",
    name: "Woodblock",
    style: "Artistic",
    swatch: "#c8372d",
    scene: {
      bg: 0xe8dcc4,
      skyTop: "#efe4cc",
      skyMid: "#e4d3b0",
      skyBot: "#d5c39a",
      stars: false,
      fog: 0xe6d7b8,
      fogNear: 50,
      fogFar: 124,
      ambient: { color: 0xc9d0d4, intensity: 0.58 },
      hemi: { sky: 0xf3ead6, ground: 0x6a7380, intensity: 0.48 },
      sun: { color: 0xfff4dc, intensity: 1.12, offset: [26, 36, 14] },
      snow: { color: 0xfffaf0, opacity: 0.7, size: 0.32 },
    },
  },
  {
    id: "crt",
    name: "CRT",
    style: "Arcade",
    swatch: "#39ff7a",
    scene: {
      bg: 0x03140a,
      skyTop: "#010805",
      skyMid: "#042012",
      skyBot: "#0a3320",
      stars: true,
      starColor: "80,255,140",
      fog: 0x062418,
      fogNear: 40,
      fogFar: 108,
      ambient: { color: 0x3dff88, intensity: 0.28 },
      hemi: { sky: 0x1a6b3a, ground: 0x021008, intensity: 0.7 },
      sun: { color: 0xb8ffd0, intensity: 0.88, offset: [16, 44, 6] },
      snow: { color: 0x9dffc0, opacity: 0.55, size: 0.28 },
    },
  },
  {
    id: "imperial",
    name: "Imperial",
    style: "Luxury",
    swatch: "#d4af37",
    scene: {
      bg: 0x2a1c28,
      skyTop: "#1a1020",
      skyMid: "#4a2a28",
      skyBot: "#c4843a",
      stars: false,
      fog: 0x6a4038,
      fogNear: 46,
      fogFar: 116,
      ambient: { color: 0xe8b070, intensity: 0.5 },
      hemi: { sky: 0xf0c070, ground: 0x2a1820, intensity: 0.58 },
      sun: { color: 0xffb45a, intensity: 1.18, offset: [32, 22, 18] },
      snow: { color: 0xffe6c0, opacity: 0.62, size: 0.32 },
    },
  },
];

export const THEME_IDS = THEMES.map((t) => t.id);

export function isThemeId(id) {
  return THEME_IDS.includes(id);
}

export function getTheme(id) {
  return THEMES.find((t) => t.id === id) || THEMES[0];
}

export function readStoredTheme() {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemeId(stored)) return stored;
  } catch (_) { /* private mode */ }
  return DEFAULT_THEME;
}
