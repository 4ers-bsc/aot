// UI color palettes only — layout, gameplay, and the 3D arena stay unchanged.
// The selected id is stored on <html data-color-theme> and in localStorage.

const STORAGE_KEY = "gulag_color_theme";

export const COLOR_THEMES = [
  { id: "original", name: "Original", swatch: "#e1343f" },
  { id: "arctic", name: "Arctic Ice", swatch: "#38bdf8" },
  { id: "crimson", name: "Crimson", swatch: "#ef4444" },
  { id: "emerald", name: "Emerald Ops", swatch: "#10b981" },
  { id: "amber", name: "Amber Gold", swatch: "#f59e0b" },
];

const THEME_IDS = new Set(COLOR_THEMES.map((t) => t.id));

export function readSavedColorTheme() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && THEME_IDS.has(saved)) return saved;
  } catch {
    /* private mode / blocked storage */
  }
  return "original";
}

export function applyColorTheme(id) {
  const theme = THEME_IDS.has(id) ? id : "original";
  document.documentElement.setAttribute("data-color-theme", theme);
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    /* ignore quota / private mode */
  }
  return theme;
}

function themeById(id) {
  return COLOR_THEMES.find((t) => t.id === id) || COLOR_THEMES[0];
}

export function initColorThemes() {
  const root = document.getElementById("colorThemePicker");
  if (!root) return;

  const btn = root.querySelector(".color-theme-btn");
  const menu = root.querySelector(".color-theme-menu");
  const nameEl = root.querySelector(".color-theme-name");
  const swatchEl = btn?.querySelector(".color-theme-swatch");
  if (!btn || !menu || !nameEl) return;

  let current = applyColorTheme(readSavedColorTheme());

  function syncButton() {
    const theme = themeById(current);
    nameEl.textContent = theme.name;
    if (swatchEl) swatchEl.style.background = theme.swatch;
    btn.setAttribute("aria-label", `Color palette: ${theme.name}`);
    menu.querySelectorAll(".color-theme-option").forEach((opt) => {
      opt.setAttribute("aria-selected", opt.dataset.theme === current ? "true" : "false");
    });
  }

  function setOpen(open) {
    root.classList.toggle("open", open);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    menu.hidden = !open;
  }

  function close() {
    setOpen(false);
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    setOpen(!root.classList.contains("open"));
  });

  menu.addEventListener("click", (e) => {
    const opt = e.target.closest(".color-theme-option");
    if (!opt) return;
    current = applyColorTheme(opt.dataset.theme);
    syncButton();
    close();
    btn.focus();
  });

  document.addEventListener("click", (e) => {
    if (!root.classList.contains("open")) return;
    if (!root.contains(e.target)) close();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && root.classList.contains("open")) {
      e.preventDefault();
      e.stopPropagation();
      close();
      btn.focus();
    }
  }, true);

  setOpen(false);
  syncButton();
}
