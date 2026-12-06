import type { MetadataRoute } from 'next';

// Public pages for search engines. Posts and profiles live on the relays and
// open by link (#fragment), so they aren't listed here.
export const dynamic = 'force-static';
const site = (process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: `${site}/`, changeFrequency: 'weekly', priority: 1 },
    { url: `${site}/community/`, changeFrequency: 'daily', priority: 0.8 },
    { url: `${site}/developer/`, changeFrequency: 'monthly', priority: 0.4 },
  ];
}
