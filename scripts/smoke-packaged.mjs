// SPDX-License-Identifier: Apache-2.0
// Open the packaged app and check that it works, without touching this machine's schedules.
//
//   npx electron-builder --dir … && npm run smoke            # finds the app under dist/
//   npm run smoke -- path/to/ChronosUI.app/Contents/MacOS/ChronosUI
//
// Unit tests run against source and a stubbed Electron, so they pass while the packaged app fails to
// open: a missing migration folder or native binary only shows up here.
//
// On macOS and Linux the app gets its own HOME and profile, and `crontab`, `launchctl` and `security`
// are replaced by stand-ins on PATH. Windows has no equivalent (the app starts PowerShell and reads
// the real Task Scheduler), so there it only runs on a CI machine.
import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WINDOWS = process.platform === 'win32'
const MAC = process.platform === 'darwin'
const START_TIMEOUT_MS = 45_000

if (WINDOWS && !process.env.CI) {
  console.error('smoke: refusing to run on Windows outside CI; it would read the real Task Scheduler.')
  process.exit(2)
}

const failures = []
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function findExecutable() {
  const candidates = MAC
    ? ['mac', 'mac-arm64'].map((d) => join(ROOT, 'dist', d, 'ChronosUI.app/Contents/MacOS/ChronosUI'))
    : [join(ROOT, 'dist/win-unpacked/ChronosUI.exe'), join(ROOT, 'dist/linux-unpacked/chronos-ui')]
  const found = candidates.find((p) => existsSync(p))
  if (!found) throw new Error(`no packaged app found; looked for:\n  ${candidates.join('\n  ')}`)
  return found
}

function realCrontab() {
  if (WINDOWS) return null
  try {
    return execFileSync('crontab', ['-l'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
  } catch {
    return '' // no crontab for this user
  }
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer()
    server.on('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })
}

/** An environment in which the app finds a crontab, but not this machine's. */
function isolatedEnv(sandbox) {
  if (WINDOWS) return process.env
  const home = join(sandbox, 'home')
  const bin = join(sandbox, 'bin')
  mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true })
  mkdirSync(bin)
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  stub('crontab', `[ "$1" = "-l" ] && echo '0 3 * * * /bin/echo smoke' || cat > /dev/null`)
  stub('launchctl', 'exit 1')
  stub('security', 'exit 1')
  return { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: tmpdir(), USER: process.env.USER ?? 'smoke' }
}

/** Minimal DevTools client: evaluates expressions in the page and collects anything it reports as an error. */
async function attach(port, isAlive) {
  const deadline = Date.now() + START_TIMEOUT_MS
  let page
  while (!page) {
    if (!isAlive()) throw new Error('the app exited before opening a window')
    if (Date.now() > deadline) throw new Error(`no window after ${START_TIMEOUT_MS / 1000}s`)
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      page = targets.find((t) => t.type === 'page')
    } catch { /* not listening yet */ }
    if (!page) await sleep(300)
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail })
  const pending = new Map()
  const errors = []
  let lastId = 0
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data)
    if (msg.id) return pending.get(msg.id)?.(msg)
    const { method, params } = msg
    if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text)
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map((a) => a.value ?? a.description).join(' '))
    if (method === 'Log.entryAdded' && params.entry.level === 'error') errors.push(params.entry.text)
  }
  const send = (method, params = {}) => new Promise((done, fail) => {
    const id = ++lastId
    const timer = setTimeout(() => fail(new Error(`${method} did not answer`)), 90_000) // PowerShell starts slowly on CI
    pending.set(id, (msg) => { clearTimeout(timer); done(msg.result) })
    socket.send(JSON.stringify({ id, method, params }))
  })
  await send('Runtime.enable') // replays what was logged before we attached
  await send('Log.enable')
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  /** An ordinary quit, on every platform; killing the process would prove nothing on Windows. */
  const requestQuit = async () => {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
    const browser = new WebSocket(webSocketDebuggerUrl)
    await new Promise((done, fail) => { browser.onopen = done; browser.onerror = fail })
    browser.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
    await sleep(200)
  }
  return { evaluate, errors, requestQuit, close: () => socket.close() }
}

function migrationTags(set) {
  const journal = JSON.parse(readFileSync(join(ROOT, 'src/main/db', set, 'meta/_journal.json'), 'utf8'))
  return journal.entries.map((e) => e.tag)
}

const exe = resolve(process.argv[2] ?? findExecutable())
const resources = MAC ? resolve(dirname(exe), '../Resources') : join(dirname(exe), 'resources')
const unpacked = join(resources, 'app.asar.unpacked')
console.log(`smoke: ${exe}`)

const sqlite = join(unpacked, 'node_modules/better-sqlite3')
const prebuilds = existsSync(join(sqlite, 'prebuilds')) ? readdirSync(join(sqlite, 'prebuilds')) : []
const wanted = `${process.platform}-${process.arch}.node`
check(prebuilds.length === 1 && prebuilds[0] === wanted, `only ${wanted} is packaged (found: ${prebuilds.join(', ') || 'none'})`)
check(!existsSync(join(sqlite, 'deps')) && !existsSync(join(sqlite, 'src')), 'better-sqlite3 sources are not packaged')
// The app was opened on SQLite, so a missing Postgres set would otherwise pass unnoticed.
for (const set of ['migrations', 'migrations.pg']) {
  const folder = join(unpacked, 'out/main', set)
  const wantedFiles = migrationTags(set).map((tag) => `${tag}.sql`)
  const complete = existsSync(join(folder, 'meta/_journal.json')) && wantedFiles.every((f) => existsSync(join(folder, f)))
  check(complete, `${set}: all ${wantedFiles.length} files are packaged`)
}

const sandbox = mkdtempSync(join(tmpdir(), 'chronos-smoke-'))
const profile = join(sandbox, 'profile')
mkdirSync(profile)
const crontabBefore = realCrontab()
const port = await freePort()
const started = Date.now()
let asked = false
const env = isolatedEnv(sandbox)
const app = spawn(exe, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
app.stdout.on('data', (d) => { output += d })
app.stderr.on('data', (d) => { output += d })
const exited = new Promise((done) => app.once('exit', done))

try {
  const page = await attach(port, () => app.exitCode === null && app.signalCode === null)
  console.log(`     window after ${Date.now() - started} ms`)
  const { version } = await page.evaluate('window.chronos.getVersion()')
  const expected = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  check(version === expected, `reports version ${expected} (got ${version})`)
  const { items } = await page.evaluate('window.chronos.listJobs()')
  check(Array.isArray(items), 'lists jobs')
  if (!WINDOWS) check(items.length === 1, `reads the stand-in crontab (${items.length} job)`)
  check(await page.evaluate('document.querySelector("#app")?.childElementCount > 0'), 'renders the interface')
  await sleep(1500)
  check(page.errors.length === 0, `no console errors${page.errors.map((e) => `\n       ${e}`).join('')}`)
  await page.requestQuit()
  page.close()
  asked = true
} catch (err) {
  check(false, err.message)
} finally {
  const quit = asked && await Promise.race([exited.then(() => true), sleep(10_000).then(() => false)])
  if (!quit) {
    app.kill('SIGKILL')
    await exited
  }
  if (asked) check(quit, 'quits when asked')
}

try {
  const file = join(profile, 'chronos.db')
  const total = migrationTags('migrations').length
  const db = new DatabaseSync(file)
  const { n } = db.prepare('select count(*) as n from __drizzle_migrations').get()
  check(n === total, `applied all ${total} migrations (${n})`)

  // What a schedule actually executes: the packaged schedmgr, on the database the app just made.
  db.prepare(`insert into jobs ("name", "source", "platform", "scheduleExpr", "command", "createdAt", "updatedAt")
              values ('smoke', 'native_cron', 'darwin', '0 3 * * *', 'echo smoke', 1, 1)`).run()
  const { id } = db.prepare("select id from jobs where name = 'smoke'").get()
  execFileSync(join(resources, 'schedmgr', WINDOWS ? 'schedmgr.exe' : 'schedmgr'), ['run', String(id), '--db', file, '--', 'echo smoke'], { env, stdio: 'pipe' })
  const run = db.prepare('select result, stdout from run_logs where "jobId" = ?').get(id)
  db.close()
  check(run?.result === 'success' && run.stdout.includes('smoke'), `schedmgr runs a job and records it (${run ? run.result : 'no record'})`)
} catch (err) {
  check(false, `database and schedmgr: ${err.message}`)
}
check(realCrontab() === crontabBefore, "this machine's crontab is unchanged")

try { rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 }) } catch { /* Windows may still hold a file */ }
if (failures.length > 0) {
  console.error(`\nsmoke: ${failures.length} check(s) failed. App output:\n${output.trim() || '(none)'}`)
  process.exit(1)
}
console.log('smoke: passed')
process.exit(0)
