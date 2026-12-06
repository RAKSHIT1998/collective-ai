// Copies the ONNX Runtime WebAssembly files into public/ort/, so the
// on-device AI loads them from this site instead of a third-party CDN.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const from = join(here, '../node_modules/onnxruntime-web/dist');
const to = join(here, '../public/ort');
mkdirSync(to, { recursive: true });
for (const f of ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
  copyFileSync(join(from, f), join(to, f));
}
