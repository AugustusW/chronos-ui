import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import vue from '@vitejs/plugin-vue'
import { viteStaticCopy } from 'vite-plugin-static-copy'
import { buildCspContent } from './src/main/window-security'

// Inject a strict Content-Security-Policy <meta> into the packaged renderer (code review #2). The
// renderer loads over file:// in production, where session.webRequest.onHeadersReceived never fires,
// so a build-time <meta> is the reliable delivery. Build-only (`apply: 'build'`): the Vite dev server
// needs inline scripts + ws: for HMR, which a strict CSP would block.
const injectCsp = {
  name: 'chronos-inject-csp',
  apply: 'build' as const,
  transformIndexHtml(html: string): string {
    // Fail the build loudly rather than silently shipping a renderer with no CSP (code review #6).
    if (!html.includes('</head>')) {
      throw new Error('[chronos-inject-csp] index.html has no </head>; CSP meta could not be injected')
    }
    const meta = `<meta http-equiv="Content-Security-Policy" content="${buildCspContent()}" />`
    return html.replace('</head>', `    ${meta}\n  </head>`)
  }
}

export default defineConfig({
  main: {
    plugins: [
      viteStaticCopy({
        // electron-vite builds the main process as Vite's `ssr` environment. The plugin defaults to
        // `client` and skips every other one without a word, so leaving this out ships an app with
        // no migrations from a build that still reports success.
        environment: 'ssr',
        targets: [
          {
            // Copy the entire migrations folder (*.sql + meta/_journal.json + snapshots)
            // into out/main/migrations so that resolveMigrationsPath() can find them
            // in a packaged (asar-unpacked) build. Using '**/*' ensures the meta/
            // subfolder is included — drizzle-orm's migrate() requires meta/_journal.json
            // to know which SQL files to apply and in what order.
            // stripBase drops the leading `src/main/db/migrations`, which the plugin would otherwise
            // recreate under `dest`.
            src: 'src/main/db/migrations/**/*',
            dest: 'migrations',
            rename: { stripBase: 4 }
          },
          {
            // Postgres migration set (per-dialect). resolveMigrationsPaths() picks the
            // matching folder at runtime based on the active backend.
            src: 'src/main/db/migrations.pg/**/*',
            dest: 'migrations.pg',
            rename: { stripBase: 4 }
          }
        ]
      })
    ],
    build: { rollupOptions: { input: { index: resolve('src/main/index.ts') } } }
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts') },
        // Force CommonJS output: this package is `"type": "module"`, so electron-vite
        // would otherwise emit an ESM `.mjs` preload. Electron's sandboxed preload
        // scripts cannot be ESM, and the app enables `sandbox: true`, so the preload
        // must be CJS (emitted as `index.cjs`, referenced from the main process).
        output: { format: 'cjs' }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    resolve: { alias: { '@': resolve('src/renderer/src') } },
    plugins: [vue(), injectCsp],
    build: { rollupOptions: { input: { index: resolve('src/renderer/index.html') } } }
  }
})
