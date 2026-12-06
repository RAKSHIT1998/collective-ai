# On-device AI

Under every post in the web app, the ✨ button offers three things:

- **Translate** into the browser's language;
- **Summarise** in one or two sentences;
- **Suggest a reply**, which opens the reply box filled in for the person to edit and send (nothing is posted on its own).

## Where it runs

All of it runs **in the person's browser**. No post text, prompt or result
is sent to any server: not the relays, not this project, not an AI company.
That is the point: it fits a network where nobody in the middle reads your
posts.

- Model: [Qwen2.5 0.5B Instruct](https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct)
  (Apache-2.0), in ONNX form.
  - On the GPU through WebGPU, with 4-bit weights (about 480 MB).
  - Otherwise on the CPU through WebAssembly, with 8-bit weights (about 510 MB).
- Runtime: [Transformers.js](https://github.com/huggingface/transformers.js) 4.3.2
  and ONNX Runtime Web. They run in a Web Worker, so the page stays responsive.
  - The WebAssembly runtime files are served from this site (`/ort/`, copied
    by `apps/web/scripts/copy-ort.mjs` at build time).
- Download: the model is downloaded from huggingface.co **once**, only after
  the person agrees in a dialog that states the size. After that the browser
  cache keeps it, and it works offline.
- Content Security Policy: it adds `'wasm-unsafe-eval'`, which allows
  compiling WebAssembly but not JavaScript `eval`, and `worker-src 'self'`.
  No third-party script is loaded.

## Honest limits

- It is a **small** model. Translations of rare languages, long posts and
  sarcasm can come out wrong. Every result is labelled "On-device AI · can
  be wrong".
- The first use needs a large download. On the CPU path, an answer can take
  from several seconds to a minute on an ordinary laptop.
  - Phones with little memory may not manage it at all; the error is then
    shown in place of the result.
- Posts are cut to 2000 characters before they reach the model.
- This is **not** the GPU worker network. The coordinator's paid,
  distributed inference is a separate part of the project and is not part
  of the free deployment.
