declare module "wasm:sqlite" { const s: string; export default s }
declare module "wasm:zstd" { const s: string; export default s }
declare module "zstd-module" { export function initialize(load: () => Promise<ArrayBuffer | Uint8Array>): Promise<void> }
