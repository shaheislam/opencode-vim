#!/usr/bin/env bun
// Offline: produce a new, verified candidate. Never activate it or edit the source.
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { isDeepStrictEqual } from "node:util"
import fs from "node:fs"
import path from "node:path"
import { V1Migration } from "../src/database/v1-migration.bun"
import { SessionMessage } from "../src/session/message"

function stats(db: Database) {
  const pages = db
    .query(
      `select page_size*page_count as bytes, page_size*freelist_count as reusable
    from pragma_page_size, pragma_page_count, pragma_freelist_count`,
    )
    .get() as { bytes: number; reusable: number }
  const tables = db.query<{ name: string }, []>("select name from sqlite_schema where type='table'").all()
  const counts = Object.fromEntries(
    tables
      .filter(({ name }) => /^(session|message|part|session_v2|session_message|session_part|blob|todo)$/.test(name))
      .map(({ name }) => [name, db.query(`select count(*) from "${name}"`).values()[0][0]]),
  )
  const migration = tables.some(({ name }) => name === "kv")
    ? db
        .query(
          `select json_extract(value,'$.sessions') as sessions, json_extract(value,'$.messages') as messages,
        json_extract(value,'$.warnings') as warnings, json_extract(value,'$.clearedEvents') as clearedEvents
        from kv where key='migration.v1-v2.report'`,
        )
        .get()
    : null
  return { ...pages, counts, migration }
}

function verify(db: Database) {
  if (db.query("pragma integrity_check").values()[0][0] !== "ok" || db.query("pragma foreign_key_check").get())
    throw new Error("history integrity check failed")
}

function convert(db: Database) {
  const report = { retired: 0, recovered: 0, preserved: 0, warnings: 0, unmatched: 0 }
  if (!db.query("select 1 from sqlite_schema where name='message'").get()) return report
  if (!db.query(`select 1 from kv where key='migration.v1-v2' and json_extract(value,'$.phase')='completed'`).get())
    throw new Error("incomplete V1 migration")
  if (
    db
      .query(
        `select 1 from part p left join message m on m.id=p.message_id
      where m.session_id is not p.session_id limit 1`,
      )
      .get()
  )
    throw new Error("orphan legacy part")
  const sessions = db.query<{ id: string }, []>("select distinct session_id as id from message").all()
  const session = db.query<V1Migration.TransformInput["session"], [string]>("select * from session_v2 where id=?")
  const messages = db.query<V1Migration.SourceMessage, [string]>("select * from message where session_id=?")
  const parts = db.query<V1Migration.SourcePart, [string]>("select * from part where session_id=?")
  const projected = db.query<{ id: string; type: string; seq: number; data: string }, [string]>(
    "select id,type,seq,data from session_message where session_id=? order by seq",
  )
  const split = db.query("select 1 from session_part where session_id=? limit 1")
  const removeParts = db.query("delete from part where session_id=?")
  const removeMessages = db.query("delete from message where session_id=?")
  for (const { id } of sessions) {
    const owner = session.get(id)
    if (!owner) throw new Error("missing V2 session")
    if (split.get(id)) {
      report.preserved++
      continue
    }
    const source = messages.all(id)
    const inputs = parts.all(id)
    const result = V1Migration.transformSession({ session: owner, messages: source, parts: inputs })
    const existing = projected.all(id)
    const expected = result.messages
    report.warnings += result.warnings.length
    const matches = existing.every((row, i) => {
      const item = expected[i]
      return (
        item &&
        item.id === row.id &&
        item.type === row.type &&
        item.seq === row.seq &&
        isDeepStrictEqual(JSON.parse(row.data), item.data)
      )
    })
    if (!matches || result.warnings.length || !existing.length) {
      report.preserved++
      continue
    }
    // V1 compaction pairs collapse into a single V2 message. No other
    // omission (such as a standalone subtask prompt) proves redundancy.
    const ids = new Map(expected.map((row) => [row.id, row]))
    const omitted = source.filter((row) => !ids.has(row.id))
    if (
      omitted.some((row) => {
        const data = JSON.parse(row.data)
        const owned = inputs.filter((part) => part.message_id === row.id)
        if (data.role === "assistant" && data.summary === true)
          return owned.length > 0 && ids.get(data.parentID)?.type !== "compaction"
        return !(data.role === "user" && owned.length === 1 && JSON.parse(owned[0].data).type === "compaction")
      })
    ) {
      report.preserved++
      continue
    }
    // Repair only a missing final assistant reply, never rewrite subsequent turns.
    if (existing.length !== expected.length) {
      const last = expected.at(-1)
      if (
        expected.length !== existing.length + 1 ||
        last?.type !== "assistant" ||
        existing.at(-1)?.type !== "user" ||
        db.query("select 1 from event where aggregate_id=? limit 1").get(id)
      ) {
        report.preserved++
        continue
      }
      const original = source.find((row) => row.id === last.id)
      const data = original && JSON.parse(original.data)
      if (!data || data.agent !== undefined || data.parentID !== existing.at(-1)?.id || !data.time?.completed) {
        report.preserved++
        continue
      }
      Schema.decodeUnknownSync(SessionMessage.Info)({ ...last.data, id: last.id, type: last.type })
      const changed = db.run("update event_sequence set seq=? where aggregate_id=? and seq=? and owner_id is null", [
        last.seq,
        id,
        last.seq - 1,
      ])
      if (changed.changes !== 1) throw new Error("unexpected session watermark")
      db.run(
        `insert into session_message(id,session_id,type,seq,time_created,time_updated,data) values(?,?,?,?,?,?,?)`,
        [last.id, id, last.type, last.seq, last.time_created, last.time_updated, JSON.stringify(last.data)],
      )
      const s = result.session
      db.run(
        `update session_v2 set cost=?,tokens_input=?,tokens_output=?,tokens_reasoning=?,tokens_cache_read=?,
        tokens_cache_write=? where id=?`,
        [
          s.cost ?? 0,
          s.tokens_input ?? 0,
          s.tokens_output ?? 0,
          s.tokens_reasoning ?? 0,
          s.tokens_cache_read ?? 0,
          s.tokens_cache_write ?? 0,
          id,
        ],
      )
      report.recovered++
    }
    removeParts.run(id)
    removeMessages.run(id)
    report.retired++
  }
  report.unmatched = Number(
    db
      .query(
        `select count(*) from message m where not exists
    (select 1 from session_message v where m.id=v.id and m.session_id=v.session_id)`,
      )
      .values()[0][0],
  )
  return report
}

export function prepare(source: string, target: string) {
  const parent = path.dirname(target)
  if (fs.existsSync(target) || ["-wal", "-shm", "-journal"].some((suffix) => fs.existsSync(target + suffix)))
    throw new Error("destination must be new")
  const size = fs.statSync(source).size
  const disk = fs.statfsSync(parent)
  if (disk.bavail * disk.bsize < size * 3 + 1024 ** 3) throw new Error("insufficient space for staging")
  const scratch = fs.mkdtempSync(path.join(parent, ".ocv-stage-"))
  try {
    const file = path.join(scratch, "candidate.db")
    // Restored WAL-mode snapshots have no shared-memory sidecar. Opening them
    // read-only fails on macOS. Only open the private clone, never the original.
    const snapshot = () => {
      if (["-wal", "-journal", "-shm"].some((s) => fs.existsSync(source + s)))
        throw new Error("use a standalone SQLite backup, not an open database")
      const stat = fs.statSync(source, { bigint: true })
      return [stat.ino, stat.size, stat.mtimeNs]
    }
    const original = snapshot()
    fs.copyFileSync(source, file, fs.constants.COPYFILE_FICLONE)
    if (!isDeepStrictEqual(snapshot(), original)) throw new Error("snapshot changed")
    fs.chmodSync(file, 0o600)
    const result = (() => {
      using db = new Database(file)
      if (!db.query("select 1 from sqlite_schema where name='session_v2'").get()) throw new Error("not V2")
      db.exec("pragma journal_mode=delete; pragma foreign_keys=on; pragma secure_delete=off")
      verify(db)
      const before = stats(db)
      const report = db.transaction(() => convert(db))()
      db.exec("vacuum")
      verify(db)
      const after = stats(db)
      for (const [table, count] of Object.entries(before.counts)) {
        if (table === "part" || table === "message") continue
        if (after.counts[table] !== Number(count) + (table === "session_message" ? report.recovered : 0))
          throw new Error(`unexpected row count in ${table}`)
      }
      return { ...report, before, after }
    })()
    fs.linkSync(file, target)
    return result
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  process.umask(0o077)
  const [action, source, target] = process.argv.slice(2)
  if (action === "report" && source) {
    using db = new Database(source, { readonly: true })
    console.log(JSON.stringify(stats(db)))
  } else if (action === "prepare" && source && target) console.log(JSON.stringify(prepare(source, target)))
  else throw new Error("history-storage.ts report DB | prepare DB NEW-CANDIDATE")
}
