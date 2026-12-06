// Which on-device model this browser uses. Shared by the page and the AI
// worker; it must not import the AI runtime itself.
export type Engine = { device: 'webgpu' | 'wasm'; model: string; dtype: 'q4f16' | 'q4' | 'q8'; translate: boolean };
export const GPU_MODEL = 'onnx-community/gemma-3-1b-it-ONNX';
export const CPU_MODEL = 'onnx-community/Qwen3-0.6B-ONNX';

type Gpu = { requestAdapter(): Promise<{ features: { has(f: string): boolean } } | null> };
/** Picks the model for this browser. Runs in the page and in the worker. */
export async function pickEngine(): Promise<Engine> {
  let adapter = null;
  try { adapter = await (navigator as Navigator & { gpu?: Gpu }).gpu?.requestAdapter() ?? null; } catch { /* no WebGPU */ }
  if (adapter) return { device: 'webgpu', model: GPU_MODEL, dtype: adapter.features.has('shader-f16') ? 'q4f16' : 'q4', translate: true };
  return { device: 'wasm', model: CPU_MODEL, dtype: 'q8', translate: false };
}
