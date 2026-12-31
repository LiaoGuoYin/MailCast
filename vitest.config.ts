import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: { 'cloudflare:workers': new URL('./tests/helpers/cloudflare-workers.ts', import.meta.url).pathname },
  },
  test: {
    environment: 'happy-dom',
    include: ['tests/**/*.test.{js,ts}'],
    setupFiles: ['tests/setup.js'],
    // Bundled by Vite so that the alias above applies inside it.
    server: { deps: { inline: ['@cloudflare/workers-oauth-provider'] } },
  },
});
