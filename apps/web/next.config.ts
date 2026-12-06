import type { NextConfig } from 'next';
import path from 'node:path';

// The site is a static client of the coordinator API and of community relays.
// The CSP allows no third-party scripts, styles or fonts.
const coordinator = process.env.NEXT_PUBLIC_COORDINATOR_URL ?? 'http://localhost:8080';

const csp = [
  "default-src 'self'",
  // The community client talks to relays the person chooses, over HTTPS.
  `connect-src 'self' ${coordinator} https:`,
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  // Next's runtime needs inline bootstrap scripts; no third-party scripts.
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ''}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

// The community protocol code is shared with the phone app (apps/mobile/src/core),
// so web and phones sign, verify and encrypt identically. Its crypto
// dependencies resolve from this app's node_modules.
const noble = (p: string) => path.join(__dirname, 'node_modules/@noble', p);

const config: NextConfig = {
  poweredByHeader: false,
  devIndicators: false,
  turbopack: {
    root: path.join(__dirname, '../..'),
    resolveAlias: {
      '@noble/curves': noble('curves'),
      '@noble/hashes': noble('hashes'),
      '@noble/ciphers': noble('ciphers'),
    },
  },
  reactStrictMode: true,
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: csp },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
      ],
    }];
  },
};
export default config;
