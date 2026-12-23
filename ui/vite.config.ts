import react from '@vitejs/plugin-react'
import { loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'VIEWER_')
  return {
    plugins: [react()],
    server: {
      proxy: {
        '/api': {
          target: env.VIEWER_ORIGIN ?? 'http://127.0.0.1:4317',
        },
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
    },
  }
})
