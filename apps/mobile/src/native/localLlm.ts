// On-device inference via llama.rn (llama.cpp). One model loaded at a time;
// unloaded on memory pressure or when the user switches models.
import { initLlama, releaseAllLlama, LlamaContext } from 'llama.rn';
import type { ChatMessage } from '../core/api';

let ctx: LlamaContext | null = null;
let loadedSlug: string | null = null;
let busy = false;

export interface LocalResult {
  text: string;
  tokensPredicted: number;
  tokensPerSecond: number | null;
  stopped: boolean;
}

export async function load(slug: string, path: string, onProgress?: (pct: number) => void): Promise<void> {
  if (loadedSlug === slug && ctx) return;
  await unload();
  ctx = await initLlama({ model: path, n_ctx: 4096, n_gpu_layers: 99, use_mlock: false }, onProgress);
  loadedSlug = slug;
}

export async function unload(): Promise<void> {
  if (ctx) {
    await ctx.release();
    ctx = null;
    loadedSlug = null;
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

export async function stop(): Promise<void> {
  if (ctx && busy) await ctx.stopCompletion();
}

/** Releases everything (memory warning / app termination). */
export async function releaseAll(): Promise<void> {
  ctx = null;
  loadedSlug = null;
  await releaseAllLlama();
}
