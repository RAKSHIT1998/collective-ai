import type { Metadata } from 'next';
import './globals.css';
import { THEME_SCRIPT } from '@/lib/themeScript';
import { contentSecurityPolicy, staticExport } from '@/lib/csp';

const description = 'A free, decentralised social network, market and wallet. Open source. No email or phone number.';

// Link previews (Open Graph and X cards) need absolute URLs: the site's own
// address comes from NEXT_PUBLIC_SITE_URL at build time.
export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3000'),
  title: 'Collective',
  description,
  applicationName: 'Collective',
  icons: { icon: '/icon-192.png', apple: '/apple-touch-icon.png' },
  openGraph: {
    type: 'website', siteName: 'Collective', title: 'Collective — free to speak, free to trade, owned by no one', description,
    images: [{ url: '/og.png', width: 1200, height: 630, alt: 'Collective: free to speak, free to trade, owned by no one' }],
  },
  twitter: { card: 'summary_large_image', title: 'Collective — owned by no one', description, images: ['/og.png'] },
};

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
