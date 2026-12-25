// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, vi } from 'vitest'
import { openAndMigrate, startCheckpointTimer, startRetentionSweep, pgQuitDrain, drainPgHandle } from '../../src/main/db/lifecycle'
import { listJobs } from '../../src/main/db/jobs.repository'
import { fileURLToPath } from 'node:url'

const MIGRATIONS = fileURLToPath(new URL('../../src/main/db/migrations', import.meta.url))
const PG_MIGRATIONS = fileURLToPath(new URL('../../src/main/db/migrations.pg', import.meta.url))

describe('openAndMigrate', () => {
  it('opens an in-memory sqlite DB and applies migrations so repositories work', async () => {
    const h = await openAndMigrate(
      { dialect: 'sqlite', path: ':memory:' },
      { sqlite: MIGRATIONS, pg: PG_MIGRATIONS }
    )
    expect(h.dialect).toBe('sqlite')
    expect(listJobs(h.db as never)).toEqual([]) // table exists because migrations ran
    await h.close()
  })
})

describe('startCheckpointTimer', () => {
  it('checkpoints on the interval and the stop fn clears it', () => {
    vi.useFakeTimers()
    const handle = { checkpoint: vi.fn() } as unknown as Parameters<typeof startCheckpointTimer>[0]
    const stop = startCheckpointTimer(handle, 1000)
    vi.advanceTimersByTime(2500)
    expect(handle.checkpoint).toHaveBeenCalledTimes(2)
    stop()
    vi.advanceTimersByTime(5000)
    expect(handle.checkpoint).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })
})

describe('startRetentionSweep (review #4)', () => {
  it('prunes immediately then on each interval; cutoff = now - days; stop fn clears it', () => {
    vi.useFakeTimers()
    const DAY = 24 * 60 * 60 * 1000
    const fixedNow = 1_700_000_000_000
    const cutoffs: number[] = []
    const prune = vi.fn(async (cutoff: Date) => { cutoffs.push(cutoff.getTime()); return 0 })
    const stop = startRetentionSweep(prune, { days: 90, intervalMs: 1000, now: () => fixedNow })
    expect(prune).toHaveBeenCalledTimes(1) // immediate sweep on start
    expect(cutoffs[0]).toBe(fixedNow - 90 * DAY)
    vi.advanceTimersByTime(2500)
    expect(prune).toHaveBeenCalledTimes(3) // + 2 interval sweeps
    stop()
    vi.advanceTimersByTime(5000)
    expect(prune).toHaveBeenCalledTimes(3)
    vi.useRealTimers()
  })

  it('is best-effort: a rejected prune is routed to onError and never throws', async () => {
    const onError = vi.fn()
    const prune = vi.fn(async () => { throw new Error('db locked') })
    const stop = startRetentionSweep(prune, { intervalMs: 60_000_000, onError })
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    stop()
  })
})

describe('pgQuitDrain (T12)', () => {
  it('quits after a few seconds even if the pool never finishes closing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const quit = vi.fn()
      const done = pgQuitDrain({ dialect: 'postgres', close: () => new Promise<void>(() => {}) }, { quit })!()
      await vi.advanceTimersByTimeAsync(5_000)
      await done
      expect(quit).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
  })

  it('does not ask to quit again while the first quit is still being handled', async () => {
    // Electron drains microtasks before before-quit returns to native code, and an idle pool closes
    // within them. A quit() made there is undone when the prevented quit returns: the windows close
    // and the process stays.
    let handlingBeforeQuit = true
    const quitDuringHandler: boolean[] = []
    const drain = pgQuitDrain({ dialect: 'postgres', close: async () => {} }, { quit: () => { quitDuringHandler.push(handlingBeforeQuit) } })
    const done = drain!()
    for (let i = 0; i < 20; i++) await Promise.resolve()
    await new Promise<void>((resolve) => process.nextTick(resolve))
    handlingBeforeQuit = false
    await done
    expect(quitDuringHandler).toEqual([false])
  })

  it('returns null for a sqlite handle — caller keeps its existing fire-and-forget close()', () => {
    const close = vi.fn(async () => {})
    const app = { quit: vi.fn() }
    const drain = pgQuitDrain({ dialect: 'sqlite', close }, app)
    expect(drain).toBeNull()
    expect(close).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
  })

  it('returns null for a null handle (before boot finishes)', () => {
    const app = { quit: vi.fn() }
    expect(pgQuitDrain(null, app)).toBeNull()
  })

  it('for a postgres handle, returns a fn that awaits close() then calls app.quit()', async () => {
    const order: string[] = []
    const close = vi.fn(async () => { order.push('close-start'); await Promise.resolve(); order.push('close-end') })
    const app = { quit: vi.fn(() => order.push('quit')) }
    const drain = pgQuitDrain({ dialect: 'postgres', close }, app)
    expect(drain).not.toBeNull()
    await drain!()
    expect(order).toEqual(['close-start', 'close-end', 'quit'])
    expect(app.quit).toHaveBeenCalledOnce()
  })

  it('still calls app.quit() even when close() rejects (never blocks quitting on a drain failure)', async () => {
    const close = vi.fn(async () => { throw new Error('pool.end failed') })
    const app = { quit: vi.fn() }
    const drain = pgQuitDrain({ dialect: 'postgres', close }, app)
    await drain!()
    expect(app.quit).toHaveBeenCalledOnce()
  })
})

describe('drainPgHandle (C2 — the core drain pgQuitDrain wraps, also used standalone by IpcDeps.drainDb)', () => {
  it('awaits handle.close()', async () => {
    let closed = false
    const close = vi.fn(async () => { await Promise.resolve(); closed = true })
    await drainPgHandle({ close })
    expect(close).toHaveBeenCalledOnce()
    expect(closed).toBe(true)
  })

  it('never throws even when close() rejects (best-effort, logged not propagated)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const close = vi.fn(async () => { throw new Error('pool.end failed') })
    await expect(drainPgHandle({ close })).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
  })
})
