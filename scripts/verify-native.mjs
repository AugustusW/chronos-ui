// SPDX-License-Identifier: Apache-2.0
// Prove that better-sqlite3 loads and runs inside the bundled Electron before anything is packaged.
//
// better-sqlite3 13 is an N-API addon that ships one prebuilt binary per platform, so there is no
// per-Electron compile step any more. The check stays because of what it caught before: 11.10.0
// published an Electron prebuilt that was really a Node one, and the packaged app opened no window.
//
// It covers the host platform only. Build Windows on Windows and macOS on macOS.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { version } = require('electron/package.json')
const electron = require('electron') // resolves to the executable, downloading it on first use

const probe = `
  const Database = require('better-sqlite3')
  const db = new Database(':memory:')
  db.exec('create table t (x)')
  db.close()
`
try {
  execFileSync(electron, ['-e', probe], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit'
  })
} catch {
  console.error(
    `[verify-native] FATAL: better-sqlite3 does not load inside Electron ${version}. Not packaging. ` +
      'Delete node_modules and run `npm ci`; if it persists, this pair of versions is incompatible.'
  )
  process.exit(1)
}
console.log(`[verify-native] better-sqlite3 loads inside Electron ${version}`)
