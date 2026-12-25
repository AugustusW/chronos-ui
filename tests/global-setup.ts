// SPDX-License-Identifier: Apache-2.0
// Build the app ONCE before the whole test run, so the build-output and
// build-migrations specs read a single, stable out/ tree.
//
// Each of those specs used to run `electron-vite build` in its own beforeAll.
// vitest runs test files in parallel, and electron-vite's preload sub-build
// empties out/preload before re-emitting — so two concurrent builds raced:
// build-output could read out/main/index.js (which references preload/index.cjs)
// in the window where the other build had just emptied out/preload. That flaked
// intermittently and far more often on Windows, where file I/O is slower.
// Building once here removes the shared-directory race entirely.
//
// It also keeps the suite away from the machine it runs on. A test once passed a temporary
// LaunchAgents folder but not a fake launchctl, and so replaced the developer's own notification
// agent with one pointing at a deleted database, with every test green.
import { execSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Put stand-ins first on PATH; workers inherit it. Returns a check that nothing called them. */
function isolateFromSystem(): () => void {
  if (process.platform === 'win32') return () => {}
  const dir = mkdtempSync(join(tmpdir(), 'chronos-blocked-'))
  const log = join(dir, 'calls.log')
  for (const name of ['crontab', 'launchctl', 'security', 'secret-tool']) {
    writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\nexit 97\n`)
    chmodSync(join(dir, name), 0o755)
  }
  // Files too: a test that forgets to pass a folder writes under a throwaway home, not ~/Library.
  // Tools keep the caches they would have had.
  const home = homedir()
  process.env.npm_config_cache ??= join(home, '.npm')
  process.env.GOPATH ??= join(home, 'go')
  process.env.GOCACHE ??= process.platform === 'darwin' ? join(home, 'Library/Caches/go-build') : join(home, '.cache/go-build')
  process.env.HOME = join(dir, 'home')
  mkdirSync(process.env.HOME)
  process.env.PATH = `${dir}${delimiter}${process.env.PATH ?? ''}`
  return () => {
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim() : ''
    rmSync(dir, { recursive: true, force: true })
    if (calls) throw new Error(`tests called real system commands; inject a fake instead:\n${calls}`)
  }
}

export default function setup(): () => void {
  const assertUntouched = isolateFromSystem()
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  execSync('npx electron-vite build', { cwd: projectRoot, stdio: 'inherit' })
  return assertUntouched
}
