import type { NextConfig } from 'next';

// The dashboard is a static client that talks to the coordinator API.
// A strict CSP allows network access only to that coordinator.
const coordinator = process.env.NEXT_PUBLIC_COORDINATOR_URL ?? 'http://localhost:8080';

const csp = [
  "default-src 'self'",
  `connect-src 'self' ${coordinator}`,
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  // Next's runtime needs inline bootstrap scripts; no third-party scripts.
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ''}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

const config: NextConfig = {
  poweredByHeader: false,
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
