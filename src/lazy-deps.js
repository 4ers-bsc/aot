// This module is excluded from obfuscation (see vite.config.js). The
// obfuscator rewrites string literals into decoder lookups, and a dynamic
// import() whose specifier is no longer a literal can't be analyzed by the
// bundler — it would ship to the browser as a bare import("@solana/web3.js")
// and fail
// to resolve. Keeping the import() literals in this tiny unobfuscated module
// (it contains nothing but public package names) lets Vite code-split each
// library into its own locally served chunk, fetched lazily on first use.
export const importSolanaWeb3 = () => import("@solana/web3.js");
export const importSplToken = () => import("@solana/spl-token");
// @solana/spl-token references a bare global `Buffer` at module-evaluation time
// (e.g. `Buffer.from(...)` for its discriminators). Browsers have no such
// global, so the chunk throws `ReferenceError: Buffer is not defined` on import
// unless we install a Buffer polyfill first — see loadSolana() in main.js. Kept
// here (unobfuscated) so this import() literal stays code-splittable too.
export const importBuffer = () => import("buffer");
export const importDevtoolsDetector = () => import("devtools-detector");
// ethers is only needed for the X Layer (EVM) payment path. Kept as a literal
// import() here so the obfuscator cannot break Vite's code-split.
export const importEthers = () => import("ethers");
