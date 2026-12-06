import type { NextConfig } from 'next';
import path from 'node:path';

import { contentSecurityPolicy, staticExport } from './lib/csp';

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
  // STATIC_EXPORT=1 builds plain files (out/) for a free static host.
  ...(staticExport ? { output: 'export' as const, trailingSlash: true } : {}),
  ...(staticExport ? {} : { headers: securityHeaders }),
};

async function securityHeaders() {
  return [{
    source: '/:path*',
    headers: [
      { key: 'Content-Security-Policy', value: contentSecurityPolicy() },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
    ],
  }];
}
export default config;
