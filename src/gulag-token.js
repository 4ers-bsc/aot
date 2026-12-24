// $GULAG SPL token mint (base58). Read from VITE_GULAG_TOKEN, then the
// pre-rebrand VITE_FIGHT10_TOKEN, then the legacy VITE_FIGHT10_MINT name the
// earlier Solana build used (the Eth→Solana round-trip renamed the var; a
// deployment still setting the old name would otherwise fall through to the
// placeholder and hide the balance entirely), then the live mint as a
// built-in default so the client always has a real mint even with no env
// configured. A base58 mint is public, so shipping it is safe.
export const GULAG_TOKEN =
  import.meta.env?.VITE_GULAG_TOKEN?.trim()
  || import.meta.env?.VITE_FIGHT10_TOKEN?.trim()
  || import.meta.env?.VITE_FIGHT10_MINT?.trim()
  || "3RgkLMuUGX9vcNp4SbxTmMDBDmn4fRrEAobMhWZWpump";

export function gulagMintConfigured(mint = GULAG_TOKEN) {
  return Boolean(mint) && !String(mint).startsWith("<");
}

// DEX Screener page for $GULAG — override with VITE_DEXSCREENER_URL; defaults
// to the token's DEX Screener page once the mint is configured, the DEX Screener
// home before launch.
export const DEXSCREENER_URL =
  import.meta.env?.VITE_DEXSCREENER_URL?.trim() ||
  (gulagMintConfigured()
    ? `https://dexscreener.com/solana/${GULAG_TOKEN}`
    : "https://dexscreener.com");

// Dark embed of the same mint. trades/info off keeps the compact card readable.
export function gulagChartEmbedUrl(mint = GULAG_TOKEN) {
  if (!gulagMintConfigured(mint)) return "";
  return `https://dexscreener.com/solana/${encodeURIComponent(mint)}?embed=1&theme=dark&trades=0&info=0`;
}
