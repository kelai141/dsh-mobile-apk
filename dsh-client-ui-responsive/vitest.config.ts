import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['./tests/client-setup.ts'],
    server: { deps: { inline: [/@deepseek-ai\//] } },
  },
})
