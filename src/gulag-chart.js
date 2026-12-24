// Compact $GULAG live chart, pinned to the right edge. Resting size is small;
// hover / focus (or a tap on touch screens) expands it so the DexScreener
// embed is readable. Hidden during splash, intro, matches, admin, and
// maintenance so it never covers gameplay or those overlays.

import { DEXSCREENER_URL, gulagChartEmbedUrl, gulagMintConfigured } from "./gulag-token.js";

const ROOT_ID = "gulagChart";
const COLLAPSE_DELAY_MS = 140;

function isAdminHash() {
  const hash = String(location.hash || "").toLowerCase();
  return hash === "#admin" || hash.startsWith("#admin/");
}

function splashBlocking() {
  const splash = document.getElementById("appLoading");
  return Boolean(splash && splash.isConnected);
}

function shouldHideChart() {
  const body = document.body;
  if (!body) return true;
  if (body.classList.contains("in-game")) return true;
  if (body.classList.contains("home-intro-active")) return true;
  if (body.classList.contains("maintenance-on")) return true;
  if (body.classList.contains("admin-open")) return true;
  if (document.documentElement.classList.contains("home-intro-active")) return true;
  if (isAdminHash()) return true;
  if (splashBlocking()) return true;
  return false;
}

function coarsePointer() {
  try {
    return window.matchMedia("(hover: none), (pointer: coarse)").matches
      || window.matchMedia("(max-width: 720px)").matches;
  } catch (_) {
    return false;
  }
}

function syncVisibility(root) {
  const hide = shouldHideChart();
  root.classList.toggle("is-hidden", hide);
  root.setAttribute("aria-hidden", hide ? "true" : "false");
  if (hide) root.classList.remove("is-hot", "is-expanded");
}

function openLink(href, className, label) {
  const a = document.createElement("a");
  a.className = className;
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  if (label) a.setAttribute("aria-label", label);
  return a;
}

export function initGulagChart() {
  if (document.getElementById(ROOT_ID)) return;

  const embedUrl = gulagChartEmbedUrl();
  const pageUrl = DEXSCREENER_URL;
  const mintReady = gulagMintConfigured() && Boolean(embedUrl);

  const root = document.createElement("aside");
  root.id = ROOT_ID;
  root.className = "gulag-chart is-hidden";
  root.setAttribute("aria-label", "$GULAG live chart");
  root.tabIndex = 0;

  const bar = document.createElement("div");
  bar.className = "gulag-chart-bar";

  const title = document.createElement("span");
  title.className = "gulag-chart-title";
  title.textContent = "$GULAG CHART";

  const actions = document.createElement("span");
  actions.className = "gulag-chart-bar-actions";

  const toggleBtn = document.createElement("button");
  toggleBtn.className = "gulag-chart-toggle";
  toggleBtn.type = "button";
  toggleBtn.setAttribute("aria-expanded", "false");
  toggleBtn.setAttribute("aria-controls", "gulagChartFrame");
  toggleBtn.title = "Expand chart";
  toggleBtn.innerHTML =
    '<span class="gulag-chart-toggle-expand" aria-hidden="true">+</span>' +
    '<span class="gulag-chart-toggle-collapse" aria-hidden="true">–</span>';

  const openBtn = openLink(pageUrl, "gulag-chart-open", "Open $GULAG chart on DexScreener");
  openBtn.title = "Open on DexScreener";
  openBtn.innerHTML =
    '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">' +
    '<path d="M6.5 3.5H3.5A1 1 0 0 0 2.5 4.5v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V9.5"/>' +
    '<path d="M9.5 2.5h4v4"/>' +
    '<path d="M13.5 2.5 7.5 8.5"/>' +
    "</svg>";

  actions.append(toggleBtn, openBtn);
  bar.append(title, actions);

  const frameWrap = document.createElement("div");
  frameWrap.className = "gulag-chart-frame-wrap";
  frameWrap.id = "gulagChartFrame";

  let iframe = null;
  if (mintReady) {
    iframe = document.createElement("iframe");
    iframe.className = "gulag-chart-frame";
    iframe.title = "$GULAG live chart";
    iframe.src = embedUrl;
    iframe.loading = "lazy";
    iframe.referrerPolicy = "no-referrer-when-downgrade";
    frameWrap.appendChild(iframe);
  }

  const fallback = document.createElement("div");
  fallback.className = "gulag-chart-fallback" + (mintReady ? "" : " is-visible");
  const fallbackLink = openLink(pageUrl, "", "");
  fallbackLink.textContent = "Open $GULAG on DexScreener";
  fallback.appendChild(fallbackLink);
  frameWrap.appendChild(fallback);

  root.append(bar, frameWrap);
  document.body.appendChild(root);

  let collapseTimer = 0;
  let iframeLoaded = false;

  const setExpanded = (on) => {
    root.classList.toggle("is-expanded", on);
    toggleBtn.setAttribute("aria-expanded", on ? "true" : "false");
  };

  const clearCollapse = () => {
    if (!collapseTimer) return;
    clearTimeout(collapseTimer);
    collapseTimer = 0;
  };

  const scheduleCollapse = () => {
    clearCollapse();
    collapseTimer = window.setTimeout(() => {
      collapseTimer = 0;
      if (root.matches(":hover") || root.matches(":focus-within")) return;
      root.classList.remove("is-hot");
      if (!coarsePointer()) setExpanded(false);
    }, COLLAPSE_DELAY_MS);
  };

  if (iframe) {
    iframe.addEventListener("load", () => {
      iframeLoaded = true;
      fallback.classList.remove("is-visible");
    });
    // Cross-origin frames still fire load; if the embed stays blank the
    // fallback link remains available under the frame.
    window.setTimeout(() => {
      if (!iframeLoaded) fallback.classList.add("is-visible");
    }, 8000);
  }

  root.addEventListener("pointerenter", () => {
    if (root.classList.contains("is-hidden") || coarsePointer()) return;
    clearCollapse();
    root.classList.add("is-hot");
    setExpanded(true);
  });
  root.addEventListener("pointerleave", () => {
    if (coarsePointer()) return;
    scheduleCollapse();
  });
  root.addEventListener("focusin", () => {
    if (root.classList.contains("is-hidden") || coarsePointer()) return;
    clearCollapse();
    root.classList.add("is-hot");
    setExpanded(true);
  });
  root.addEventListener("focusout", (event) => {
    if (coarsePointer()) return;
    if (root.contains(event.relatedTarget)) return;
    scheduleCollapse();
  });

  const toggleFromTap = (event) => {
    if (!coarsePointer()) return;
    if (event.target.closest(".gulag-chart-open, .gulag-chart-fallback a")) return;
    event.preventDefault();
    setExpanded(!root.classList.contains("is-expanded"));
  };

  bar.addEventListener("click", toggleFromTap);
  toggleBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    setExpanded(!root.classList.contains("is-expanded"));
  });

  document.addEventListener("pointerdown", (event) => {
    if (!coarsePointer()) return;
    if (!root.classList.contains("is-expanded")) return;
    if (root.contains(event.target)) return;
    setExpanded(false);
  });

  const refresh = () => syncVisibility(root);
  const classWatch = new MutationObserver(refresh);
  classWatch.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  classWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  const splashWatch = new MutationObserver(refresh);
  splashWatch.observe(document.body, { childList: true });
  window.addEventListener("hashchange", refresh);

  refresh();
}
