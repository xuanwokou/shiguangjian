// Cloudflare Workers TCP sockets. The entry point supplies connect so tests can
// use scripted Web Streams without opening a network connection.
const encoder = new TextEncoder()
const CRLF = '\r\n'
const LOGIN_ERROR = 'SMTP 登录失败，请检查发件邮箱、授权码和 SMTP 服务开关'
const CONNECTION_ERROR = '无法连接 SMTP 服务器，请检查服务器地址、端口和加密方式'
const PROTOCOL_ERROR = 'SMTP 服务器响应异常，请检查服务器地址和加密方式'
const SEND_ERROR = 'SMTP 服务器未接受这封提醒邮件，请稍后再试'
class SMTPError extends Error {}

function domain(value) {
  return typeof value === 'string' && value.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value)
}

function mailbox(value) {
  if (typeof value !== 'string' || value.length > 254) return false
  const [local, host, extra] = value.split('@')
  return extra === undefined && domain(host) && local.length <= 64 &&
    local.split('.').every(part => /^[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+$/i.test(part))
}

function validate(settings) {
  if (!domain(settings?.host)) throw new SMTPError('请填写有效的 SMTP 服务器域名')
  if (!(settings.security === 'ssl' && settings.port === 465) &&
      !(settings.security === 'starttls' && settings.port === 587)) {
    throw new SMTPError('请使用 SSL 端口 465 或 STARTTLS 端口 587')
  }
  if (!mailbox(settings.user)) throw new SMTPError('请填写有效的发件邮箱')
  if (typeof settings.password !== 'string' || !settings.password.trim() ||
      settings.password.length > 1024 || /[\x00-\x1f\x7f]/.test(settings.password)) {
    throw new SMTPError('请填写有效的 SMTP 授权码')
  }
}

function base64(value) {
  let binary = ''
  for (const byte of encoder.encode(value)) binary += String.fromCharCode(byte)
  return btoa(binary)
}

// Fold RFC 2047 encoded words on character boundaries, including emoji.
function subject(title) {
  const words = []
  let chunk = ''
  for (const ch of '日程提醒｜' + title) {
    if (encoder.encode(chunk + ch).length > 42) {
      words.push(chunk)
      chunk = ''
    }
    chunk += ch
  }
  words.push(chunk)
  return words.map(part => '=?UTF-8?B?' + base64(part) + '?=').join(CRLF + ' ')
}

function message(sender, event) {
  if (!mailbox(event?.email)) throw new SMTPError('请填写有效的收件邮箱')
  const {title, start_at, note = ''} = event
  if (typeof title !== 'string' || !title.trim() || title.length > 200 ||
      /[\x00-\x1f\x7f\u2028\u2029]/.test(title) ||
      typeof note !== 'string' || note.length > 4000 || !Number.isSafeInteger(start_at)) {
    throw new SMTPError('请检查日程标题、时间和备注')
  }
  const start = new Date((start_at + 8 * 3600) * 1000)
  if (Number.isNaN(start.getTime())) throw new SMTPError('请检查日程时间')
  const [date, time] = start.toISOString().split('T')
  const when = date.replace('-', '年').replace('-', '月') + '日 星期' +
    '日一二三四五六'[start.getUTCDay()] + ' ' + time.slice(0, 5) + '（北京时间）'
  const body = [title, '', when]
  if (note) body.push('', '备注', note.replace(/\r\n?|\n/g, CRLF))
  // The base64 alphabet contains no dot, so user text can never end DATA.
  const lines = base64(body.join(CRLF) + CRLF).match(/.{1,76}/g)
  return [
    'From: <' + sender + '>',
    'To: <' + event.email + '>',
    'Date: ' + new Date().toUTCString().replace('GMT', '+0000'),
    'Message-ID: <' + crypto.randomUUID() + '@' + sender.split('@')[1] + '>',
    'Subject: ' + subject(title),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '', ...lines, '.',
  ].join(CRLF)
}

class Session {
  constructor() {
    // A single deadline also bounds slow trickles of incomplete replies.
    this.deadline = new Promise((_, reject) => {
      this.timer = setTimeout(() => reject(new SMTPError('SMTP 连接超时，请稍后再试')), 20000)
    })
  }

  wait(operation) {
    return Promise.race([operation, this.deadline])
  }

  async attach(socket) {
    this.socket = socket
    socket.closed.catch(() => {}) // Errors are handled by opened/read/write.
    await this.wait(socket.opened)
    this.reader = socket.readable.getReader()
    this.writer = socket.writable.getWriter()
    this.buffer = ''
    this.decoder = new TextDecoder()
  }

  async response(expected, error = PROTOCOL_ERROR) {
    const lines = []
    let size = this.buffer.length
    let code
    while (lines.length < 100) {
      let end
      let offset = 0
      while ((end = this.buffer.indexOf(CRLF, offset)) === -1) {
        const {value, done} = await this.wait(this.reader.read())
        if (done) throw new SMTPError('SMTP 连接提前断开，请稍后再试')
        size += value.byteLength
        if (size > 32768) throw new SMTPError(PROTOCOL_ERROR)
        // Keep the preceding byte in case CRLF straddles two TCP chunks.
        offset = Math.max(0, this.buffer.length - 1)
        this.buffer += this.decoder.decode(value, {stream: true})
      }
      const match = /^([2-5]\d\d)(?:([ -])(.*))?$/.exec(this.buffer.slice(0, end))
      this.buffer = this.buffer.slice(end + 2)
      if (!match || (code && code !== match[1])) throw new SMTPError(PROTOCOL_ERROR)
      code = match[1]
      lines.push(match[3] || '')
      if (match[2] !== '-') {
        if (!expected.includes(Number(code))) throw new SMTPError(error)
        return lines
      }
    }
    throw new SMTPError(PROTOCOL_ERROR)
  }

  async command(text, expected, error) {
    await this.wait(this.writer.write(encoder.encode(text + CRLF)))
    return this.response(expected, error)
  }

  async login(connect, {host, port, security, user, password}) {
    const secureTransport = security === 'ssl' ? 'on' : 'starttls'
    await this.attach(connect({hostname: host, port}, {secureTransport}))
    await this.response([220], CONNECTION_ERROR)
    const hello = () => this.command('EHLO calendar.local', [250])
    let capabilities = await hello()
    if (security === 'starttls') {
      const tlsError = '无法启用 STARTTLS，请检查服务器及端口设置'
      if (!capabilities.some(line => /^STARTTLS\s*$/i.test(line))) throw new SMTPError(tlsError)
      await this.command('STARTTLS', [220], tlsError)
      if (this.buffer) throw new SMTPError(tlsError)
      this.reader.releaseLock()
      this.writer.releaseLock()
      // startTls retires the original socket, streams and pre-TLS capabilities.
      await this.attach(this.socket.startTls())
      capabilities = await hello()
    }
    const auth = capabilities.filter(line => /^AUTH[ =]/i.test(line))
      .flatMap(line => line.toUpperCase().split(/[ =]+/).slice(1))
    if (auth.includes('PLAIN')) {
      const data = base64('\0' + user + '\0' + password)
      if (data.length + 13 <= 512) {
        await this.command('AUTH PLAIN ' + data, [235], LOGIN_ERROR)
      } else {
        await this.command('AUTH PLAIN', [334], LOGIN_ERROR)
        await this.command(data, [235], LOGIN_ERROR)
      }
    } else if (auth.includes('LOGIN')) {
      await this.command('AUTH LOGIN', [334], LOGIN_ERROR)
      await this.command(base64(user), [334], LOGIN_ERROR)
      await this.command(base64(password), [235], LOGIN_ERROR)
    } else {
      throw new SMTPError('该服务器未提供 LOGIN 或 PLAIN 邮箱授权码登录方式')
    }
  }

  async quit() {
    // Acceptance is final. Do not stall the queue if QUIT stalls or fails.
    let timer
    try {
      await Promise.race([
        this.command('QUIT', [221]),
        new Promise(resolve => { timer = setTimeout(resolve, 1000) }),
      ])
    } catch {
      // Closing the connection after accepting DATA is common.
    } finally {
      clearTimeout(timer)
    }
  }

  close() {
    clearTimeout(this.timer)
    // A pending read may prevent releasing the lock. Socket.close also cancels it.
    try { this.reader?.releaseLock() } catch {}
    try { this.writer?.releaseLock() } catch {}
    try { this.socket?.close().catch(() => {}) } catch {}
  }
}

async function run(connect, settings, event) {
  validate(settings)
  const sender = settings.user
  const recipient = event?.email
  const data = event ? message(sender, event) : null
  const smtp = new Session()
  try {
    await smtp.login(connect, settings)
    if (data) {
      await smtp.command('MAIL FROM:<' + sender + '>', [250], 'SMTP 服务器拒绝了发件邮箱')
      await smtp.command('RCPT TO:<' + recipient + '>', [250, 251], 'SMTP 服务器拒绝了收件邮箱')
      await smtp.command('DATA', [354], SEND_ERROR)
      await smtp.command(data, [250], SEND_ERROR)
    }
    await smtp.quit()
  } catch (error) {
    // Never forward server reply text, socket details or credentials to a caller.
    if (error instanceof SMTPError) throw error
    throw new SMTPError(CONNECTION_ERROR)
  } finally {
    smtp.close()
  }
}

export async function verifySMTP(connect, settings) {
  await run(connect, settings)
}

export async function sendReminder(connect, settings, event) {
  if (!event) throw new SMTPError('缺少日程信息')
  await run(connect, settings, event)
}
