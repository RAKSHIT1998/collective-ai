// The site's Content Security Policy. It allows no third-party scripts,
// styles or fonts. A server deployment sends it as a header (next.config);
// a static export, served by a CDN that sends no custom headers, carries it in
// a <meta> tag (app/layout.tsx). frame-ancestors only works as a header.
export function contentSecurityPolicy(asMeta = false): string {
  const coordinator = process.env.NEXT_PUBLIC_COORDINATOR_URL ?? 'http://localhost:8080';
  return [
    "default-src 'self'",
    // The community client talks to relays the person chooses, over HTTPS.
    `connect-src 'self' ${coordinator} https:`,
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    // Next's runtime needs inline bootstrap scripts; no third-party scripts.
    // 'wasm-unsafe-eval' lets the on-device AI compile its WebAssembly runtime
    // (served from this site, /ort/); it does not allow JavaScript eval.
    `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ''}`,
    "worker-src 'self'",
    // Video links in posts play in YouTube's privacy-enhanced player.
    'frame-src https://www.youtube-nocookie.com',
    ...(asMeta ? [] : ["frame-ancestors 'none'"]),
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

/** Set (STATIC_EXPORT=1) when building the site as plain files for a static host. */
export const staticExport = process.env.STATIC_EXPORT === '1';
