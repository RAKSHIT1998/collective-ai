import type { Metadata } from 'next';
import './globals.css';
import { THEME_SCRIPT } from '@/lib/themeScript';

export const metadata: Metadata = { title: 'Collective', description: 'A free, decentralised social network, market and wallet' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
