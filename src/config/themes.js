// UI architecture registry for THE GULAG.
// Each id is a full layout + craft system (not a colour swap). The 3D arena
// is never themed — CSS chrome only. Gameplay and networking stay untouched.

export const THEME_STORAGE_KEY = "gulag_ui_theme";
export const THEME_EVENT = "gulag:themechange";
export const DEFAULT_THEME = "constructivist";

export const THEMES = [
  { id: "constructivist", name: "Constructivist", style: "Poster", swatch: "#d93829" },
  { id: "command", name: "Command", style: "Esports", swatch: "#38bdf8" },
  { id: "dossier", name: "Dossier", style: "Print", swatch: "#c8372d" },
  { id: "retro-os", name: "Retro OS", style: "Desktop", swatch: "#c0c0c0" },
  { id: "monolith", name: "Monolith", style: "Editorial", swatch: "#d4af37" },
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
