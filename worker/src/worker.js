// NIP-05 for a Nostr Join community's approved members + relay sync (deploy on the NIP-05 domain).
// Members and their status live in the LNbits "Nostr Join" extension; this
// worker only reads the approved list. Every minute it makes sure each approved
// member is on the community relay (pyramid): the bot member invites the
// missing ones via NIP-86 (allowpubkey, NIP-98 auth). Removing relay access is
// left to the relay admin (pyramid keeps the invite log).
import {schnorr} from '@noble/curves/secp256k1'
import {sha256} from '@noble/hashes/sha256'
import {bytesToHex} from '@noble/hashes/utils'

const NAME = /^[a-z0-9][a-z0-9._-]{1,29}$/
const MAX_INVITES_PER_RUN = 20
const SEC = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=31536000',
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url)
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() })
    if (url.pathname === '/.well-known/nostr.json' && req.method === 'GET') return nip05(url, env, ctx)
    if (url.pathname === '/' && req.method === 'GET') {
      const join = `${env.LNBITS_URL}/ext/nostrjoin/${encodeURIComponent(env.COMMUNITY_ID)}`
      return Response.redirect(join, 302)
    }
    return new Response('not found', { status: 404, headers: SEC })
  },

  async scheduled(_ev, env, ctx) {
    ctx.waitUntil(syncRelay(env).catch((e) => console.error('relay sync failed:', String(e))))
  },
}

function cors() {
  return { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': '*' }
}

// NIP-05: answer only the requested name (no full member dump).
async function nip05(url, env, ctx) {
  const name = (url.searchParams.get('name') || '').toLowerCase()
  const headers = { ...SEC, ...cors(), 'content-type': 'application/json', 'cache-control': 'public, max-age=300' }
  if (!NAME.test(name)) return new Response(JSON.stringify({ names: {} }), { headers })
  const cache = caches.default
  const key = new Request(`${url.origin}/.well-known/nostr.json?name=${name}`)
  const hit = await cache.match(key)
  if (hit) return hit
  let body = { names: {} }
  try {
    const data = await members(env, name)
    const pubkey = data.names[name]
    if (pubkey) body = { names: { [name]: pubkey }, relays: { [pubkey]: [env.RELAY_WSS] } }
  } catch (e) {
    console.error('member lookup failed:', String(e))
    return new Response(JSON.stringify({ names: {} }), { status: 503, headers: { ...headers, 'cache-control': 'no-store' } })
  }
  const res = new Response(JSON.stringify(body), { headers })
  ctx.waitUntil(cache.put(key, res.clone()))
  return res
}

async function members(env, name = '') {
  const r = await fetch(`${env.LNBITS_URL}/api/v1/ext/nostrjoin/public/${encodeURIComponent(env.COMMUNITY_ID)}/members`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(name ? { name } : {}),
  })
  if (!r.ok) throw new Error(`LNbits ${r.status}`)
  let v = await r.json()
  if (typeof v === 'string') v = JSON.parse(v)
  if (v && v.ok === false) throw new Error(v.error || 'extension error')
  const data = v && v.ok === true ? v.data : v
  if (!data || typeof data.names !== 'object') throw new Error('unexpected member list')
  return data
}

async function syncRelay(env) {
  if (!env.BOT_NSEC) throw new Error('BOT_NSEC secret missing')
  const secret = decodeNsec(env.BOT_NSEC)
  const { names, nip05Domain } = await members(env)
  const wanted = new Map(Object.entries(names).map(([n, pk]) => [pk, n]))
  if (!wanted.size) return
  const allowed = await nip86(env, secret, 'listallowedpubkeys', [])
  const onRelay = new Set((allowed || []).map((x) => x.pubkey))
  let invited = 0
  for (const [pubkey, name] of wanted) {
    if (onRelay.has(pubkey)) continue
    if (invited >= MAX_INVITES_PER_RUN) break
    try {
      await nip86(env, secret, 'allowpubkey', [pubkey, nip05Domain ? `joined as ${name}@${nip05Domain}` : `joined as ${name}`])
      invited += 1
      console.log(`invited ${name} (${pubkey.slice(0, 12)}…)`)
    } catch (e) {
      console.error(`invite ${name} failed:`, String(e))
    }
  }
}

async function nip86(env, secret, method, params) {
  const body = JSON.stringify({ method, params })
  const enc = new TextEncoder()
  const ev = {
    pubkey: bytesToHex(schnorr.getPublicKey(secret)),
    created_at: Math.floor(Date.now() / 1000),
    kind: 27235,
    tags: [['u', env.RELAY_HTTP], ['method', 'POST'], ['payload', bytesToHex(sha256(enc.encode(body)))]],
    content: '',
  }
  const id = sha256(enc.encode(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])))
  ev.id = bytesToHex(id)
  ev.sig = bytesToHex(schnorr.sign(id, secret))
  const r = await fetch(env.RELAY_HTTP, {
    method: 'POST',
    headers: { 'content-type': 'application/nostr+json+rpc', authorization: `Nostr ${btoa(JSON.stringify(ev))}` },
    body,
  })
  const out = await r.json().catch(() => ({}))
  if (!r.ok || out.error) throw new Error(`${method}: ${r.status} ${out.error || ''}`)
  return out.result
}

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
function decodeNsec(nsec) {
  const s = String(nsec).trim().toLowerCase()
  if (/^[0-9a-f]{64}$/.test(s)) return hexToBytes(s)
  if (!s.startsWith('nsec1')) throw new Error('BOT_NSEC must be an nsec or 64 hex characters')
  const words = [...s.slice(5)].map((c) => CHARSET.indexOf(c))
  if (words.some((w) => w < 0)) throw new Error('bad nsec')
  let acc = 0, bits = 0
  const out = []
  for (const w of words.slice(0, -6)) {
    acc = (acc << 5) | w
    bits += 5
    while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255) }
  }
  if (out.length !== 32) throw new Error('bad nsec length')
  return Uint8Array.from(out)
}

function hexToBytes(h) {
  return Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)))
}
