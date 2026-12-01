import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  plugins: [vue()],
  esbuild: {
    legalComments: 'none',
    drop: ['debugger'],
  },
  build: {
    target: 'es2020',
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const nm = id.lastIndexOf('/node_modules/')
          if (nm < 0) return undefined
          const pkg = id.slice(nm + '/node_modules/'.length)
          if (pkg.startsWith('element-plus/') || pkg.startsWith('@element-plus/')) {
            return 'vendor-ep'
          }
          if (pkg.startsWith('vue/') || pkg.startsWith('@vue/') || pkg.startsWith('pinia/') || pkg.startsWith('vue-i18n/')) {
            return 'vendor-vue'
          }
          if (pkg.startsWith('monaco-editor/')) {
            return 'vendor-monaco'
          }
          return undefined
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
})
