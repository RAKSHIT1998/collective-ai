// On-device inference via llama.rn (llama.cpp). One model loaded at a time;
// unloaded on memory pressure or when the user switches models.
import { initLlama, releaseAllLlama, LlamaContext } from 'llama.rn';
import type { ChatMessage } from '../core/api';
import type { Acceleration } from '../core/acceleration';

let ctx: LlamaContext | null = null;
let loadedSlug: string | null = null;
let busy = false;
let accel: Acceleration | null = null;

/** Which processor the loaded model runs on (null when nothing is loaded). */
export const acceleration = (): Acceleration | null => accel;

export interface LocalResult {
  text: string;
  tokensPredicted: number;
  tokensPerSecond: number | null;
  stopped: boolean;
}

export async function load(slug: string, path: string, onProgress?: (pct: number) => void): Promise<void> {
  if (loadedSlug === slug && ctx) return;
  await unload();
  // Offload every layer to the GPU (Metal on iOS, OpenCL on Adreno). Some
  // GPU drivers fail to initialise; then reload on the CPU rather than fail.
  try {
    ctx = await initLlama({ model: path, n_ctx: 4096, n_gpu_layers: 99, use_mlock: false }, onProgress);
    accel = { gpu: ctx.gpu, devices: ctx.devices ?? [], reason: ctx.reasonNoGPU ?? '', fellBack: false };
  } catch (gpuErr) {
    ctx = await initLlama({ model: path, n_ctx: 4096, n_gpu_layers: 0, use_mlock: false }, onProgress);
    accel = { gpu: false, devices: [], reason: `GPU failed to start: ${String((gpuErr as Error)?.message ?? gpuErr).slice(0, 120)}`, fellBack: true };
  }
  loadedSlug = slug;
}

export async function unload(): Promise<void> {
  if (ctx) {
    await ctx.release();
    ctx = null;
    loadedSlug = null;
    accel = null;
  }
}

export const isLoaded = (slug: string) => loadedSlug === slug && ctx !== null;

/** Streams tokens to onToken. Returns when finished or stopped. */
export async function generate(messages: ChatMessage[], onToken: (t: string) => void, maxTokens = 512): Promise<LocalResult> {
  if (!ctx) throw new Error('No local model is loaded.');
  if (busy) throw new Error('The local model is already generating.');
  busy = true;
  let stopped = false;
  try {
    const res = await ctx.completion({ messages, n_predict: maxTokens, temperature: 0.7, top_p: 0.9 }, (d) => {
      if (d.token) onToken(d.token);
    });
    stopped = !res.stopped_eos && !res.stopped_limit;
    return {
      text: res.text,
      tokensPredicted: res.tokens_predicted,
      tokensPerSecond: res.timings?.predicted_per_second ?? null,
      stopped,
    };
  } finally {
    busy = false;
  }
}

/**
 * Generation for the phone worker: honours the job's parameters and an abort
 * signal (coordinator cancel, or the phone becoming ineligible).
 */
export async function generateForWorker(
  slug: string,
  messages: ChatMessage[],
  params: { max_tokens: number; temperature?: number; top_p?: number; stop?: string[]; seed?: number },
  onToken: (t: string) => void,
  signal: AbortSignal,
): Promise<{ finishReason: string; promptTokens: number; completionTokens: number; tokensPerSecond: number | null }> {
  if (!ctx || loadedSlug !== slug) throw new Error('The contributed model is not loaded.');
  if (busy) throw new Error('The local model is busy with your own chat.');
  busy = true;
  const onAbort = () => { void ctx?.stopCompletion(); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await ctx.completion({
      messages, n_predict: params.max_tokens, temperature: params.temperature ?? 0.7, top_p: params.top_p ?? 0.95,
      stop: params.stop, seed: params.seed,
    }, (d) => { if (d.token && !signal.aborted) onToken(d.token); });
    if (signal.aborted) throw new Error('aborted');
    return {
      finishReason: res.stopped_limit ? 'length' : 'stop',
      promptTokens: res.tokens_evaluated,
      completionTokens: res.tokens_predicted,
      tokensPerSecond: res.timings?.predicted_per_second ?? null,
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    busy = false;
  }
}

export async function stop(): Promise<void> {
  if (ctx && busy) await ctx.stopCompletion();
}

/** Releases everything (memory warning / app termination). */
export async function releaseAll(): Promise<void> {
  ctx = null;
  loadedSlug = null;
  accel = null;
  await releaseAllLlama();
}
