// SPDX-License-Identifier: Apache-2.0
import { DrizzleError, DrizzleQueryError } from 'drizzle-orm'

/**
 * The driver's own error behind drizzle's wrapper, or `err` unchanged when drizzle did not wrap it.
 *
 * drizzle's message is the SQL text plus every bound value, and the reason sits in `cause`. Shown as
 * is, "Database unreachable" explains nothing, and a failed insert puts a job's command and output in
 * a dialog. Anything that shows, logs or inspects a database error goes through here first.
 *
 * An AggregateError without a message gets one from the errors it collected: Node throws that for
 * `localhost` when both ::1 and 127.0.0.1 refuse, which is the usual way a local Postgres is down.
 */
export function unwrapDbError(err: unknown): unknown {
  let current = err
  while ((current instanceof DrizzleQueryError || current instanceof DrizzleError) && current.cause != null) {
    current = current.cause
  }
  if (current instanceof AggregateError && current.message === '') {
    const messages = current.errors.map((e: unknown) => (e instanceof Error ? e.message : String(e)))
    return new Error([...new Set(messages)].join('; '), { cause: current })
  }
  return current
}

/** Text for a log line or the screen. Only the message: a pg error also carries the failing row. */
export function dbErrorMessage(err: unknown): string {
  const cause = unwrapDbError(err)
  return cause instanceof Error ? cause.message : String(cause)
}
