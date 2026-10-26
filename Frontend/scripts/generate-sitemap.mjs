import { writeFile } from 'node:fs/promises';

const origin = 'https://talentgraph.vervevigor.africa';
const routes = [
  '/',
  '/about',
  '/features',
  '/support',
  '/help',
  '/privacy-policy',
  '/terms-of-use',
  '/jobs',
];
const lastModified = new Date().toISOString().slice(0, 10);

const entries = routes.map((route) => {
  const loc = new URL(route, origin).toString();
  return [
    '  <url>',
    `    <loc>${loc}</loc>`,
    `    <lastmod>${lastModified}</lastmod>`,
    '  </url>',
  ].join('\n');
});

const sitemap = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...entries,
  '</urlset>',
  '',
].join('\n');

await writeFile(new URL('../public/sitemap.xml', import.meta.url), sitemap, 'utf8');
