import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {changeEvent, eventList, processDue, validateEmail} from '../cloud/events.mjs'

const schema = readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8')
const EVENT = {title: '日程', start: '2026-01-02T08:00', email: 'reader+memo@example.org'}
const NOW = Date.UTC(2026, 0, 1) / 1000

// Only the D1 binding is simulated. The schema and all SQL run against SQLite.
function fixture(t) {
  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  sql.exec(schema)
  const db = {
    sql, time: NOW, queries: 0,
    prepare(query) {
      const stmt = sql.prepare(query)
      const bind = (...args) => ({
        bind,
        async first() {
          db.queries++
          const row = stmt.get(...args)
          return row ? {...row} : null
        },
        async all() {
          db.queries++
          return {results: stmt.all(...args).map(row => ({...row}))}
        },
        async run() {
          db.queries++
          const {changes} = stmt.run(...args)
          // Interleave a second request after a successful write.
          if (changes && db.afterWrite) {
            const callback = db.afterWrite
            db.afterWrite = undefined
            await callback()
          }
          return {meta: {changes}}
        },
      })
      return bind()
    },
    insert(offset, email = EVENT.email) {
      sql.prepare('INSERT INTO events(title, start_at, email) VALUES(?, ?, ?)')
        .run(EVENT.title, db.time + offset, email)
    },
    status(id = 1) {
      return {...sql.prepare('SELECT sent_at, attempts, retry_at FROM events WHERE id = ?').get(id)}
    },
  }
  t.mock.method(Date, 'now', () => db.time * 1000)
  return db
}

test('imported IDs, history, Beijing time, snapshot shape, editing and deletion', async t => {
  const db = fixture(t)
  db.sql.exec("INSERT INTO events(id, title, start_at) VALUES(10, '导入', 0)")
  db.sql.exec(schema)
  await changeEvent(db, 'POST', null, EVENT)
  await changeEvent(db, 'POST', null, {title: '  旧日程  ', start: '2020-02-29T00:15'})
  const [imported, past, upcoming] = await eventList(db)
  assert.equal(imported.id, 10)
  assert.deepEqual(past, {
    id: 12, title: '旧日程', start_at: Date.UTC(2020, 1, 28, 16, 15) / 1000,
    note: '', email: '', sent_at: null, attempts: 0, revision: 1,
  })
  assert.equal(upcoming.start_at, NOW + 86400)
  await changeEvent(db, 'PUT', 12, {...EVENT, revision: 1, note: '甲\n乙'})
  const updated = await eventList(db)
  assert.deepEqual(updated.map(e => e.id), [10, 11, 12])
  assert.equal(updated[2].note, '甲\n乙')
  await assert.rejects(changeEvent(db, 'DELETE', 12, {revision: 1}), {status: 409})
  await changeEvent(db, 'DELETE', 12, {revision: 2})
  await assert.rejects(changeEvent(db, 'PUT', 12, {}), {status: 404})
  await assert.rejects(changeEvent(db, 'POST', 11, EVENT), {status: 405})
  assert.deepEqual(await eventList(db), [imported, upcoming])
})

test('strict dates, text and single-recipient addresses', async t => {
  const db = fixture(t)
  assert.equal(validateEmail(), '')
  assert.equal(validateEmail('  '), '')
  assert.equal(validateEmail('  ' + EVENT.email + ' '), EVENT.email)
  for (const bad of ['a@b', 'a..b@example.net', 'a@example.org,b@example.org', 'a@-mail.org',
    'a@example.org\r\nCc:b@example.org', 'x'.repeat(65) + '@example.org', 12, null]) {
    assert.throws(() => validateEmail(bad), {status: 400})
  }
  const invalid = {
    start: ['1900-12-31T23:59', '2101-01-01T00:00', '2025-02-29T00:00', '2026-2-01T08:00',
      '2026-01-01T24:00', '2026-01-01T09:60', '2026-01-01'],
    title: [' ', 'x\ny', 'x\u2028y', '😀'.repeat(101), 12],
    note: ['\0', '\ud800', '文'.repeat(2001)],
    email: ['abc'],
  }
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values)
      await assert.rejects(changeEvent(db, 'POST', null, {...EVENT, [key]: value}), {status: 400})
  }
  assert.deepEqual(await eventList(db), [])
  for (const start of ['1901-01-01T00:00', '2100-12-31T23:59'])
    await changeEvent(db, 'POST', null, {title: '😀'.repeat(100), start})
})

test('concurrent edits cannot both commit against the same revision', async t => {
  const db = fixture(t)
  await changeEvent(db, 'POST', null, EVENT)
  for (const revision of ['1', true, null])
    await assert.rejects(changeEvent(db, 'DELETE', 1, {revision}), {status: 409})
  const results = await Promise.allSettled(['甲', '乙'].map(title =>
    changeEvent(db, 'PUT', 1, {...EVENT, revision: 1, title})))
  const failed = results.filter(result => result.status === 'rejected')
  assert.equal(failed.length, 1)
  assert.equal(failed[0].reason.status, 409)
  assert.equal((await eventList(db))[0].revision, 2)
})

test('24h window, late reminders, parallel workers, no duplicates or past mail', async t => {
  const db = fixture(t)
  for (const offset of [86401, 86400, 3600, 0, -1]) db.insert(offset)
  db.insert(60, '')
  const ids = []
  const deliver = async event => { ids.push(event.id) }
  await Promise.all([processDue(db, deliver), processDue(db, deliver)])
  await processDue(db, deliver)
  assert.deepEqual(ids.sort(), [2, 3])
  db.time++
  await processDue(db, deliver)
  assert.deepEqual(ids, [2, 3, 1])
  assert.deepEqual(db.status(1), {sent_at: NOW + 1, attempts: 0, retry_at: 0})
})

test('recheck deletion, rescheduling, expiration and updated text immediately before sending', async t => {
  const db = fixture(t)
  for (const offset of [60, 120, 180, 190]) db.insert(offset)
  db.afterWrite = () => db.sql.exec(`
    DELETE FROM events WHERE id = 1;
    UPDATE events SET start_at = start_at + 172800, retry_at = 0, revision = 2 WHERE id = 2;`)
  const delivered = []
  const send = async event => { delivered.push(event.title) }
  await processDue(db, async event => {
    delivered.push(event.id)
    db.time += 200
  })
  assert.deepEqual(delivered, [3])
  db.insert(10)
  db.afterWrite = () => { db.time += 10 }
  await processDue(db, send)
  db.insert(180)
  db.afterWrite = () => db.sql.exec("UPDATE events SET title = '新标题', revision = 2 WHERE id = 6")
  await processDue(db, send)
  assert.deepEqual(delivered, [3, '新标题'])
})

test('text edits preserve delivery, recipient and time changes revoke old claims', async t => {
  const db = fixture(t)
  await changeEvent(db, 'POST', null, EVENT)
  let revision = 1
  const edit = changes => changeEvent(db, 'PUT', 1, {...EVENT, revision: revision++, ...changes})
  await processDue(db, () => edit({note: '更新'}))
  assert.equal(db.status().sent_at, NOW)
  await edit({title: '新标题'})
  assert.equal(db.status().sent_at, NOW)
  await edit({email: 'other@example.org'})
  assert.deepEqual(db.status(), {sent_at: null, attempts: 0, retry_at: 0})
  let address
  await processDue(db, async event => {
    address = event.email
    await edit({start: '2026-01-02T09:00', email: event.email})
  })
  assert.equal(address, 'other@example.org')
  assert.deepEqual(db.status(), {sent_at: null, attempts: 0, retry_at: 0})
})

test('a failed obsolete delivery leaves the new recipient ready and does not block later events', async t => {
  const db = fixture(t)
  db.insert(86400)
  db.insert(86400)
  const recipients = []
  async function deliver(event) {
    recipients.push(event.email)
    if (event.id === 1 && event.revision === 1) {
      await changeEvent(db, 'PUT', 1, {...EVENT, revision: 1, email: 'new@example.org'})
      throw new Error('unreachable mailbox')
    }
  }
  await processDue(db, deliver)
  assert.deepEqual(db.status(), {sent_at: null, attempts: 0, retry_at: 0})
  assert.equal(db.status(2).sent_at, NOW)
  await processDue(db, deliver)
  assert.deepEqual(recipients, [EVENT.email, EVENT.email, 'new@example.org'])
  assert.equal(db.status().sent_at, NOW)
})

test('abandoned lease, exponential backoff, later recovery and per-run query limit', async t => {
  const db = fixture(t)
  db.insert(86400)
  db.sql.prepare('UPDATE events SET retry_at = ?').run(NOW + 300)
  let tries = 0
  const fail = async () => { tries++; throw new Error('provider error') }
  await processDue(db, fail)
  assert.equal(tries, 0)
  db.time += 300
  for (const seconds of [60, 120, 240, 480, 960, 1920, 3600, 3600]) {
    await processDue(db, fail)
    assert.deepEqual(db.status(), {sent_at: null, attempts: tries, retry_at: db.time + seconds})
    db.time += seconds
  }
  await processDue(db, async () => {})
  assert.deepEqual(db.status(), {sent_at: db.time, attempts: 0, retry_at: 0})
  for (let i = 0; i < 10; i++) db.insert(1800)
  db.queries = 0
  const ids = []
  const deliver = async event => { ids.push(event.id) }
  await processDue(db, deliver)
  assert.equal(ids.length, 8)
  assert.ok(db.queries <= 25)
  await processDue(db, deliver)
  assert.equal(new Set(ids).size, 10)
})
