import {connect} from 'cloudflare:sockets'
import {DurableObject} from 'cloudflare:workers'
import schema from './schema.sql'
import loginPage from './login.html'
import loginStyle from './login.css'
import {checkCode, cookie, newSession, protect, reveal, signedIn} from './security.mjs'
import {changeEvent, eventList, processDue, validateEmail} from './events.mjs'
import {verifySMTP, sendReminder} from './smtp.mjs'

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'Referrer-Policy': 'same-origin',
  'X-Robots-Tag': 'noindex, nofollow',
}
const json = (data,status=200) => Response.json(data,{status,headers})
const fail = (error,status=400) => json({error},status)
const login = (wrong=false) => new Response(
  loginPage.replace('<!--ERROR-->', wrong ? '<p role="alert">访问码不正确，请重新输入。</p>' : ''),
  {status: wrong ? 401 : 200, headers: {...headers,'Content-Type':'text/html; charset=utf-8'}})
const redirect = value => new Response(null, {status:303,headers:{...headers,Location:'/', 'Set-Cookie':value}})

async function preferences(db) {
  // Bootstraps a newly provisioned D1 without exposing a migration endpoint.
  const sql = 'SELECT name,value FROM preferences'
  const load = () => db.prepare(sql).all()
  let rows
  try {
    rows = await load()
  } catch (e) {
    if (!/no such table: (?:main\.)?preferences/i.test(e.message)) throw e
    await db.batch(schema.split(';').map(s=>s.trim()).filter(Boolean).map(s=>db.prepare(s)))
    rows = await load()
  }
  return Object.fromEntries(rows.results.map(r=>[r.name,r.value]))
}

function pref(db, key, value) {
  return db.prepare('INSERT OR REPLACE INTO preferences(name,value) VALUES (?,?)').bind(key,value)
}

async function saveSettings(env, data) {
  const db = env.DB
  const statements = [pref(db, 'recipient', validateEmail(data.email))]
  if ('smtp' in data) {
    if (data.smtp === null) {
      statements.push(db.prepare("DELETE FROM preferences WHERE name IN ('smtp','sender')"))
    } else {
      const {host, port, security, user, password} = data.smtp || {}
      const settings = {host, port, security, user, password}
      try {
        await verifySMTP(connect, settings)
      } catch (error) {
        return fail(error.message)
      }
      statements.push(pref(db,'smtp',await protect(env,settings)),pref(db,'sender',user))
      statements.push(db.prepare('UPDATE events SET retry_at=0 WHERE sent_at IS NULL AND attempts>0 AND retry_at <= unixepoch()'))
    }
  }
  await db.batch(statements)
}

async function reminders(env, config) {
  if (!config.smtp) return
  const settings = await reveal(env, config.smtp)
  await processDue(env.DB, async event => {
    const current = await env.DB.prepare("SELECT value FROM preferences WHERE name='smtp'").first()
    if (current?.value !== config.smtp) throw new Error('已变更发件设置')
    await sendReminder(connect,settings,event)
  })
}

// One durable alarm owns all reminders, independent of open browser sessions.
export class ReminderClock extends DurableObject {
  async wake() {
    const current = await this.ctx.storage.getAlarm()
    const first = Date.now() + 2000
    if (!current || first < current) await this.ctx.storage.setAlarm(first)
  }

  async alarm() {
    // Schedule the next check before network I/O, so an interrupted delivery
    // cannot disable future checks. A D1 lease prevents ordinary duplicates.
    await this.ctx.storage.setAlarm(Date.now() + 60000)
    const cfg = await preferences(this.env.DB)
    await reminders(this.env, cfg)
    await pref(this.env.DB, 'checked', String(Math.floor(Date.now() / 1000))).run()
  }
}

async function handle(request,env) {
  const {pathname:path,origin,protocol,hostname} = new URL(request.url)
  const method = request.method
  const read = method === 'GET' || method === 'HEAD'
  if (protocol !== 'https:' && !['127.0.0.1','localhost'].includes(hostname)) {
    return Response.redirect('https://' + hostname + '/', 308)
  }
  if (!env.APP_KEY || !env.ACCESS_CODE || env.ACCESS_CODE.length < 16 || !env.DB) {
    return fail('云端配置尚未就绪',503)
  }
  if (!read) {
    if (request.headers.get('Origin') !== origin) return fail('请求来源无效',403)
    const length = Number(request.headers.get('Content-Length'))
    if (!(length > 0 && length <= 32768)) return fail('请求大小无效',413)
  }
  if (read && path === '/login.css') return new Response(loginStyle,{headers:{...headers,'Content-Type':'text/css; charset=utf-8'}})
  if (read && ['/logo.svg','/landscape.png'].includes(path)) return env.ASSETS.fetch(request)
  if (method === 'POST' && path === '/unlock') {
    const code = new URLSearchParams(await request.text()).get('code')?.trim()
    if (!await checkCode(env,code)) return login(true)
    return redirect(await newSession(env))
  }
  if (method === 'POST' && path === '/logout') return redirect(cookie('',0))
  if (!await signedIn(env,request)) {
    if (read && path === '/') return login()
    return fail('请重新登录云端日历',401)
  }
  if (!path.startsWith('/api/')) {
    if (!read) return fail('不支持的操作',405)
    const asset = await env.ASSETS.fetch(request)
    const response = new Response(asset.body,asset)
    for (const [k,v] of Object.entries(headers)) response.headers.set(k,v)
    return response
  }

  const db = env.DB
  let cfg = await preferences(db)
  if (read) {
    if (path !== '/api/state') return fail('接口不存在',404)
  } else {
    if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') return fail('需要 JSON 数据',415)
    const data = await request.json().catch(()=>null)
    if (!data || Array.isArray(data) || typeof data !== 'object') return fail('请求内容有误')
    const match = /^\/api\/events(?:\/([1-9]\d{0,15}))?$/.exec(path)
    if (path === '/api/settings' && method === 'PUT') {
      const error = await saveSettings(env, data)
      if (error) return error
      cfg = await preferences(db)
    } else if (match) {
      await changeEvent(db, method, match[1] ? Number(match[1]) : null, data)
    } else return fail('接口不存在',404)
  }
  // On first use, on edits, or after an unusually long pause, wake the alarm.
  const old = Number(cfg.checked || 0) * 1000 < Date.now() - 180000
  if (old || !read) {
    try {
      await env.CLOCK.getByName('calendar').wake()
    } catch {
      cfg.clockError = true
    }
  }
  return json({
    events:await eventList(db),email:cfg.recipient || '',
    mail:{cloud:true,configured:!!cfg.smtp,sender:cfg.sender || '',external:false,
          checkedAt:Number(cfg.checked || 0),clockError:!!cfg.clockError || !!cfg.checked && old}
  })
}

export default {
  async fetch(request,env) {
    try {
      return await handle(request,env)
    } catch (error) {
      if ([400,404,405,409].includes(error.status)) return fail(error.message,error.status)
      return fail('云端服务暂时不可用，请稍后重试',503)
    }
  },
}
