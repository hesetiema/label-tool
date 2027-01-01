import { fileURLToPath, URL } from 'node:url'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  base: './',
  publicDir: resolve(__dirname, '../../public'),
  plugins: [
    vue({
      template: {
        compilerOptions: {
          // <scene-editor> 是 @scenio/scene-editor 注册的标准 Web Component
          isCustomElement: (tag) => tag === 'scene-editor',
        },
      },
    }),
  ],
  resolve: {
    alias: {
      '@workbench': resolve(__dirname, './src'),
      '@label-platform/kernel': resolve(__dirname, '../../packages/platform-kernel/src/index.ts'),
      '@label-platform/pointcloud-io': resolve(
        __dirname,
        '../../packages/pointcloud-io/src/index.ts',
      ),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: resolve(__dirname, '../../dist'),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
          vue: ['vue'],
          'scene-editor': [
            '@scenio/scene-editor',
            '@scenio/scene-editor/element',
            '@scenio/scene-editor/three',
          ],
        },
      },
    },
  },
})
