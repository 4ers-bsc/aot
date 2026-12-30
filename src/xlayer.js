// OKX X Layer payment chain. Disabled until the token and escrow addresses
// are set. Chain IDs and public RPCs come from OKX's official X Layer docs
// (mainnet 196 / https://rpc.xlayer.tech, testnet 1952 /
// https://testrpc.xlayer.tech/terigon) and can be overridden by env.
import { importEthers } from "./lazy-deps.js";

const MAINNET = {
  key: "mainnet",
  name: "X Layer",
  chainId: 196,
  chainIdHex: "0xc4",
  rpcUrl: "https://rpc.xlayer.tech",
  explorerBase: "https://www.okx.com/web3/explorer/xlayer",
  nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
};
const TESTNET = {
  key: "testnet",
  name: "X Layer Testnet",
  chainId: 1952,
  chainIdHex: "0x7a0",
  rpcUrl: "https://testrpc.xlayer.tech/terigon",
  explorerBase: "https://www.okx.com/web3/explorer/xlayer-test",
  nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
};

function env(name) {
  return (import.meta.env?.[name] ?? "").toString().trim();
}

const networkKey = (env("VITE_XLAYER_NETWORK") || "testnet").toLowerCase();
const base = networkKey === "mainnet" ? MAINNET : TESTNET;
const chainIdOverride = Number(env("VITE_XLAYER_CHAIN_ID"));

export const XLAYER = {
  ...base,
  chainId: Number.isInteger(chainIdOverride) && chainIdOverride > 0 ? chainIdOverride : base.chainId,
  chainIdHex: Number.isInteger(chainIdOverride) && chainIdOverride > 0
    ? "0x" + chainIdOverride.toString(16)
    : base.chainIdHex,
  rpcUrl: env("VITE_XLAYER_RPC_URL") || base.rpcUrl,
};

export const XLAYER_TOKEN = env("VITE_XLAYER_TOKEN") || "<XLAYER_TOKEN_ADDRESS>";
export const XLAYER_ESCROW = env("VITE_XLAYER_ESCROW_WALLET") || "<XLAYER_ESCROW_WALLET>";
export let XLAYER_DECIMALS = Number(env("VITE_XLAYER_DECIMALS") || 18);

const ERC20_ABI = [
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function transfer(address to, uint256 amount) returns (bool)",
];

export function isEvmAddress(value) {
  return /^0x[0-9a-fA-F]{40}$/.test(String(value || "").trim());
}

export function xlayerConfigured() {
  return isEvmAddress(XLAYER_TOKEN) && isEvmAddress(XLAYER_ESCROW);
}

export function xlayerTxUrl(hash) {
  return `${XLAYER.explorerBase}/tx/${encodeURIComponent(String(hash).split(":").pop())}`;
}
export function xlayerAddrUrl(addr) {
  return `${XLAYER.explorerBase}/address/${encodeURIComponent(String(addr).split(":").pop())}`;
}
export function xlayerBuyUrl() {
  return env("VITE_XLAYER_BUY_GULAG_URL")
    || (isEvmAddress(XLAYER_TOKEN) ? `${XLAYER.explorerBase}/token/${XLAYER_TOKEN}` : XLAYER.explorerBase);
}
export function xlayerDexUrl() {
  return env("VITE_XLAYER_DEXSCREENER_URL")
    || (isEvmAddress(XLAYER_TOKEN) ? `https://dexscreener.com/xlayer/${XLAYER_TOKEN}` : "https://dexscreener.com");
}

let ethersPromise = null;
export function loadEthers() {
  if (!ethersPromise) {
    ethersPromise = importEthers().catch((err) => {
      ethersPromise = null;
      throw new Error("Could not load the X Layer libraries — check your connection and try again.");
    });
  }
  return ethersPromise;
}

// EIP-6963 providers, plus the legacy window.ethereum fallback.
const announced = [];
let eip6963Started = false;
export function startEip6963() {
  if (eip6963Started || typeof window === "undefined") return;
  eip6963Started = true;
  window.addEventListener("eip6963:announceProvider", (event) => {
    const detail = event.detail;
    if (!detail?.provider) return;
    if (announced.some((p) => p.info?.uuid === detail.info?.uuid)) return;
    announced.push(detail);
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

export function listEvmProviders() {
  startEip6963();
  const list = announced.map((d) => ({
    id: d.info?.uuid || d.info?.rdns || d.info?.name,
    name: d.info?.name || "EVM wallet",
    provider: d.provider,
  }));
  if (!list.length && window.ethereum) {
    list.push({ id: "injected", name: window.ethereum.isOkxWallet || window.okxwallet ? "OKX Wallet" : "Browser wallet", provider: window.ethereum });
  }
  return list;
}

let selectedProvider = null;
export function getEvmProvider() {
  if (selectedProvider) return selectedProvider;
  const list = listEvmProviders();
  return list[0]?.provider || null;
}
export function setEvmProvider(provider) {
  selectedProvider = provider || null;
}

function parseChainId(value) {
  if (typeof value === "string" && value.startsWith("0x")) return Number.parseInt(value, 16);
  return Number(value);
}

export async function ensureXLayer(provider) {
  const current = await provider.request({ method: "eth_chainId" });
  if (parseChainId(current) === XLAYER.chainId) return;
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: XLAYER.chainIdHex }],
    });
  } catch (err) {
    if (err?.code !== 4902) throw err;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: XLAYER.chainIdHex,
        chainName: XLAYER.name,
        nativeCurrency: XLAYER.nativeCurrency,
        rpcUrls: [XLAYER.rpcUrl],
        blockExplorerUrls: [XLAYER.explorerBase],
      }],
    });
  }
  const after = await provider.request({ method: "eth_chainId" });
  if (parseChainId(after) !== XLAYER.chainId) {
    throw new Error(`Switch your wallet to ${XLAYER.name} (chain id ${XLAYER.chainId}) and try again.`);
  }
}

export async function connectEvmWallet() {
  const provider = getEvmProvider();
  if (!provider) throw new Error("No EVM wallet found. Install OKX Wallet, MetaMask, or Rabby.");
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  const address = accounts?.[0];
  if (!address) throw new Error("Wallet did not return an account.");
  await ensureXLayer(provider);
  return { provider, address: address.toLowerCase() };
}

export async function readXlayerBalance(address) {
  if (!xlayerConfigured()) return 0n;
  const ethers = await loadEthers();
  const provider = new ethers.JsonRpcProvider(XLAYER.rpcUrl, XLAYER.chainId, { staticNetwork: true });
  const token = new ethers.Contract(XLAYER_TOKEN, ERC20_ABI, provider);
  try {
    const decimals = Number(await token.decimals());
    if (Number.isInteger(decimals) && decimals >= 0) XLAYER_DECIMALS = decimals;
  } catch (_) { /* keep the seed decimals */ }
  return BigInt(await token.balanceOf(address));
}

export async function depositXlayer(fromAddress, amountRaw) {
  const { provider, address } = await connectEvmWallet();
  if (address !== String(fromAddress).toLowerCase()) {
    throw new Error("Wrong wallet — switch back to your signed-in wallet to deposit.");
  }
  const ethers = await loadEthers();
  const browser = new ethers.BrowserProvider(provider);
  const signer = await browser.getSigner();
  const token = new ethers.Contract(XLAYER_TOKEN, ERC20_ABI, signer);
  const tx = await token.transfer(XLAYER_ESCROW, amountRaw);
  return { hash: tx.hash.toLowerCase(), wait: () => tx.wait() };
}

const CHAIN_KEY = "gulag_pay_chain";
export function readSelectedChain() {
  try {
    const saved = localStorage.getItem(CHAIN_KEY);
    if (saved === "xlayer" && xlayerConfigured()) return "xlayer";
  } catch (_) { /* private mode */ }
  return "solana";
}
export function saveSelectedChain(chain) {
  try { localStorage.setItem(CHAIN_KEY, chain === "xlayer" ? "xlayer" : "solana"); } catch (_) {}
}
