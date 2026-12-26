import assert from 'node:assert/strict'
import {test} from 'node:test'
import {checkCode, newSession, signedIn, protect, reveal} from '../cloud/security.mjs'

const fresh = () => ({
  ACCESS_CODE: crypto.randomUUID(),
  APP_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
})

test('访问码、有效会话、过期与重置', async t => {
  const now = Date.now()
  const env = fresh()
  assert.ok(await checkCode(env,env.ACCESS_CODE))
  assert.equal(await checkCode(env,'incorrect'),false)
  const cookie = await newSession(env)
  assert.match(cookie,/Secure; HttpOnly; SameSite=Lax/)
  const request = new Request('https://example.test/', {headers:{cookie:cookie.split(';')[0]}})
  assert.ok(await signedIn(env,request))
  assert.equal(await signedIn({...env,ACCESS_CODE:crypto.randomUUID()},request),false)
  t.mock.method(Date,'now',()=> now + 15 * 86400000)
  assert.equal(await signedIn(env,request),false)
})

test('SMTP 配置只用独立的 Worker 密钥解密', async () => {
  const env = fresh()
  const config = {host:'smtp.example.org',user:'user@example.org',password:'local-fake-secret'}
  const encrypted = await protect(env,config)
  assert.ok(!encrypted.includes(config.password))
  assert.notEqual(encrypted,await protect(env,config))
  assert.deepEqual(await reveal({...env,ACCESS_CODE:crypto.randomUUID()},encrypted),config)
  await assert.rejects(reveal(fresh(),encrypted))
})
