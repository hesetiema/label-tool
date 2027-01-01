import { fileURLToPath, URL } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@label-platform/kernel': fileURLToPath(
        new URL('./packages/platform-kernel/src/index.ts', import.meta.url),
      ),
      '@label-platform/pointcloud-io': fileURLToPath(
        new URL('./packages/pointcloud-io/src/index.ts', import.meta.url),
      ),
      '@workbench': fileURLToPath(new URL('./apps/workbench/src', import.meta.url)),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    isolate: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: 'coverage',
      include: [
        'packages/platform-kernel/src/**/*.ts',
        'packages/pointcloud-io/src/**/*.ts',
        'apps/server/src/**/*.ts',
        'apps/workbench/src/bridge/**/*.ts',
      ],
      exclude: ['**/*.d.ts'],
    },
  },
})
