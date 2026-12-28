import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { prepare } from "../script/history-storage"

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "ocv-history-"))
  const source = path.join(dir, "source.db")
  const target = path.join(dir, "candidate.db")
  const db = new Database(source)
  db.exec(`
    create table kv(key text, value text);
    insert into kv values('migration.v1-v2','{"phase":"completed"}');
    create table session(id text primary key);
    create table session_v2(id text primary key);
    insert into session values('ses_test');
    insert into session_v2 values('ses_test');
    create table message(id text primary key,session_id text,time_created integer,time_updated integer,data text);
    create table part(id text primary key,message_id text,session_id text,time_created integer,time_updated integer,data text);
    create table session_part(session_id text);
    create table session_message(id text primary key,session_id text,type text,seq integer,time_created integer,time_updated integer,data text);
    insert into message values('msg_000000000001aaaaaaaaaaaaaa','ses_test',1,2,
      '{"role":"user","time":{"created":1},"agent":"build","model":{"providerID":"provider","modelID":"model"}}');
    insert into part values('prt_1','msg_000000000001aaaaaaaaaaaaaa','ses_test',1,2,'{"type":"text","text":"hello"}');
    insert into session_message values('msg_000000000001aaaaaaaaaaaaaa','ses_test','user',0,1,2,
      '{"text":"hello","time":{"created":1}}');
  `)
  db.close()
  return { source, target, [Symbol.dispose]: () => rmSync(dir, { recursive: true }) }
}

test("only retires verified payloads in the new file", () => {
  using f = fixture()
  expect(prepare(f.source, f.target).retired).toBe(1)
  using src = new Database(f.source, { readonly: true })
  using dst = new Database(f.target, { readonly: true })
  expect(src.query("select * from message").all()).toHaveLength(1)
  expect(dst.query("select * from message").all()).toHaveLength(0)
  expect(dst.query("select * from part").all()).toHaveLength(0)
  expect(dst.query("select * from session_message").all()).toEqual(src.query("select * from session_message").all())
  expect(() => prepare(f.source, f.target)).toThrow()
})

test("changed V2 content preserves the original rows", () => {
  using f = fixture()
  const db = new Database(f.source)
  db.exec(`update session_message set data='{"text":"different","time":{"created":1}}'`)
  db.close()
  expect(prepare(f.source, f.target).retired).toBe(0)
  using dst = new Database(f.target, { readonly: true })
  expect(dst.query("select * from part").all()).toHaveLength(1)
})

test("refuses incomplete imports", () => {
  using f = fixture()
  const db = new Database(f.source)
  db.exec("delete from kv")
  db.close()
  expect(() => prepare(f.source, f.target)).toThrow("incomplete")
  expect(existsSync(f.target)).toBe(false)
})

test("repairs a missing final reply once and advances the replay watermark", () => {
  using f = fixture()
  const db = new Database(f.source)
  db.exec(`
    create table event(aggregate_id text);
    create table event_sequence(aggregate_id text primary key,seq integer, owner_id text);
    insert into event_sequence values('ses_test',0,null);
    insert into message values('msg_000000000002aaaaaaaaaaaaaa','ses_test',3,4,
      '{"role":"assistant","mode":"plan","parentID":"msg_000000000001aaaaaaaaaaaaaa",
        "time":{"created":3,"completed":4},"modelID":"model","providerID":"provider","finish":"stop",
        "path":{"cwd":"/tmp","root":"/tmp"},"cost":1,
        "tokens":{"input":1,"output":2,"reasoning":0,"cache":{"read":0,"write":0}}}');
    insert into part values('prt_2','msg_000000000002aaaaaaaaaaaaaa','ses_test',3,4,'{"type":"text","text":"reply"}');
  `)
  for (const column of [
    "cost",
    "tokens_input",
    "tokens_output",
    "tokens_reasoning",
    "tokens_cache_read",
    "tokens_cache_write",
  ])
    db.exec(`alter table session_v2 add column ${column} integer`)
  db.close()
  expect(prepare(f.source, f.target).recovered).toBe(1)
  using dst = new Database(f.target, { readonly: true })
  expect(dst.query("select seq from event_sequence").get()).toEqual({ seq: 1 })
  expect(dst.query("select data->>'$.content[0].text' as text from session_message where seq=1").get()).toEqual({
    text: "reply",
  })
  expect(prepare(f.target, f.target + ".again").recovered).toBe(0)
})

test("retains V1-only subtask text even when all projected rows match", () => {
  using f = fixture()
  const db = new Database(f.source)
  db.exec(`
    insert into message select 'msg_000000000002aaaaaaaaaaaaaa',session_id,3,4,data from message;
    insert into part values('prt_2','msg_000000000002aaaaaaaaaaaaaa','ses_test',3,4,
      '{"type":"subtask","prompt":"separate","description":"work","agent":"build"}');
  `)
  db.close()
  expect(prepare(f.source, f.target)).toMatchObject({ retired: 0, unmatched: 1 })
})
