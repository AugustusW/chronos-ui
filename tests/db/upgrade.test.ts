// SPDX-License-Identifier: Apache-2.0
// A database left behind by an older release must open in this one with its rows intact. "Older" is
// made by applying every migration but the last, so the case moves along as migrations are added.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { Client } from 'pg'
import { createDatabase, type PgDb, type SqliteDb } from '../../src/main/db/client'
import { runMigrations } from '../../src/main/db/migrate'

const CURRENT = {
  sqlite: fileURLToPath(new URL('../../src/main/db/migrations', import.meta.url)),
  pg: fileURLToPath(new URL('../../src/main/db/migrations.pg', import.meta.url))
}

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'chronos-upgrade-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function withoutLastMigration(source: string, name: string): { folder: string; total: number } {
  const folder = join(dir, name)
  cpSync(source, folder, { recursive: true })
  const file = join(folder, 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(file, 'utf8')) as { entries: unknown[] }
  const total = journal.entries.length
  journal.entries.pop()
  writeFileSync(file, JSON.stringify(journal))
  return { folder, total }
}

const JOB = { name: 'nightly', source: 'native_cron', schedule: '0 3 * * *', command: "/bin/echo 'it''s'" }

describe('upgrading an existing database', () => {
  it('sqlite: rows survive, the missing migration is applied, integrity holds', async () => {
    const { folder, total } = withoutLastMigration(CURRENT.sqlite, 'old')
    const path = join(dir, 'chronos.db')
    const old = createDatabase({ dialect: 'sqlite', path })
    await runMigrations(old, { ...CURRENT, sqlite: folder })
    ;(old.db as SqliteDb).run(sql`insert into jobs ("name", "source", "platform", "scheduleExpr", "command", "createdAt", "updatedAt") values (${JOB.name}, ${JOB.source}, 'darwin', ${JOB.schedule}, ${JOB.command}, 1, 1)`)
    // Child rows matter as much: a migration that rebuilds `jobs` would cascade-delete them.
    ;(old.db as SqliteDb).run(sql`insert into run_logs ("jobId", "triggeredBy", "startedAt", "createdAt") values (1, 'schedule', 1, 1)`)
    ;(old.db as SqliteDb).run(sql`insert into notify_outbox ("jobId", "jobName", "result", "occurredAt", "createdAt") values (1, ${JOB.name}, 'failure', 1, 1)`)
    expect((old.db as SqliteDb).all(sql`select * from __drizzle_migrations`)).toHaveLength(total - 1)
    await old.close()

    const now = createDatabase({ dialect: 'sqlite', path })
    await runMigrations(now, CURRENT)
    const db = now.db as SqliteDb
    expect(db.all(sql`select * from __drizzle_migrations`)).toHaveLength(total)
    expect(db.all(sql`select "name", "command" from jobs`)).toEqual([{ name: JOB.name, command: JOB.command }])
    expect(db.all(sql`select "jobId" from run_logs`)).toEqual([{ jobId: 1 }])
    expect(db.all(sql`select "jobId" from notify_outbox`)).toEqual([{ jobId: 1 }])
    expect(db.all(sql`pragma integrity_check`)).toEqual([{ integrity_check: 'ok' }])
    await now.close()
  })

  const PG_URL = process.env['TEST_PG_URL']
  it.skipIf(!PG_URL)('postgres: rows survive and the missing migration is applied', async () => {
    // Its own database: the other postgres suites share the default one and run in parallel.
    const name = `chronos_upgrade_${process.pid}`
    const admin = new Client({ connectionString: PG_URL })
    await admin.connect()
    await admin.query(`CREATE DATABASE ${name}`)
    try {
      const { folder, total } = withoutLastMigration(CURRENT.pg, 'old.pg')
      const url = new URL(PG_URL!)
      url.pathname = `/${name}`
      const dsn = url.toString()
      const old = createDatabase({ dialect: 'postgres', dsn })
      await runMigrations(old, { ...CURRENT, pg: folder })
      await (old.db as PgDb).execute(sql`insert into jobs ("name", "source", "platform", "scheduleExpr", "command", "createdAt", "updatedAt") values (${JOB.name}, ${JOB.source}, 'darwin', ${JOB.schedule}, ${JOB.command}, now(), now())`)
      await (old.db as PgDb).execute(sql`insert into run_logs ("jobId", "triggeredBy", "startedAt", "createdAt") values (1, 'schedule', now(), now())`)
      await (old.db as PgDb).execute(sql`insert into notify_outbox ("jobId", "jobName", "result", "occurredAt", "createdAt") values (1, ${JOB.name}, 'failure', now(), now())`)
      await old.close()

      const now = createDatabase({ dialect: 'postgres', dsn })
      await runMigrations(now, CURRENT)
      const db = now.db as PgDb
      expect((await db.execute(sql`select * from drizzle.__drizzle_migrations`)).rows).toHaveLength(total)
      expect((await db.execute(sql`select "name", "command" from jobs`)).rows).toEqual([{ name: JOB.name, command: JOB.command }])
      expect((await db.execute(sql`select "jobId" from run_logs`)).rows).toEqual([{ jobId: 1 }])
      expect((await db.execute(sql`select "jobId" from notify_outbox`)).rows).toEqual([{ jobId: 1 }])
      await now.close()
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      await admin.end()
    }
  })
})
