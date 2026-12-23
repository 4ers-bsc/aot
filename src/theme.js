// Live UI architecture switcher. Applies a theme id to <html data-theme> and
// persists it. Switching never reloads the page, never touches the 3D arena,
// and never interrupts an active match.

import {
  THEMES,
  THEME_EVENT,
  THEME_STORAGE_KEY,
  DEFAULT_THEME,
  getTheme,
  isThemeId,
  readStoredTheme,
} from "./config/themes.js";

let currentTheme = DEFAULT_THEME;
let rootEl = null;
let menuOpen = false;

function persist(id) {
  try { localStorage.setItem(THEME_STORAGE_KEY, id); } catch (_) { /* private mode */ }
}

function applyDom(id) {
  const theme = getTheme(id);
  currentTheme = theme.id;
  document.documentElement.dataset.theme = theme.id;
  document.documentElement.style.colorScheme = (theme.id === "dossier" || theme.id === "retro-os") ? "light" : "dark";
  persist(theme.id);
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: { themeId: theme.id, theme } }));
  syncSwitcherUi();
}

function syncSwitcherUi() {
  if (!rootEl) return;
  const theme = getTheme(currentTheme);
  const swatch = rootEl.querySelector(".theme-switcher-swatch");
  const name = rootEl.querySelector(".theme-switcher-name");
  const trigger = rootEl.querySelector(".theme-switcher-trigger");
  if (swatch) swatch.style.background = theme.swatch;
  if (name) name.textContent = theme.name;
  if (trigger) {
    trigger.setAttribute("aria-label", `Theme: ${theme.name}. Open theme menu`);
    trigger.setAttribute("aria-expanded", menuOpen ? "true" : "false");
  }
  rootEl.querySelectorAll(".theme-switcher-option").forEach((btn) => {
    const on = btn.dataset.themeId === theme.id;
    btn.classList.toggle("is-active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  });
  rootEl.classList.toggle("is-open", menuOpen);
  const menu = rootEl.querySelector(".theme-switcher-menu");
  if (menu) menu.hidden = !menuOpen;
}

function setMenuOpen(on) {
  menuOpen = !!on;
  syncSwitcherUi();
  if (menuOpen) {
    const active = rootEl?.querySelector(".theme-switcher-option.is-active");
    active?.focus();
  }
}

function buildSwitcher() {
  const wrap = document.createElement("div");
  wrap.className = "theme-switcher";
  wrap.id = "themeSwitcher";
  wrap.innerHTML = `
    <button class="theme-switcher-trigger" type="button" aria-haspopup="listbox" aria-expanded="false" aria-controls="themeSwitcherMenu">
      <span class="theme-switcher-swatch" aria-hidden="true"></span>
      <span class="theme-switcher-name"></span>
      <span class="theme-switcher-caret" aria-hidden="true"></span>
    </button>
    <div class="theme-switcher-menu" id="themeSwitcherMenu" role="listbox" hidden>
      ${THEMES.map((t) => `
        <button class="theme-switcher-option" type="button" role="option" data-theme-id="${t.id}" aria-selected="false">
          <span class="theme-switcher-swatch" style="background:${t.swatch}" aria-hidden="true"></span>
          <span class="theme-switcher-option-copy">
            <span class="theme-switcher-option-name">${t.name}</span>
            <span class="theme-switcher-option-style">${t.style}</span>
          </span>
        </button>
      `).join("")}
    </div>
  `;
  document.body.appendChild(wrap);
  rootEl = wrap;

  const trigger = wrap.querySelector(".theme-switcher-trigger");
  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    setMenuOpen(!menuOpen);
  });

  wrap.querySelectorAll(".theme-switcher-option").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      setTheme(btn.dataset.themeId);
      setMenuOpen(false);
      trigger.focus();
    });
  });

  document.addEventListener("pointerdown", (e) => {
    if (!menuOpen) return;
    if (wrap.contains(e.target)) return;
    setMenuOpen(false);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menuOpen) {
      e.preventDefault();
      setMenuOpen(false);
      trigger.focus();
    }
  });
}

export function getCurrentTheme() {
  return currentTheme;
}

export function setTheme(id) {
  const next = isThemeId(id) ? id : DEFAULT_THEME;
  applyDom(next);
  return next;
}

function bindFolderTabs() {
  document.addEventListener("click", (e) => {
    const tab = e.target.closest?.(".theme-folder-tab");
    if (!tab) return;
    document.querySelectorAll(".theme-folder-tab").forEach((other) => {
      other.classList.toggle("is-active", other === tab);
    });
  });
}

export function initThemeSwitcher() {
  const initial = readStoredTheme();
  applyDom(initial);
  if (!document.getElementById("themeSwitcher")) buildSwitcher();
  bindFolderTabs();
  syncSwitcherUi();
  return currentTheme;
}
