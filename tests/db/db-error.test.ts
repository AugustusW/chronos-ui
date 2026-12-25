// SPDX-License-Identifier: Apache-2.0
// drizzle-orm 0.44+ wraps driver errors: the message becomes the SQL text plus the bound parameter
// values, and the reason ("connect ECONNREFUSED …") moves to `cause`. These tests go through the
// real drizzle rather than a hand-built error, so a future change of wrapper fails here.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DrizzleError, sql } from 'drizzle-orm'
import { ipcMain } from 'electron'
import { createDatabase, type PgDb, type SqliteDb } from '../../src/main/db/client'
import { dbErrorMessage, unwrapDbError } from '../../src/main/db/db-error'
import { migrateTarget, testConnection } from '../../src/main/services/backend-switch'
import { buildMainDeps } from '../../src/main/bootstrap'
import { installCrashGuards } from '../../src/main/crash-guards'
import { registerIpcHandlers, type IpcDeps } from '../../src/main/ipc'
import { IPC } from '../../src/shared/ipc-contract'

// Port 1 is never listening; 127.0.0.1 (not localhost) keeps it to a single, plain connect error.
const DEAD_DSN = 'postgresql://u:PW-SECRET@127.0.0.1:1/x'
const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url))

async function pgError(): Promise<unknown> {
  const handle = createDatabase({ dialect: 'postgres', dsn: DEAD_DSN })
  try {
    return await (handle.db as PgDb).execute(sql`select ${'PARAM-SECRET'}`).then(() => null, (e: unknown) => e)
  } finally {
    await handle.close()
  }
}

function sqliteError(): unknown {
  const handle = createDatabase({ dialect: 'sqlite', path: ':memory:' })
  try {
    ;(handle.db as SqliteDb).run(sql`insert into missing_table values (${'PARAM-SECRET'})`)
    return null
  } catch (e) {
    return e
  } finally {
    void handle.close()
  }
}

describe('unwrapDbError', () => {
  it('drizzle still wraps, so the unwrapping below is testing something', async () => {
    expect(String((await pgError() as Error).message)).toContain('PARAM-SECRET')
    expect(String((sqliteError() as Error).message)).toContain('missing_table values')
  })

  it('returns the postgres driver error, code included', async () => {
    const err = unwrapDbError(await pgError()) as NodeJS.ErrnoException
    expect(err.message).toContain('ECONNREFUSED')
    expect(err.code).toBe('ECONNREFUSED')
    expect(err.message).not.toMatch(/PARAM-SECRET|Failed query/)
  })

  it('returns the sqlite driver error', () => {
    const err = unwrapDbError(sqliteError()) as Error
    expect(err.message).toBe('no such table: missing_table')
  })

  it('leaves everything else alone, including a non-drizzle error that has a cause', () => {
    const plain = new Error('outer', { cause: new Error('inner') })
    expect(unwrapDbError(plain)).toBe(plain)
    expect(unwrapDbError('text')).toBe('text')
    expect(unwrapDbError(undefined)).toBe(undefined)
  })
})

describe('unwrapDbError, awkward shapes', () => {
  it('goes through more than one wrapper', async () => {
    const twice = new DrizzleError({ message: 'outer', cause: await pgError() })
    expect((unwrapDbError(twice) as Error).message).toContain('ECONNREFUSED')
  })

  it('gives an AggregateError with no message of its own the messages it collected', () => {
    // What Node throws for `localhost` when both ::1 and 127.0.0.1 refuse.
    const both = new AggregateError([new Error('connect ECONNREFUSED ::1:1'), new Error('connect ECONNREFUSED 127.0.0.1:1')])
    const wrapped = new DrizzleError({ message: 'Failed query: select PARAM-SECRET', cause: both })
    for (const err of [both, wrapped]) {
      expect(dbErrorMessage(err)).toBe('connect ECONNREFUSED ::1:1; connect ECONNREFUSED 127.0.0.1:1')
    }
  })

  it('dbErrorMessage accepts anything thrown', () => {
    expect(dbErrorMessage('text')).toBe('text')
    expect(dbErrorMessage(undefined)).toBe('undefined')
  })
})

describe('where database errors leave the main process', () => {
  let dir: string | null = null
  afterEach(() => { vi.restoreAllMocks(); if (dir) rmSync(dir, { recursive: true, force: true }); dir = null })

  it('boot: an unreachable postgres is reported by its reason, not by the SQL that was running', async () => {
    dir = mkdtempSync(join(tmpdir(), 'chronos-dberr-'))
    const home = dir
    writeFileSync(join(home, 'chronos-config.json'), JSON.stringify({ backend: 'postgres', pgService: 'svc' }))
    const app = { getName: () => 'chronos-ui', getVersion: () => '0', getAppPath: () => APP_ROOT, isPackaged: false, getPath: () => home }
    const err = await buildMainDeps(app as never, {
      exec: async () => ({ stdout: '', exitCode: 0 }), platform: 'darwin', appRoot: APP_ROOT, resourcesPath: '/x',
      pgSecretRead: async () => DEAD_DSN
    }).then(() => null, (e: unknown) => e as Error)
    expect(err?.name).toBe('BootPgUnreachableError')
    expect(err?.message).toContain('ECONNREFUSED')
    expect(err?.message).not.toMatch(/Failed query|params:|PW-SECRET/)
  })

  it('ipc: a rejected handler gives the renderer the driver message only', async () => {
    const handlers = new Map<string, (e: unknown, p?: unknown) => unknown>()
    vi.spyOn(ipcMain, 'handle').mockImplementation((channel: string, fn: never) => { handlers.set(channel, fn) })
    const wrapped = await pgError()
    registerIpcHandlers({ dashboardSummary: async () => { throw wrapped } } as unknown as IpcDeps)
    const err = await Promise.resolve().then(() => handlers.get(IPC.dashboardSummary)!({})).then(() => null, (e: unknown) => e as Error)
    expect(err?.message).toContain('ECONNREFUSED')
    expect(err?.message).not.toContain('PARAM-SECRET')
  })

  it.each(['127.0.0.1', 'localhost'])('backend switch: %s refusing the connection is explained', async (host) => {
    const dsn = DEAD_DSN.replace('127.0.0.1', host)
    for (const result of [await migrateTarget(dsn, join(APP_ROOT, 'src/main/db/migrations.pg')), await testConnection(dsn)]) {
      expect(result.ok).toBe(false)
      expect(result.ok ? '' : result.error).toContain('ECONNREFUSED')
      expect(result.ok ? '' : result.error).not.toMatch(/Failed query|PW-SECRET/)
    }
  })

  it('ipc: channels are only ever registered through the wrapper', () => {
    // Most channels validate their input before touching the database, so calling each one proves
    // little. What matters is that none goes around the wrapper.
    const source = readFileSync(join(APP_ROOT, 'src/main/ipc.ts'), 'utf8')
    expect(source.match(/ipcMain\.handle\(/g)).toHaveLength(1)
  })

  it('logs: nothing in the main process hands a caught error object to the console', () => {
    // console prints an error's cause, params and postgres `detail` along with it.
    const dir = join(APP_ROOT, 'src/main')
    const raw = readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts'))
      .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').map((line) => `${f}: ${line.trim()}`))
      .filter((line) => /console\.(warn|error|log)\(.*,\s*(e|err|error)\)/.test(line))
    expect(raw.filter((line) => !line.startsWith('services/native-notify'))).toEqual([])
  })

  it('crash guard: neither the log nor the dialog shows bound parameters', async () => {
    const handlers: Record<string, (...a: unknown[]) => void> = {}
    const emitter = { on: (ev: string, cb: (...a: unknown[]) => void) => { handlers[ev] = cb } }
    const log = vi.fn()
    const showError = vi.fn()
    installCrashGuards({ process: emitter, app: emitter, log, showError })
    handlers['unhandledRejection'](await pgError())
    expect(showError.mock.calls[0][1]).toContain('ECONNREFUSED')
    expect(showError.mock.calls[0][1]).not.toContain('PARAM-SECRET')
    expect((log.mock.calls[0][1] as Error).message).not.toContain('PARAM-SECRET')
  })

  it('crash guard: the default log omits the row postgres puts in `detail`', () => {
    const handlers: Record<string, (...a: unknown[]) => void> = {}
    const emitter = { on: (ev: string, cb: (...a: unknown[]) => void) => { handlers[ev] = cb } }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    installCrashGuards({ process: emitter, app: emitter })
    handlers['unhandledRejection'](Object.assign(new Error('null value in column "x"'), { detail: 'Failing row contains (ROW-SECRET)' }))
    expect(error.mock.calls[0].every((a) => typeof a === 'string')).toBe(true)
    expect(error.mock.calls[0].join(' ')).toContain('null value in column')
    expect(error.mock.calls[0].join(' ')).not.toContain('ROW-SECRET')
  })
})
