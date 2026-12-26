import assert from 'node:assert/strict'
import {test} from 'node:test'
import {sendReminder, verifySMTP} from '../cloud/smtp.mjs'

const ssl = {
  host: 'smtp.example.org', port: 465, security: 'ssl',
  user: 'sender@example.org', password: 'demo-app-key',
}
const tls = {...ssl, port: 587, security: 'starttls'}
const event = {
  id: 10, email: 'reader+memo@example.net',
  title: '📚读书会与新书分享'.repeat(6),
  note: '带上笔记本\n.\r\nRCPT TO:<other@example.org>',
  start_at: Date.parse('2026-12-31T16:05:00Z') / 1000,
}
const greeting = '220-welcome\r\n220 ready'
const plain = '250-welcome\r\n250-AUTH LOGIN PLAIN\r\n250 SIZE 12345'
const upgrade = '250-smtp.example.org\r\n250-AUTH LOGIN\r\n250 STARTTLS'
const hello = 'EHLO calendar.local'
const auth = 'AUTH PLAIN ' + btoa('\0' + ssl.user + '\0' + ssl.password)
const decode = data => Buffer.from(data, 'base64').toString('utf8')

// A real pair of Web Streams per socket. Each client write unlocks the next
// scripted reply. Fragmentation covers partial codes, UTF-8 and CRLF boundaries.
function server(replies, afterUpgrade) {
  const state = {initial: [], upgraded: [], closes: 0}
  function socket(log, script) {
    let controller
    function reply(text) {
      if (text === null) return controller.close()
      if (text === 'hang') return
      if (text instanceof Error) throw text
      if (text === undefined) throw new Error('unexpected command')
      const bytes = new TextEncoder().encode(text + '\r\n')
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
    }
    const readable = new ReadableStream({start(c) { controller = c }})
    const writable = new WritableStream({
      write(chunk) {
        const text = new TextDecoder().decode(chunk)
        if (!text.endsWith('\r\n')) throw new Error('missing CRLF')
        log.push(text.slice(0, -2))
        reply(script.shift())
      },
    })
    if (log === state.initial) reply(script.shift())
    return {
      readable, writable, opened: Promise.resolve({}), closed: Promise.resolve(),
      async close() { state.closes++ },
      startTls() {
        state.released = !readable.locked && !writable.locked
        if (!afterUpgrade) throw new Error('TLS failure ' + ssl.password)
        return socket(state.upgraded, afterUpgrade)
      },
    }
  }
  state.connect = (address, options) => {
    state.address = address
    state.options = options
    return socket(state.initial, replies)
  }
  return state
}

test('465 使用隐式 TLS，分段多行响应，LOGIN 验证不投递邮件', async () => {
  const mock = server([greeting, '250-你好\r\n250-AUTH=LOGIN\r\n250 OK',
    '334 VXNlcm5hbWU6', '334 UGFzc3dvcmQ6', '235 OK', '221 goodbye'])
  await verifySMTP(mock.connect, ssl)
  assert.deepEqual(mock.address, {hostname: ssl.host, port: 465})
  assert.equal(mock.options.secureTransport, 'on')
  assert.deepEqual(mock.initial, [hello, 'AUTH LOGIN', btoa(ssl.user), btoa(ssl.password), 'QUIT'])
  assert.equal(mock.closes, 1)
})

test('587 升级后重新 EHLO 和验证，正确发送北京时间、长中文标题、备注及独立收件人', async () => {
  const mock = server([greeting, upgrade, '220 Start TLS'],
    [plain, '235 OK', '250 OK', '251 Forward', '354 Send', '250 Delivered', '221 Bye'])
  await sendReminder(mock.connect, tls, event)
  assert.equal(mock.options.secureTransport, 'starttls')
  assert.equal(mock.address.port, 587)
  assert.equal(mock.released, true)
  assert.deepEqual(mock.initial, [hello, 'STARTTLS'])
  assert.deepEqual(mock.upgraded.slice(0, 5), [hello, auth,
    'MAIL FROM:<' + ssl.user + '>', 'RCPT TO:<' + event.email + '>', 'DATA'])
  const [headers, body] = mock.upgraded[5].split('\r\n\r\n')
  assert.ok(headers.includes('From: <' + ssl.user + '>'))
  assert.ok(headers.includes('To: <' + event.email + '>'))
  const words = Array.from(headers.matchAll(/=\?UTF-8\?B\?(\S+?)\?=/g))
  assert.ok(words.every(word => word[0].length <= 75))
  assert.equal(words.map(word => decode(word[1])).join(''), '日程提醒｜' + event.title)
  const lines = body.split('\r\n')
  assert.equal(lines.pop(), '.')
  assert.ok(lines.every(line => /^[A-Za-z0-9+/=]{1,76}$/.test(line)))
  const text = decode(lines.join(''))
  assert.match(text, /2027年01月01日 星期五 00:05（北京时间）/)
  assert.ok(text.includes(event.note.replace(/\r?\n/g, '\r\n')))
  assert.equal(mock.upgraded[6], 'QUIT')
  assert.equal(mock.closes, 1)
})

test('升级不可用、服务器拒绝或 TLS 握手失败时不发送任何认证信息', async () => {
  for (const replies of [[greeting, plain], [greeting, upgrade, '454 unavailable'],
    [greeting, upgrade, '220 ready']]) {
    const mock = server(replies)
    await assert.rejects(verifySMTP(mock.connect, tls), /STARTTLS|无法连接/)
    assert.ok(mock.initial.every(line => [hello, 'STARTTLS'].includes(line)))
    assert.equal(mock.closes, 1)
  }
  const mock = server([greeting, upgrade, '220 ready'], ['250-no AUTH\r\n250 OK'])
  await assert.rejects(verifySMTP(mock.connect, tls), /未提供/)
  assert.deepEqual(mock.upgraded, [hello])
})

test('长授权码使用 PLAIN 挑战应答，避免超长 AUTH 命令', async () => {
  const password = 'x'.repeat(500)
  const mock = server([greeting, plain, '334 ', '235', '221'])
  await verifySMTP(mock.connect, {...ssl, password})
  assert.equal(mock.initial[1], 'AUTH PLAIN')
  assert.equal(decode(mock.initial[2]), '\0' + ssl.user + '\0' + password)
})

test('授权码、地址和服务器返回的敏感信息不会进入错误提示', async () => {
  for (const response of ['535 invalid ' + ssl.password, new Error(auth)]) {
    const mock = server([greeting, plain, response])
    await assert.rejects(verifySMTP(mock.connect, ssl), err => {
      assert.match(err.message, /登录失败|无法连接/)
      assert.ok(!err.message.includes(ssl.password) && !err.message.includes(auth))
      return true
    })
    assert.equal(mock.closes, 1)
    assert.deepEqual(mock.initial, [hello, auth])
  }
})

test('投递拒绝和传输中断会报错，成功后断开或 QUIT 失败仍视为成功', async () => {
  const rejected = server([greeting, plain, '235', '250', '550 invalid'])
  await assert.rejects(sendReminder(rejected.connect, ssl, event), /拒绝了收件邮箱/)
  assert.ok(!rejected.initial.includes('DATA'))
  const commands = [greeting, plain, '235', '250', '250', '354']
  for (const response of ['554 rejected', null]) {
    const mock = server([...commands, response])
    await assert.rejects(sendReminder(mock.connect, ssl, event), /未接受|断开/)
  }
  for (const response of ['500', null, new Error('already closed')]) {
    const mock = server([...commands, '250 accepted', response])
    await sendReminder(mock.connect, ssl, event)
    assert.equal(mock.initial.filter(line => line === 'DATA').length, 1)
    assert.equal(mock.closes, 1)
  }
})

test('非法端口、主机、头部注入或多个收件人均在连接前拒绝', async () => {
  const mock = server([])
  for (const bad of [{port: 25}, {security: 'starttls'}, {host: 'smtp://example.org'},
    {host: '127.0.0.1'}, {user: 'user@example.org\r\nCc: c@example.org'}, {password: ''}]) {
    await assert.rejects(verifySMTP(mock.connect, {...ssl, ...bad}))
  }
  for (const bad of [{title: 'title\r\nBcc: a@example.com'}, {email: 'a@example.com,b@example.com'},
    {email: 'a@example.com>\r\nRCPT TO:<b@example.com'}, {start_at: NaN}]) {
    await assert.rejects(sendReminder(mock.connect, ssl, {...event, ...bad}))
  }
  assert.equal(mock.address, undefined)
})

test('拒绝格式错误或过大的多行响应', async () => {
  for (const malformed of ['220-first\r\n250 second', '220?', '220 ' + 'x'.repeat(33000)]) {
    const mock = server([malformed])
    await assert.rejects(verifySMTP(mock.connect, ssl), /响应异常/)
    assert.equal(mock.closes, 1)
  }
})

test('建立 TLS 连接失败时关闭套接字并隐藏底层错误', async () => {
  let closed = false
  const connect = () => ({
    opened: Promise.reject(new Error(ssl.password)),
    closed: Promise.reject(new Error(ssl.password)),
    async close() { closed = true },
  })
  await assert.rejects(verifySMTP(connect, ssl), err => {
    assert.match(err.message, /无法连接/)
    assert.ok(!err.message.includes(ssl.password))
    return true
  })
  assert.ok(closed)
})

test('服务器无响应时按时释放连接', async t => {
  const realTimeout = setTimeout
  t.mock.method(globalThis, 'setTimeout', callback => realTimeout(callback, 5))
  const mock = server(['hang'])
  await assert.rejects(verifySMTP(mock.connect, ssl), /超时/)
  assert.equal(mock.closes, 1)
})

test('服务器已接受 DATA 后 QUIT 超时仍视为成功', async t => {
  const realTimeout = setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => realTimeout(fn, ms === 1000 ? 5 : ms))
  const mock = server([greeting, plain, '235', '250', '250', '354', '250 accepted', 'hang'])
  await sendReminder(mock.connect, ssl, event)
  assert.equal(mock.initial.at(-1), 'QUIT')
  assert.equal(mock.closes, 1)
})
