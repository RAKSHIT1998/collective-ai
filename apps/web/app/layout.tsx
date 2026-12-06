import type { Metadata } from 'next';
import './globals.css';
import { THEME_SCRIPT } from '@/lib/themeScript';
import { contentSecurityPolicy, staticExport } from '@/lib/csp';

export const metadata: Metadata = { title: 'Collective', description: 'A free, decentralised social network, market and wallet' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        {staticExport && <meta httpEquiv="Content-Security-Policy" content={contentSecurityPolicy(true)} />}
        {staticExport && <meta name="referrer" content="no-referrer" />}
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
