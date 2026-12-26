const FIELDS = 'id, title, start_at, note, email, sent_at, attempts, revision'
const EMAIL = /^[a-zA-Z0-9!#$%&'*+\/=?^_\x60{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+\/=?^_\x60{|}~-]+)*@(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/
const DAY = 86400
const LEASE = 300
const BATCH_SIZE = 8

function problem(message, status = 400) {
  throw Object.assign(new Error(message), {status})
}

function field(value = '', limit) {
  // Match Python's code point limits, including astral characters such as emoji.
  if (typeof value !== 'string' || value.includes('\0') || [...value].length > limit)
    problem('请检查输入内容及长度')
  if (!value.isWellFormed()) problem('输入内容包含无效字符')
  return value.trim()
}

export function validateEmail(value) {
  const email = field(value, 254)
  if (email && (!EMAIL.test(email) || email.indexOf('@') > 64))
    problem('请填写一个有效的收件邮箱')
  return email
}

function parseEvent(data) {
  const title = field(data.title, 100)
  if (!title || /[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/.test(title)) problem('请输入日程标题')
  const raw = field(data.start, 16)
  // Parse strictly as wall time first, then apply the same fixed UTC+8 offset as server.py.
  const wall = new Date(raw + 'Z')
  if (!Number.isFinite(wall.getTime()) || wall.getUTCFullYear() < 1901 ||
      wall.getUTCFullYear() > 2100 || wall.toISOString().slice(0, 16) !== raw)
    problem('请选择 1901 至 2100 年间的有效日期和时间')
  return [title, wall.getTime() / 1000 - 8 * 3600, field(data.note, 2000), validateEmail(data.email)]
}

export async function eventList(db) {
  const {results} = await db.prepare(`SELECT ${FIELDS} FROM events ORDER BY start_at, id`).all()
  return results
}

export async function changeEvent(db, method, id, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) problem('请求内容有误')
  if (method === 'POST' && id === null) {
    await db.prepare('INSERT INTO events(title, start_at, note, email) VALUES(?, ?, ?, ?)')
      .bind(...parseEvent(data)).run()
    return
  }
  if (!Number.isSafeInteger(id) || id <= 0 || !['PUT', 'DELETE'].includes(method))
    problem('不支持的操作', 405)

  const old = await db.prepare('SELECT revision, start_at, email FROM events WHERE id = ?').bind(id).first()
  if (!old) problem('这条日程已被删除，请刷新页面', 404)
  const conflict = '其他页面已修改此日程，请刷新后再试'
  if (data.revision !== old.revision) problem(conflict, 409)

  // Compare the version in the write itself. Another request can commit after the read.
  let statement
  if (method === 'DELETE') {
    statement = db.prepare('DELETE FROM events WHERE id = ? AND revision = ?').bind(id, old.revision)
  } else {
    const values = parseEvent(data)
    const reset = old.start_at !== values[1] || old.email !== values[3]
      ? ', sent_at = NULL, attempts = 0, retry_at = 0' : ''
    statement = db.prepare(`UPDATE events SET title = ?, start_at = ?, note = ?, email = ?,
                            revision = revision + 1${reset} WHERE id = ? AND revision = ?`)
      .bind(...values, id, old.revision)
  }
  const {meta} = await statement.run()
  if (!meta.changes) problem(conflict, 409)
}

// A reschedule or change of address clears retry_at and revokes the old claim.
// Editing just the title or notes preserves it, including during delivery.
const OWNED = 'id = ? AND email = ? AND start_at = ? AND retry_at = ? AND sent_at IS NULL'
const now = () => Math.floor(Date.now() / 1000)

export async function processDue(db, deliver) {
  const start = now()
  // At most 1 + 3 * BATCH_SIZE D1 queries. Later invocations drain a larger queue.
  const {results} = await db.prepare(`
    SELECT id, email, start_at, retry_at, revision FROM events
    WHERE sent_at IS NULL AND email <> '' AND retry_at <= ? AND start_at > ? AND start_at <= ?
    ORDER BY start_at, id LIMIT ?`).bind(start, start, start + DAY, BATCH_SIZE).all()

  for (const row of results) {
    const time = now()
    if (row.start_at <= time) continue
    const until = time + LEASE
    const key = [row.id, row.email, row.start_at]
    const {meta} = await db.prepare(`UPDATE events SET retry_at = ? WHERE ${OWNED} AND revision = ?`)
      .bind(until, ...key, row.retry_at, row.revision).run()
    if (!meta.changes) continue

    const claim = [...key, until]
    const event = await db.prepare(`SELECT ${FIELDS} FROM events WHERE ${OWNED}`).bind(...claim).first()
    if (!event || event.start_at <= now() || until <= now()) continue
    try {
      await deliver(event)
    } catch {
      // Keep provider errors private. Retry after 1, 2, 4, ... minutes, up to one hour.
      await db.prepare(`UPDATE events SET retry_at = ? + min(3600, 60 << min(attempts, 6)),
                        attempts = attempts + 1 WHERE ${OWNED}`).bind(now(), ...claim).run()
      continue
    }
    await db.prepare(`UPDATE events SET sent_at = ?, attempts = 0, retry_at = 0 WHERE ${OWNED}`)
      .bind(now(), ...claim).run()
  }
}
