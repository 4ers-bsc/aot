// Home-page composition switcher.
//
// Five landing layouts share the same controls and PvP flow. The choice is
// stored in localStorage so a Vercel preview refresh keeps the version the
// reviewer was comparing. Default is V1.

const STORAGE_KEY = "gulag_home_version";
const VERSIONS = ["1", "2", "3", "4", "5"];

export function getHomeVersion() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (VERSIONS.includes(stored)) return stored;
  } catch (_) { /* private mode */ }
  return "1";
}

export function applyHomeVersion(next) {
  const version = VERSIONS.includes(String(next)) ? String(next) : "1";
  document.documentElement.dataset.homeVersion = version;
  const root = document.querySelector(".home-screen");
  if (root) {
    root.dataset.homeVersion = version;
    root.classList.remove("home-version-enter");
    // Force a reflow so version-specific entrance animations replay.
    void root.offsetWidth;
    root.classList.add("home-version-enter");
  }
  const select = document.getElementById("homeVersionSelect");
  if (select && select.value !== version) select.value = version;
  try { localStorage.setItem(STORAGE_KEY, version); } catch (_) { /* private mode */ }
  document.dispatchEvent(new CustomEvent("homeversionchange", { detail: { version } }));
  return version;
}

export function initHomeVersion() {
  applyHomeVersion(getHomeVersion());
  document.getElementById("homeVersionSelect")?.addEventListener("change", (e) => {
    applyHomeVersion(e.target.value);
  });
}
