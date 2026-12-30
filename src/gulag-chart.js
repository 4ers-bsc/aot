// Compact $GULAG stats widget. Desktop: pinned to the right edge. Mobile:
// docked as a bottom strip so it never covers the header or hero title.
// Shows live market cap, price, and holders. Hidden during splash, intro,
// matches, admin, and maintenance so it never covers gameplay or those overlays.

import { DEXSCREENER_URL, GULAG_TOKEN, gulagMintConfigured } from "./gulag-token.js";
import { readSelectedChain, xlayerConfigured, xlayerDexUrl, XLAYER_TOKEN } from "./xlayer.js";

const ROOT_ID = "gulagChart";
const POLL_MS = 45_000;
const FETCH_MS = 8_000;

function isAdminHash() {
  const hash = String(location.hash || "").toLowerCase();
  return hash === "#admin" || hash.startsWith("#admin/");
}

function splashBlocking() {
  const splash = document.getElementById("appLoading");
  return Boolean(splash && splash.isConnected);
}

function shouldHideWidget() {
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

function widgetVisible(root) {
  return Boolean(root)
    && !root.classList.contains("is-hidden")
    && document.visibilityState === "visible"
    && !shouldHideWidget();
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

function finiteNumber(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function formatMarketCap(value) {
  const n = finiteNumber(value);
  if (n == null || n < 0) return "—";
  const trim = (v, digits) => {
    const s = v.toFixed(digits).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
    return s;
  };
  if (n >= 1e9) return `$${trim(n / 1e9, 2)}B`;
  if (n >= 1e6) return `$${trim(n / 1e6, 2)}M`;
  if (n >= 1e3) return `$${trim(n / 1e3, n >= 1e4 ? 1 : 2)}K`;
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

function formatPrice(value) {
  const n = finiteNumber(value);
  if (n == null || n <= 0) return "—";
  if (n >= 1) {
    return `$${n.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
  }
  const digits = n >= 0.01 ? 4 : n >= 0.0001 ? 6 : 8;
  const raw = n.toFixed(digits).replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
  return `$${raw}`;
}

function formatHolders(value) {
  const n = finiteNumber(value);
  if (n == null || n < 0) return "—";
  return Math.round(n).toLocaleString("en-US");
}

async function getJson(url) {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), FETCH_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

function pickDexScreenerPair(payload, mint) {
  const pairs = Array.isArray(payload?.pairs) ? payload.pairs : [];
  const sol = pairs.filter((pair) => {
    const want = readSelectedChain() === "xlayer" ? "xlayer" : "solana";
    if (String(pair?.chainId || "").toLowerCase() !== want) return false;
    const base = String(pair?.baseToken?.address || "");
    if (!base) return true;
    return want === "xlayer" ? base.toLowerCase() === String(mint).toLowerCase() : base === mint;
  });
  sol.sort((a, b) => (finiteNumber(b?.liquidity?.usd) || 0) - (finiteNumber(a?.liquidity?.usd) || 0));
  return sol[0] || null;
}

function pickJupiterToken(payload, mint) {
  const rows = Array.isArray(payload) ? payload : [];
  return rows.find((row) => String(row?.id || "") === mint) || rows[0] || null;
}

function pickGeckoPool(payload) {
  const pools = Array.isArray(payload?.data) ? payload.data : [];
  pools.sort((a, b) => (finiteNumber(b?.attributes?.reserve_in_usd) || 0) - (finiteNumber(a?.attributes?.reserve_in_usd) || 0));
  return pools[0]?.attributes || null;
}

async function fetchLiveStats(mint) {
  const encoded = encodeURIComponent(mint);
  const [dex, jup, geckoPools, rug] = await Promise.all([
    getJson(`https://api.dexscreener.com/latest/dex/tokens/${encoded}`),
    readSelectedChain() === "xlayer" ? Promise.resolve(null) : getJson(`https://lite-api.jup.ag/tokens/v2/search?query=${encoded}`),
    getJson(`https://api.geckoterminal.com/api/v2/networks/${readSelectedChain() === "xlayer" ? "x-layer" : "solana"}/tokens/${encoded}/pools`),
    readSelectedChain() === "xlayer" ? Promise.resolve(null) : getJson(`https://api.rugcheck.xyz/v1/tokens/${encoded}/report`),
  ]);

  const pair = pickDexScreenerPair(dex, mint);
  const jupToken = pickJupiterToken(jup, mint);
  const gecko = pickGeckoPool(geckoPools);

  const marketCap =
    finiteNumber(pair?.marketCap)
    ?? finiteNumber(pair?.fdv)
    ?? finiteNumber(jupToken?.mcap)
    ?? finiteNumber(jupToken?.fdv)
    ?? finiteNumber(gecko?.market_cap_usd)
    ?? finiteNumber(gecko?.fdv_usd);

  const price =
    finiteNumber(pair?.priceUsd)
    ?? finiteNumber(jupToken?.usdPrice)
    ?? finiteNumber(gecko?.base_token_price_usd)
    ?? finiteNumber(rug?.price);

  const holders =
    finiteNumber(jupToken?.holderCount)
    ?? finiteNumber(rug?.totalHolders);

  return { marketCap, price, holders };
}

function metricRow(label) {
  const row = document.createElement("div");
  row.className = "gulag-chart-metric";
  const name = document.createElement("span");
  name.className = "gulag-chart-metric-label";
  name.textContent = label;
  const value = document.createElement("span");
  value.className = "gulag-chart-metric-value";
  value.textContent = "—";
  row.append(name, value);
  return { row, value };
}

export function initGulagChart() {
  if (document.getElementById(ROOT_ID)) return;

  const xlayer = readSelectedChain() === "xlayer";
  const mintReady = xlayer ? xlayerConfigured() : gulagMintConfigured();
  const pageUrl = xlayer ? xlayerDexUrl() : DEXSCREENER_URL;
  const mint = xlayer ? XLAYER_TOKEN : GULAG_TOKEN;

  const root = document.createElement("aside");
  root.id = ROOT_ID;
  root.className = "gulag-chart is-hidden";
  root.setAttribute("aria-label", "$GULAG market stats");

  const bar = document.createElement("div");
  bar.className = "gulag-chart-bar";

  const brand = document.createElement("span");
  brand.className = "gulag-chart-brand";

  const coin = document.createElement("img");
  coin.className = "gulag-chart-coin";
  coin.src = "/gulag-coin-128.png";
  coin.alt = "$GULAG";
  coin.width = 16;
  coin.height = 16;

  const title = document.createElement("span");
  title.className = "gulag-chart-title";
  title.textContent = "$GULAG";
  brand.append(coin, title);

  const openBtn = openLink(pageUrl, "gulag-chart-open", "Open $GULAG on DexScreener");
  openBtn.title = "Open on DexScreener";
  openBtn.innerHTML =
    '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">' +
    '<path d="M6.5 3.5H3.5A1 1 0 0 0 2.5 4.5v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V9.5"/>' +
    '<path d="M9.5 2.5h4v4"/>' +
    '<path d="M13.5 2.5 7.5 8.5"/>' +
    "</svg>";

  bar.append(brand, openBtn);

  const metrics = document.createElement("div");
  metrics.className = "gulag-chart-metrics";
  const mc = metricRow("MC");
  const price = metricRow("Price");
  const holders = metricRow("Holders");
  metrics.append(mc.row, price.row, holders.row);

  root.append(bar, metrics);
  document.body.appendChild(root);

  let pollTimer = 0;
  let inflight = false;
  let lastOk = { marketCap: null, price: null, holders: null };

  const render = (stats) => {
    mc.value.textContent = formatMarketCap(stats.marketCap);
    price.value.textContent = formatPrice(stats.price);
    holders.value.textContent = formatHolders(stats.holders);
  };

  const refreshStats = async () => {
    if (!mintReady || inflight || !widgetVisible(root)) return;
    inflight = true;
    try {
      const next = await fetchLiveStats(mint);
      lastOk = {
        marketCap: next.marketCap ?? lastOk.marketCap,
        price: next.price ?? lastOk.price,
        holders: next.holders ?? lastOk.holders,
      };
      render(lastOk);
    } finally {
      inflight = false;
    }
  };

  const stopPoll = () => {
    if (!pollTimer) return;
    window.clearInterval(pollTimer);
    pollTimer = 0;
  };

  const startPoll = () => {
    if (pollTimer || !widgetVisible(root)) return;
    refreshStats();
    pollTimer = window.setInterval(refreshStats, POLL_MS);
  };

  const sync = () => {
    const hide = shouldHideWidget();
    root.classList.toggle("is-hidden", hide);
    root.setAttribute("aria-hidden", hide ? "true" : "false");
    if (widgetVisible(root)) startPoll();
    else stopPoll();
  };

  const classWatch = new MutationObserver(sync);
  classWatch.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  classWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  const splashWatch = new MutationObserver(sync);
  splashWatch.observe(document.body, { childList: true });
  window.addEventListener("hashchange", sync);
  document.addEventListener("visibilitychange", sync);

  sync();
}
