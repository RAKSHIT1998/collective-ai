# On-device AI

Under every post in the web app, the ✨ button offers three things:

- **Translate** into the browser's language (browsers with WebGPU only; see below);
- **Summarise** in one short sentence;
- **Suggest a reply**, which opens the reply box filled in, for the person to
  edit and send (nothing is posted on its own).

## Where it runs

All of it runs **in the person's browser**. No post text, prompt or result
is sent to any server: not the relays, not this project, not an AI company.
That fits a network where nobody in the middle reads your posts.

- Runtime: [Transformers.js](https://github.com/huggingface/transformers.js)
  4.3.2 with ONNX Runtime Web, in a Web Worker so the page stays responsive.
  The WebAssembly runtime files are served from this site (`/ort/`, copied by
  `apps/web/scripts/copy-ort.mjs` at build time).
- Model, chosen per browser (`apps/web/lib/ai/engine.ts`):

  | Browser | Model | Download | Tasks |
  |---|---|---|---|
  | With WebGPU and 16-bit shaders | [Gemma 3 1B instruction-tuned](https://huggingface.co/onnx-community/gemma-3-1b-it-ONNX), 4-bit (`q4f16`), Gemma Terms of Use | about 790 MB | all three |
  | With WebGPU, no 16-bit shaders | the same, `q4` | about 880 MB | all three |
  | No WebGPU (CPU, WebAssembly) | [Qwen3 0.6B](https://huggingface.co/onnx-community/Qwen3-0.6B-ONNX), 8-bit, Apache-2.0 | about 620 MB | summarise, suggest a reply |

- Download: from huggingface.co, **once**, and only after the person agrees in
  a dialog that names the model, its licence and the size. The browser cache
  keeps it, and it then works offline.
- Content Security Policy: adds `'wasm-unsafe-eval'`, which allows compiling
  WebAssembly but not JavaScript `eval`, and `worker-src 'self'`. No
  third-party script is loaded.

## Why these models

Three small models were run on the same real posts from the news bots,
through the same runtime (2026-12-06):

- **Qwen2.5 0.5B**
  - Summaries started with filler such as "This social media post appears to…".
  - Hindi translations were nonsense.
  - Replies ran on into letters.
- **Qwen3 0.6B**
  - Summaries and replies were good.
  - Translations were wrong: it answered a Hindi request in English and a
    Spanish one with "No opciones, notas o traducción."
  - This is why the CPU path offers no translation.
- **Gemma 3 1B (4-bit)**
  - Summaries, replies and Spanish were good.
  - Hindi was mostly right, with an occasional garbled word.
  - About 1.5–2.5 s a task on this machine's CPU through ONNX Runtime for Node.

Gemma can't be the CPU model in the browser: ONNX Runtime Web's WebAssembly
build has no `GatherBlockQuantized`, which the 4-bit Gemma uses for its
embedding. The 8-bit Gemma (1.5 GB) is too big a download.

## Verified

Headless Chromium ran the static export against the live relay, with a
labelled test account and a real bot post:

- **CPU path (Qwen3)**
  - The dialog named Qwen3, its licence, the size and that there is no
    translation.
  - Translate was shown as disabled ("needs a GPU browser").
  - The summary was correct, 52 s after the click, including the download and
    start-up.
  - Suggest a reply opened the reply box filled in, 19 s later.
- **WebGPU path (Gemma)**, on the sandbox's *software* GPU (SwiftShader,
  which lacks 16-bit shaders, so `q4` was used)
  - The summary was correct.
  - It took about 9 minutes, because a software GPU is very slow.
- **Not measured:** speed on a real GPU or a phone.

## Honest limits

- These are **small** models. Rare languages, long posts and sarcasm can come
  out wrong. Every result is labelled "On-device AI · can be wrong".
- The first use downloads 620–880 MB. Phones with little memory may not
  manage it at all; the error is then shown in place of the result.
- Posts are cut to 2000 characters before they reach the model.
- This is **not** the GPU worker network. The coordinator's distributed
  inference is a separate part of the project and isn't part of the free
  deployment.
