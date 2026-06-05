import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const base = normalizeBasePath(process.env.BISMARCK_BASE_PATH || process.env.BASE_PATH || '/')

export default defineConfig({
  base,
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    proxy: {
      '/ws': {
        target: 'ws://localhost:4174',
        ws: true,
      },
      '/api': {
        target: 'http://localhost:4174',
      },
    },
  },
})

function normalizeBasePath(value: string) {
  if (!value || value === '/') return '/'
  return `/${value.replace(/^\/+|\/+$/g, '')}/`
}
