import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: 'https://wekzs.com',
  integrations: [mdx(), sitemap()],
  // without real targets the build strips -webkit- prefixes that Safari still needs
  vite: { build: { cssTarget: ['chrome111', 'firefox114', 'safari16.4', 'ios16.4'] } },
});
