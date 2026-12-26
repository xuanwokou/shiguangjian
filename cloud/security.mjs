const encoder = new TextEncoder()
const bytes = text => encoder.encode(text)
const toB64 = data => btoa(String.fromCharCode(...new Uint8Array(data)))
const fromB64 = text => Uint8Array.from(atob(text), ch => ch.charCodeAt(0))
const cookieName = '__Host-shiguangjian'
const lifetime = 14 * 86400

// Independent encryption and signing keys. Only the signed session goes to the browser.
async function derive(env, usage) {
  const key = await crypto.subtle.importKey('raw', fromB64(env.APP_KEY), 'HKDF', false, ['deriveKey'])
  const params = {name:'HKDF', hash:'SHA-256', salt:bytes('shiguangjian-v1'), info:bytes(usage)}
  return usage === 'mail'
    ? crypto.subtle.deriveKey(params, key, {name:'AES-GCM', length:256}, false, ['encrypt', 'decrypt'])
    : crypto.subtle.deriveKey(params, key, {name:'HMAC', hash:'SHA-256'}, false, ['sign', 'verify'])
}

export async function protect(env, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const blob = await crypto.subtle.encrypt({name:'AES-GCM', iv}, await derive(env, 'mail'), bytes(JSON.stringify(value)))
  return toB64(iv) + '.' + toB64(blob)
}

export async function reveal(env, sealed) {
  const [iv, data] = sealed.split('.').map(fromB64)
  const plaintext = await crypto.subtle.decrypt({name:'AES-GCM', iv}, await derive(env, 'mail'), data)
  return JSON.parse(new TextDecoder().decode(plaintext))
}

export async function checkCode(env, code) {
  if (!code || code.length > 80) return false
  const key = await derive(env, 'login')
  const signature = await crypto.subtle.sign('HMAC', key, bytes(env.ACCESS_CODE))
  return crypto.subtle.verify('HMAC', key, signature, bytes(code))
}

export function cookie(value, age = lifetime) {
  return cookieName + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + age
}

export async function newSession(env) {
  const id = Math.floor(Date.now() / 1000 + lifetime) + '.' + crypto.randomUUID()
  const key = await derive(env, 'session')
  return cookie(id + '.' + toB64(await crypto.subtle.sign('HMAC', key, bytes(id + ':' + env.ACCESS_CODE))))
}

export async function signedIn(env, request) {
  const field = (request.headers.get('cookie') || '').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName + '='))
  if (!field || field.length > 150) return false
  const [expiry, nonce, signature] = field.slice(cookieName.length + 1).split('.')
  if (!(Number(expiry) > Date.now() / 1000) || !signature) return false
  try {
    const key = await derive(env, 'session')
    return await crypto.subtle.verify('HMAC', key, fromB64(signature), bytes(expiry + '.' + nonce + ':' + env.ACCESS_CODE))
  } catch {
    return false
  }
}
