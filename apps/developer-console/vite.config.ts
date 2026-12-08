import react from "@vitejs/plugin-react"
import { defaultClientConditions, defineConfig } from "vite"

/**
 * Two builds of one console (`src/edition/types.ts`). `vite build` is the hosted one, into `dist/`. `vite build --mode
 * local` is the one `mirabase web` serves: the `mirabase-local` condition makes `#edition` resolve to the local
 * edition, so nothing of the account system is in the bundle, and it goes to `dist-local/`.
 */
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  ...(mode === "selfhost" ? { resolve: { conditions: ["mirabase-local", ...defaultClientConditions] } } : {}),
  build: { target: "es2022", sourcemap: false, ...(mode === "selfhost" ? { outDir: "dist-local" } : {}) },
}))
