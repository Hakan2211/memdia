import { defineConfig } from 'vitest/config'
import viteTsConfigPaths from 'vite-tsconfig-paths'

// Without the app's plugins (vite.config.ts): TanStack Start and Nitro load a
// second copy of React in tests and keep the process from exiting
export default defineConfig({
  plugins: [viteTsConfigPaths({ projects: ['./tsconfig.json'] })],
})
