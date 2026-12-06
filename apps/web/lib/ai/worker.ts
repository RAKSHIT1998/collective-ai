// On-device AI, in a background worker. A small open model is downloaded
// once from Hugging Face into the browser's cache and runs here. Post text
// never leaves the device.
//
// Which model depends on the device, after comparing Qwen2.5 0.5B, Qwen3 0.6B
// and Gemma 3 1B on the same posts:
// - With WebGPU: Google's Gemma 3 1B (instruction-tuned, 4-bit; Gemma Terms
//   of Use). The only one of the three that translated into Hindi usefully.
// - Without: Qwen3 0.6B (8-bit, Apache-2.0) on the CPU. ONNX Runtime Web's
//   CPU build can't run Gemma's 4-bit embedding (GatherBlockQuantized), and
//   Qwen3's translations were wrong, so the CPU path offers no translation.
import { env, pipeline, type TextGenerationPipeline } from '@huggingface/transformers';
import { CPU_MODEL, pickEngine, type Engine } from './engine';

export type AiTask = 'translate' | 'summarise' | 'reply';
export type AiRequest = { id: number; task: AiTask; text: string; lang?: string };
export type AiMessage =
  | { type: 'progress'; loaded: number; total: number }
  | { type: 'ready'; engine: Engine }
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

let engine: Engine | null = null;

function load(): Promise<TextGenerationPipeline> {
  generator ??= (async () => {
    engine = await pickEngine();
    const files = new Map<string, { loaded: number; total: number }>();
    const g = await pipeline('text-generation', engine.model, {
      device: engine.device,
      dtype: engine.dtype,
      progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => {
        if (p.status !== 'progress' || !p.file) return;
        files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
        let loaded = 0, total = 0;
        for (const f of files.values()) { loaded += f.loaded; total += f.total; }
        post({ type: 'progress', loaded, total });
      },
    });
    post({ type: 'ready', engine });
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

// Small models follow one clear instruction with the text fenced off better
// than a system prompt describing a role.
function prompt(r: AiRequest): { user: string; max: number } {
  const fence = `"""\n${r.text.slice(0, 2000)}\n"""`;
  const lang = languageName(r.lang ?? 'en');
  switch (r.task) {
    case 'translate':
      return { user: `Translate the text between the triple quotes into ${lang}. Reply with one translation only: no options, notes or transliteration.\n\n${fence}`, max: 400 };
    case 'summarise':
      return { user: `Summarise the post between the triple quotes in one short sentence. Reply with the summary only.\n\n${fence}`, max: 80 };
    case 'reply':
      return { user: `Write one short, friendly reply that a reader could post under the social media post between the triple quotes, in the language of the post. One sentence, no hashtags. Reply with the reply text only.\n\n${fence}`, max: 60 };
  }
}

/** Drops the labels and quotes small models like to wrap answers in. */
export function tidy(s: string): string {
  return s.trim()
    .replace(/^<think>[\s\S]*?<\/think>\s*/, '')
    .replace(/^(summary|translation|reply|suggested reply|answer)\s*[:：]\s*/i, '')
    .replace(/^"""\s*|\s*"""$/g, '')
    .replace(/(\s+#[\p{L}\p{N}_]+)+\s*$/u, '')
    .replace(/^["“”]+|["“”]+$/g, '')
    .trim();
}

self.onmessage = async (e: MessageEvent<AiRequest | { type: 'load' }>) => {
  const r = e.data;
  if ('type' in r) { try { await load(); } catch (err) { post({ type: 'error', message: (err as Error).message }); } return; }
  try {
    const g = await load();
    if (r.task === 'translate' && !engine?.translate) throw new Error('Translation needs a browser with WebGPU.');
    const p = prompt(r);
    const out = await g([{ role: 'user', content: p.user }], {
      max_new_tokens: p.max, do_sample: false,
      // Qwen3 would otherwise think out loud before answering.
      ...(engine?.model === CPU_MODEL ? { repetition_penalty: 1.15, tokenizer_encode_kwargs: { enable_thinking: false } } : {}),
    });
    const msgs = (out as unknown as { generated_text: { role: string; content: string }[] }[])[0].generated_text;
    post({ type: 'result', id: r.id, text: tidy(msgs[msgs.length - 1].content) });
  } catch (err) {
    post({ type: 'error', id: r.id, message: (err as Error).message });
  }
};
