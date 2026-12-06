// On-device AI, in a background worker. A small open model (Qwen2.5 0.5B
// Instruct, Apache-2.0) is downloaded once from Hugging Face into the
// browser's cache and runs here: on the GPU through WebGPU where the browser
// has it, otherwise on the CPU through WebAssembly. Post text never leaves
// the device.
import { env, pipeline, type TextGenerationPipeline } from '@huggingface/transformers';

export const MODEL = 'onnx-community/Qwen2.5-0.5B-Instruct';

export type AiTask = 'translate' | 'summarise' | 'reply';
export type AiRequest = { id: number; task: AiTask; text: string; lang?: string };
export type AiMessage =
  | { type: 'progress'; loaded: number; total: number }
  | { type: 'ready'; device: 'webgpu' | 'wasm' }
  | { type: 'result'; id: number; text: string }
  | { type: 'error'; id?: number; message: string };

// The runtime's WebAssembly files come from this site (scripts/copy-ort.mjs),
// loaded directly rather than as blob: URLs, so the CSP needs no blob: scripts.
const safariOld = /^((?!chrome|android).)*safari/i.test(navigator.userAgent) && !('gpu' in navigator);
const flavour = safariOld ? '' : '.asyncify';
env.useWasmCache = false;
env.allowLocalModels = false;
if (env.backends.onnx.wasm) {
  env.backends.onnx.wasm.wasmPaths = { mjs: `/ort/ort-wasm-simd-threaded${flavour}.mjs`, wasm: `/ort/ort-wasm-simd-threaded${flavour}.wasm` };
}

let generator: Promise<TextGenerationPipeline> | null = null;
const post = (m: AiMessage) => (self as unknown as Worker).postMessage(m);

async function hasWebGpu() {
  try { return !!(await (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu?.requestAdapter()); } catch { return false; }
}

function load(): Promise<TextGenerationPipeline> {
  generator ??= (async () => {
    const gpu = await hasWebGpu();
    const files = new Map<string, { loaded: number; total: number }>();
    const g = await pipeline('text-generation', MODEL, {
      device: gpu ? 'webgpu' : 'wasm',
      dtype: gpu ? 'q4f16' : 'q8',
      progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => {
        if (p.status !== 'progress' || !p.file) return;
        files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
        let loaded = 0, total = 0;
        for (const f of files.values()) { loaded += f.loaded; total += f.total; }
        post({ type: 'progress', loaded, total });
      },
    });
    post({ type: 'ready', device: gpu ? 'webgpu' : 'wasm' });
    return g as TextGenerationPipeline;
  })();
  generator.catch(() => { generator = null; });
  return generator;
}

const LANGS: Record<string, string> = {
  en: 'English', hi: 'Hindi', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', it: 'Italian', ru: 'Russian',
  ja: 'Japanese', ko: 'Korean', zh: 'Chinese', ar: 'Arabic', bn: 'Bengali', ur: 'Urdu', ta: 'Tamil', te: 'Telugu',
  mr: 'Marathi', gu: 'Gujarati', pa: 'Punjabi', id: 'Indonesian', tr: 'Turkish', vi: 'Vietnamese', th: 'Thai', nl: 'Dutch', pl: 'Polish',
};
export const languageName = (code: string) => LANGS[code.toLowerCase().split('-')[0]] ?? 'English';

function prompt(r: AiRequest): { system: string; user: string; max: number } {
  const text = r.text.slice(0, 2000);
  switch (r.task) {
    case 'translate':
      return { system: 'You are a translator. Reply with the translation only, keeping links and hashtags as they are.', user: `Translate into ${languageName(r.lang ?? 'en')}:\n\n${text}`, max: 300 };
    case 'summarise':
      return { system: 'You summarise social media posts in one or two short, neutral sentences. Reply with the summary only.', user: text, max: 90 };
    case 'reply':
      return { system: 'You suggest a short, friendly, relevant reply to a social media post, in the language of the post. One sentence, no hashtags. Reply with the suggestion only.', user: text, max: 60 };
  }
}

self.onmessage = async (e: MessageEvent<AiRequest | { type: 'load' }>) => {
  const r = e.data;
  if ('type' in r) { try { await load(); } catch (err) { post({ type: 'error', message: (err as Error).message }); } return; }
  try {
    const g = await load();
    const p = prompt(r);
    const out = await g([{ role: 'system', content: p.system }, { role: 'user', content: p.user }], { max_new_tokens: p.max, do_sample: false });
    const msgs = (out as unknown as { generated_text: { role: string; content: string }[] }[])[0].generated_text;
    post({ type: 'result', id: r.id, text: msgs[msgs.length - 1].content.trim() });
  } catch (err) {
    post({ type: 'error', id: r.id, message: (err as Error).message });
  }
};
