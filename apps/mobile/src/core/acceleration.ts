// Which processor runs a model on this phone, and which models a phone GPU
// can actually accelerate. Pure functions: no native imports, unit-tested.
//
// llama.rn uses Metal on iPhones (Apple7 GPU or newer) for every
// quantization. On Android it uses OpenCL on Qualcomm Adreno GPUs (700
// series and newer), but llama.cpp's OpenCL backend only accelerates Q4_0
// and Q6_K weights; other quantizations (Q4_K_M) run mostly on the CPU.

export interface Acceleration {
  /** True when llama.rn offloaded layers to a GPU. */
  gpu: boolean;
  /** Backend devices llama.rn reports (e.g. an OpenCL or Metal device). */
  devices: string[];
  /** Why no GPU is used, as reported by llama.rn or by our CPU fallback. */
  reason: string;
  /** True when GPU initialisation failed and the model was reloaded on the CPU. */
  fellBack: boolean;
}

const ANDROID_GPU_QUANTS = new Set(['Q4_0', 'Q6_K']);

/** Whether a phone GPU on this platform accelerates this quantization. */
export function gpuReadyQuant(platform: string, quantization: string): boolean {
  const q = quantization.toUpperCase();
  if (platform === 'ios') return true;
  if (platform === 'android') return ANDROID_GPU_QUANTS.has(q);
  return false;
}

/** Short label for the UI: "GPU (…)" or "CPU (reason)". */
export function accelerationLabel(a: Acceleration | null): string {
  if (!a) return 'Not loaded';
  if (a.gpu) return a.devices.length ? `GPU (${a.devices.join(', ')})` : 'GPU';
  return a.reason ? `CPU (${a.reason})` : 'CPU';
}

/**
 * Tags sent to the coordinator in heartbeats so operators can see which
 * phones use their GPU. They are claims, used for display only: the
 * scheduler ranks workers by throughput it measures itself.
 */
export function acceleratorTags(platform: string, a: Acceleration | null): string[] {
  if (!a) return [];
  if (!a.gpu) return ['cpu'];
  const api = platform === 'ios' ? 'metal' : platform === 'android' ? 'opencl' : 'gpu';
  const tags = ['gpu', api];
  if (a.devices.some((d) => /^HTP/i.test(d))) tags.push('hexagon-npu');
  return tags;
}
