import assert from 'node:assert/strict'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {dirname, resolve} from 'node:path'
import {beforeEach, test} from 'node:test'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {schnorr} from '@noble/curves/secp256k1'
import {bytesToHex} from '@noble/hashes/utils'

const devDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = await readFile(resolve(devDir, 'src/index.js'), 'utf8')
const modulePath = resolve(devDir, 'dist/index.test.mjs')
await mkdir(dirname(modulePath), {recursive: true})
await writeFile(modulePath, source.replace(/^import \{[^}]+\} from '\.\/lnbits-sdk\.js'\n/, 'const {storage, system, wallet} = globalThis.__host\n'), 'utf8')

// Browser key bundle, to check that its npub decodes to the same hex.
globalThis.window = {}
eval(await readFile(resolve(devDir, '../static/keys.js'), 'utf8'))

const PUBLIC_FIELDS = ['id', 'name', 'description', 'nip05_domain', 'relay_url', 'min_sats', 'manual_approval']
let rows, invoices, owner, counter, hashN
const key = (t, id) => `${t}/${id}`
globalThis.__host = {
  storage: {
    get: (t, id) => { const r = rows.get(key(t, id)); return r && r.owner === owner ? structuredClone(r.data) : null },
    getPublic: (t, id) => { const r = rows.get(key(t, id)); return r && t === 'communities' ? Object.fromEntries(PUBLIC_FIELDS.map(f => [f, r.data[f]])) : null },
    set: (t, d) => { for (const f of ['paid_at', 'approved_at', 'payment_hash']) if (f in d && typeof d[f] !== 'string') throw new Error(`WASM storage field '${f}' must be a string.`); const e = rows.get(key(t, d.id)); if (e && e.owner !== owner) return; rows.set(key(t, d.id), {owner, data: structuredClone(d)}); return d },
    delete: (t, id) => { const r = rows.get(key(t, id)); if (r && r.owner === owner) rows.delete(key(t, id)) },
    getPaginated: (t, o = {}) => {
      const data = [...rows.entries()].filter(([k, r]) => k.startsWith(`${t}/`) && r.owner === owner).map(([, r]) => r.data)
        .filter(i => Object.entries(o.filters || {}).every(([f, v]) => i[f] === v))
      return {data: data.slice(o.offset || 0, (o.offset || 0) + (o.limit || 25)), total: data.length}
    }
  },
  wallet: {
    listUserWallets: () => (owner === 'alice' ? [{id: 'w1', name: 'Community'}] : []),
    createInvoicePublic: r => { invoices.push(r); const h = String(++hashN).padStart(64, '0'); return {paymentHash: h, paymentRequest: 'lnbc1fake'} }
  },
  system: {now: () => Math.floor(Date.now() / 1000), id: p => `${p}_${++counter}`, log: () => {}}
}
const ext = await import(pathToFileURL(modulePath).href)
const call = (fn, req) => JSON.parse(ext[fn](JSON.stringify(req)))
const ok = (fn, req) => { const r = call(fn, req); assert.equal(r.ok, true, r.error); return r.data }
const err = (fn, req) => { const r = call(fn, req); assert.equal(r.ok, false); return r.error }
const pk = () => bytesToHex(schnorr.getPublicKey(schnorr.utils.randomPrivateKey()))

let community
beforeEach(() => {
  rows = new Map(); invoices = []; owner = 'alice'; counter = 0; hashN = 0
  community = ok('createCommunity', {walletId: 'w1', name: 'Rostock', nip05Domain: 'nostr.ruxit.tech', relayUrl: 'wss://community.ruxit.tech', minSats: 0, reservedNames: 'alru, Security'}).community
})

test('browser npub decodes to the same hex', () => {
  const k = window.NostrJoinKeys.generate()
  const m = ok('joinCommunity', {communityId: community.id, pubkey: k.npub, name: 'anna'}).member
  assert.equal(m.pubkey, k.pubkeyHex)
  assert.ok(k.nsec.startsWith('nsec1'))
})

test('free join is approved and listed for NIP-05', () => {
  const p = pk()
  const m = ok('joinCommunity', {communityId: community.id, pubkey: p, name: 'Anna'}).member
  assert.equal(m.status, 'approved'); assert.equal(m.nip05, 'anna@nostr.ruxit.tech')
  assert.deepEqual(ok('listActiveMembers', {communityId: community.id}).names, {anna: p})
  assert.equal(invoices.length, 0)
})

test('names: taken, reserved (default and custom), invalid', () => {
  ok('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'anna'})
  assert.match(err('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'anna'}), /taken/)
  assert.match(err('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'admin'}), /reserved/)
  assert.match(err('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'security'}), /reserved/)
  assert.match(err('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'alru'}), /reserved/)
  assert.match(err('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'a b'}), /Name/)
  assert.match(err('joinCommunity', {communityId: community.id, pubkey: 'npub1bad', name: 'bob'}), /npub/)
})

test('same key twice returns the existing membership', () => {
  const p = pk()
  ok('joinCommunity', {communityId: community.id, pubkey: p, name: 'anna'})
  const again = ok('joinCommunity', {communityId: community.id, pubkey: p, name: 'other'})
  assert.equal(again.alreadyJoined, true); assert.equal(again.member.name, 'anna')
})

test('minimum amount: invoice, then approved only after a full payment event', () => {
  ok('updateCommunity', {communityId: community.id, walletId: 'w1', name: 'Rostock', nip05Domain: 'nostr.ruxit.tech', minSats: 21})
  assert.match(err('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'bob', amountSat: 5}), /Minimum/)
  const r = ok('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'bob'})
  assert.equal(r.member.status, 'pending_payment'); assert.equal(invoices[0].amount, 21)
  assert.deepEqual(ok('listActiveMembers', {communityId: community.id}).names, {})
  const event = paid => JSON.stringify({extension: 'nostrjoin', paymentHash: r.invoice.paymentHash, amount: paid, walletId: 'w1',
    extra: {source_id: community.id, extra_nostrjoin: {memberId: r.member.id, amountSat: 21}}})
  assert.equal(JSON.parse(ext.recordPayment(event(20000))).data.recorded, false)
  assert.equal(JSON.parse(ext.recordPayment(event(21000))).data.status, 'approved')
  assert.ok(ok('listActiveMembers', {communityId: community.id}).names.bob)
})

test('manual approval and removal', () => {
  ok('updateCommunity', {communityId: community.id, walletId: 'w1', name: 'Rostock', nip05Domain: 'nostr.ruxit.tech', manualApproval: true})
  const m = ok('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'carl'}).member
  assert.equal(m.status, 'pending_approval')
  assert.deepEqual(ok('listActiveMembers', {communityId: community.id}).names, {})
  ok('setMemberStatus', {memberId: m.id, status: 'approved'})
  assert.ok(ok('listActiveMembers', {communityId: community.id}).names.carl)
  ok('setMemberStatus', {memberId: m.id, status: 'removed'})
  assert.deepEqual(ok('listActiveMembers', {communityId: community.id}).names, {})
  assert.match(err('joinCommunity', {communityId: community.id, pubkey: m.pubkey, name: 'carl2'}), /removed/)
})

test('public projection hides wallet; other owners cannot manage', () => {
  const pub = ok('getPublicCommunity', {communityId: community.id}).community
  assert.equal(pub.walletId, undefined); assert.equal(pub.minSats, 0)
  owner = 'mallory'
  assert.match(err('listMembers', {communityId: community.id}), /not found/)
})

const ROOM = 'https://staircase.chat/app/#cordn1qgwhwumn8ghj7cm0wfjxutnxv4jkguewwfjkccte9e6x7mmvwvqjqs8q8exe2f7vx7yu36czgajdktxveysseldw3xqhx4tp7y7wk9hpqqjxxwp3xejxxep394jnydnp956x2wfc94snsdnp94jk2dn9v3jnqcfkv5ukxfk37kj?m=eyJuYW1lIjoiTGlnaHRuaW5nIn0'

function withRoom(extra = {}) {
  return ok('updateCommunity', {communityId: community.id, walletId: 'w1', name: 'Rostock', nip05Domain: 'nostr.ruxit.tech', relayUrl: 'wss://community.ruxit.tech', minSats: 0, roomLink: ROOM, ...extra}).community
}

test('room link: admin sees it, public community view never does', () => {
  const c = withRoom()
  assert.equal(c.roomLink, ROOM)
  const pub = ok('getPublicCommunity', {communityId: community.id}).community
  assert.equal('roomLink' in pub, false)
})

test('room link: approved member gets it on join and on check', () => {
  withRoom()
  const m = ok('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'anna'}).member
  assert.equal(m.status, 'approved')
  assert.equal(m.roomLink, ROOM)
  assert.equal(ok('checkJoin', {communityId: community.id, memberId: m.id}).member.roomLink, ROOM)
})

test('room link: hidden while approval is pending, shown after approval', () => {
  withRoom({manualApproval: true})
  const p = pk()
  const m = ok('joinCommunity', {communityId: community.id, pubkey: p, name: 'bert'}).member
  assert.equal(m.status, 'pending_approval')
  assert.equal(m.roomLink, '')
  ok('setMemberStatus', {memberId: m.id, status: 'approved'})
  const again = ok('joinCommunity', {communityId: community.id, pubkey: p, name: 'bert'})
  assert.equal(again.alreadyJoined, true)
  assert.equal(again.member.roomLink, ROOM)
})

test('room link: hidden while a zap is unpaid', () => {
  withRoom({minSats: 21})
  const r = ok('joinCommunity', {communityId: community.id, pubkey: pk(), name: 'carl', amountSat: 21})
  assert.equal(r.member.status, 'pending_payment')
  assert.equal(r.member.roomLink, '')
})

test('room link: only https links with a cordn1 address are accepted', () => {
  for (const bad of ['http://staircase.chat/app/#cordn1qgwhwumn8ghj7cm0wfjxutnxv4jkguewwf', 'javascript:alert(1)//cordn1qgwhwumn8ghj7cm0wfjxutnxv4jkguewwf', 'https://example.com/no-room', 'https://x.y/#cordn1"><script>qgwhwumn8ghj7cm0wfjxutnxv4jkgue']) {
    const e = err('updateCommunity', {communityId: community.id, walletId: 'w1', name: 'Rostock', minSats: 0, roomLink: bad})
    assert.match(e, /Room link/)
  }
  assert.equal(withRoom({roomLink: ''}).roomLink, '')
})
