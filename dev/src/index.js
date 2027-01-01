import {storage, system, wallet} from './lnbits-sdk.js'

// Nostr Join: a public join page for a Nostr community.
// The extension only manages membership (names, public keys, status, optional
// zap). It never sees a member's secret key (keys are created in the visitor's
// browser) and makes no outbound calls. A separate worker serves NIP-05 for the
// approved members and adds them to the community relay.

const EXTENSION_ID = 'nostrjoin'
const COMMUNITIES_TABLE = 'communities'
const MEMBERS_TABLE = 'members'

// NIP-05 local parts: lowercase a-z, 0-9, '-', '_' and '.', 2–30 characters.
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,29}$/
const HEX_PUBKEY_PATTERN = /^[0-9a-f]{64}$/
const PAYMENT_HASH_PATTERN = /^[0-9a-f]{64}$/
const DEFAULT_RESERVED = [
  'admin', 'administrator', 'root', 'bot', 'support', 'help', 'info', 'security',
  'abuse', 'postmaster', 'webmaster', 'hostmaster', 'mail', 'www', 'nostr', 'relay',
  'moderator', 'mod', 'official', 'team', 'staff', 'system', '_'
]
// An unpaid join keeps its name reserved only this long.
const UNPAID_HOLD_MS = 15 * 60 * 1000
const MAX_ZAP_SAT = 1_000_000
const STATUSES = ['pending_payment', 'pending_approval', 'approved', 'removed']

// system.now() is a Unix timestamp in seconds (datetime columns take it as is);
// paid_at/approved_at are text columns and get an ISO string.
function isoNow() {
  return new Date(system.now() * 1000).toISOString()
}

// ---------------------------------------------------------------------------
// Authenticated exports: the community owner manages communities and members.

export function createCommunity(requestJson) {
  return runJson(() => {
    const request = parseJsonObject(requestJson)
    const timestamp = system.now()
    const community = {
      id: system.id('nc'),
      ...communityFields(request),
      created_at: timestamp,
      updated_at: timestamp
    }
    storage.set(COMMUNITIES_TABLE, community)
    return {community: privateCommunity(community)}
  })
}

export function updateCommunity(requestJson) {
  return runJson(() => {
    const request = parseJsonObject(requestJson)
    const existing = getCommunity(requiredText(request.communityId, 'communityId', 128))
    const community = {
      ...existing,
      ...communityFields(request),
      id: existing.id,
      created_at: existing.created_at,
      updated_at: system.now()
    }
    storage.set(COMMUNITIES_TABLE, community)
    return {community: privateCommunity(community)}
  })
}

export function listCommunities(_requestJson) {
  return runJson(() => {
    const response = storage.getPaginated(COMMUNITIES_TABLE, {
      sortBy: 'created_at',
      descending: true,
      limit: 100
    })
    return {communities: response.data.map(privateCommunity), total: response.total}
  })
}

export function deleteCommunity(requestJson) {
  return runJson(() => {
    const request = parseJsonObject(requestJson)
    const community = getCommunity(requiredText(request.communityId, 'communityId', 128))
    const members = storage.getPaginated(MEMBERS_TABLE, {
      filters: {community_id: community.id},
      limit: 90
    })
    if (members.total > members.data.length) {
      throw new Error('Remove members first: this community has too many to delete in one go.')
    }
    for (const member of members.data) storage.delete(MEMBERS_TABLE, member.id)
    storage.delete(COMMUNITIES_TABLE, community.id)
    return {deleted: true, communityId: community.id}
  })
}

export function listMembers(requestJson) {
  return runJson(() => {
    const request = parseJsonObject(requestJson)
    const community = getCommunity(requiredText(request.communityId, 'communityId', 128))
    const filters = {community_id: community.id}
    const status = cleanText(request.status, 32)
    if (status) filters.status = normalizeStatus(status)
    const pageSize = Math.min(Math.max(Math.trunc(Number(request.limit) || 100), 1), 500)
    const page = Math.max(Math.trunc(Number(request.page) || 1), 1)
    const response = storage.getPaginated(MEMBERS_TABLE, {
      filters,
      sortBy: 'created_at',
      descending: true,
      limit: pageSize,
      offset: (page - 1) * pageSize
    })
    return {members: response.data.map(privateMember), total: response.total, page, limit: pageSize}
  })
}

// Approve, remove or restore a member. The worker picks up approved members
// for NIP-05 and the relay; removing one drops the NIP-05 name (relay access
// is removed in the relay's own admin, which also keeps its invite log).
export function setMemberStatus(requestJson) {
  return runJson(() => {
    const request = parseJsonObject(requestJson)
    const member = getMember(requiredText(request.memberId, 'memberId', 128))
    const status = normalizeStatus(request.status)
    if (status === 'pending_payment') throw new Error('A member cannot be set back to unpaid.')
    if (status === 'approved' && member.status === 'removed') {
      assertNameFree(getCommunity(member.community_id), member.name, member.id)
    }
    const updated = {...member, status, updated_at: system.now()}
    if (status === 'approved' && !member.approved_at) updated.approved_at = isoNow()
    storage.set(MEMBERS_TABLE, updated)
    return {member: privateMember(updated)}
  })
}

export function listWallets(_requestJson) {
  return runJson(() => ({wallets: wallet.listUserWallets()}))
}

// ---------------------------------------------------------------------------
// Public exports.

export function getPublicCommunity(requestJson) {
  return runJson(() => {
    const request = parseJsonObject(requestJson)
    const communityId = requiredText(request.communityId, 'communityId', 128)
    const community = storage.getPublic(COMMUNITIES_TABLE, communityId)
    if (!community) throw new Error('Community not found.')
    return {community: publicCommunity(community)}
  })
}

// ownerContext route (owner of the community row), "sync" so that name checks
// and the write happen under one lock. The caller is an anonymous visitor.
export function joinCommunity(requestJson) {
  return runJson(() => {
    const request = parseJsonObject(requestJson)
    const community = getCommunity(requiredText(request.communityId, 'communityId', 128))
    const pubkey = normalizePubkey(request.pubkey)
    const name = normalizeName(request.name)

    const existing = findMemberByPubkey(community.id, pubkey)
    if (existing && existing.status === 'removed') {
      throw new Error('This key was removed from the community. Please contact the community admin.')
    }
    if (existing && existing.status !== 'pending_payment') {
      // Already joined (approved or waiting for approval): nothing to pay again.
      return {member: publicMember(existing, community), alreadyJoined: true}
    }
    // An unpaid earlier attempt by the same key is replaced (new name/invoice).
    assertNameAllowed(community, name)
    assertNameFree(community, name, existing ? existing.id : null)

    const minSat = Number(community.min_sats || 0)
    const amountSat = normalizeZap(request.amountSat, minSat)
    const timestamp = system.now()
    const member = {
      id: existing ? existing.id : system.id('nm'),
      community_id: community.id,
      name,
      pubkey,
      status: 'pending_payment',
      amount_sat: amountSat,
      payment_hash: '',
      paid_at: '',
      approved_at: '',
      created_at: existing ? existing.created_at : timestamp,
      updated_at: timestamp
    }

    if (amountSat > 0) {
      const invoice = wallet.createInvoicePublic({
        sourceId: community.id,
        amount: amountSat,
        currency: 'sat',
        memo: `${community.name}: ${name}`,
        extra: {memberId: member.id, amountSat}
      })
      member.payment_hash = invoice.paymentHash
      storage.set(MEMBERS_TABLE, member)
      return {
        member: publicMember(member, community),
        invoice: {paymentHash: invoice.paymentHash, paymentRequest: invoice.paymentRequest, amountSat}
      }
    }

    member.status = community.manual_approval === true ? 'pending_approval' : 'approved'
    if (member.status === 'approved') member.approved_at = isoNow()
    storage.set(MEMBERS_TABLE, member)
    return {member: publicMember(member, community)}
  })
}

// ownerContext route: the visitor checks their own join by member id.
export function checkJoin(requestJson) {
  return runJson(() => {
    const request = parseJsonObject(requestJson)
    const community = getCommunity(requiredText(request.communityId, 'communityId', 128))
    const member = storage.get(MEMBERS_TABLE, requiredText(request.memberId, 'memberId', 128))
    if (!member || member.community_id !== community.id) throw new Error('Join request not found.')
    return {member: publicMember(member, community)}
  })
}

// ownerContext route used by the NIP-05 worker: approved names and keys only.
export function listActiveMembers(requestJson) {
  return runJson(() => {
    const request = parseJsonObject(requestJson)
    const community = getCommunity(requiredText(request.communityId, 'communityId', 128))
    const filters = {community_id: community.id, status: 'approved'}
    const only = cleanText(request.name, 64).toLowerCase()
    if (only) filters.name = only
    const names = {}
    let offset = 0
    for (let page = 0; page < 10; page += 1) {
      const response = storage.getPaginated(MEMBERS_TABLE, {filters, sortBy: 'created_at', limit: 1000, offset})
      for (const member of response.data) names[member.name] = member.pubkey
      offset += response.data.length
      if (offset >= response.total || response.data.length === 0) break
    }
    return {
      communityId: community.id,
      nip05Domain: community.nip05_domain || '',
      relayUrl: community.relay_url || '',
      names
    }
  })
}

// ---------------------------------------------------------------------------
// Event export: invoices created by joinCommunity for a community row.

export function recordPayment(eventJson) {
  return runJson(() => {
    const event = parseJsonObject(eventJson)
    if (event.extension !== EXTENSION_ID) return {recorded: false, reason: 'not a join invoice'}
    if (event.pending === true || (event.status && event.status !== 'success')) {
      return {recorded: false, reason: 'payment not settled'}
    }
    const paymentHash = cleanText(event.paymentHash, 64).toLowerCase()
    if (!PAYMENT_HASH_PATTERN.test(paymentHash)) return {recorded: false, reason: 'bad payment hash'}

    const extra = objectValue(event.extra) || {}
    const communityId = requiredText(extra.source_id, 'source_id', 128)
    const invoiceExtra = objectValue(extra[`extra_${EXTENSION_ID}`]) || {}
    const memberId = cleanText(invoiceExtra.memberId, 128)
    if (!memberId) return {recorded: false, reason: 'no member on invoice'}

    const community = storage.get(COMMUNITIES_TABLE, communityId)
    if (!community) return {recorded: false, reason: 'community not found'}
    if (event.walletId && event.walletId !== community.wallet_id) {
      return {recorded: false, reason: 'wallet mismatch'}
    }
    const member = storage.get(MEMBERS_TABLE, memberId)
    if (!member || member.community_id !== community.id) return {recorded: false, reason: 'member not found'}
    if (member.payment_hash !== paymentHash) return {recorded: false, reason: 'payment hash mismatch'}
    if (member.status !== 'pending_payment') return {recorded: true, alreadyRecorded: true}

    const paidMsat = Math.abs(Math.trunc(Number(event.amount || 0)))
    const issuedSat = Number(invoiceExtra.amountSat || member.amount_sat || 0)
    if (paidMsat < issuedSat * 1000) {
      system.log(`${EXTENSION_ID}: join ${member.id} underpaid`, 'warning')
      return {recorded: false, reason: 'amount below invoice'}
    }

    const timestamp = system.now()
    const status = community.manual_approval === true ? 'pending_approval' : 'approved'
    storage.set(MEMBERS_TABLE, {
      ...member,
      status,
      paid_at: isoNow(),
      approved_at: status === 'approved' ? isoNow() : '',
      updated_at: timestamp
    })
    system.log(`${EXTENSION_ID}: join ${member.id} paid, ${status}`)
    return {recorded: true, status}
  })
}

// ---------------------------------------------------------------------------
// Helpers.

function communityFields(request) {
  const walletId = requiredText(request.walletId, 'walletId', 128)
  const userWallet = wallet.listUserWallets().find(item => item.id === walletId)
  if (!userWallet) throw new Error('Wallet not found.')
  const minSats = Math.trunc(Number(request.minSats || 0))
  if (!Number.isFinite(minSats) || minSats < 0 || minSats > MAX_ZAP_SAT) {
    throw new Error(`minSats must be between 0 and ${MAX_ZAP_SAT}.`)
  }
  return {
    wallet_id: userWallet.id,
    wallet_name: cleanText(userWallet.name, 120),
    name: requiredText(request.name, 'name', 120),
    description: cleanText(request.description, 2000),
    nip05_domain: normalizeDomain(request.nip05Domain),
    relay_url: normalizeRelayUrl(request.relayUrl),
    min_sats: minSats,
    manual_approval: request.manualApproval === true,
    reserved_names: normalizeReservedList(request.reservedNames),
    room_link: normalizeRoomLink(request.roomLink)
  }
}

function getCommunity(communityId) {
  const community = storage.get(COMMUNITIES_TABLE, communityId)
  if (!community) throw new Error('Community not found.')
  return community
}

function getMember(memberId) {
  const member = storage.get(MEMBERS_TABLE, memberId)
  if (!member) throw new Error('Member not found.')
  return member
}

function findMemberByPubkey(communityId, pubkey) {
  const response = storage.getPaginated(MEMBERS_TABLE, {
    filters: {community_id: communityId, pubkey},
    limit: 5
  })
  return response.data[0] || null
}

function isStaleUnpaid(member) {
  if (member.status !== 'pending_payment') return false
  const updated = Number(member.updated_at || member.created_at || 0)
  return Number.isFinite(updated) && updated > 0 && system.now() - updated > UNPAID_HOLD_MS / 1000
}

function assertNameAllowed(community, name) {
  const reserved = new Set([...DEFAULT_RESERVED, ...String(community.reserved_names || '').split(',')].map(item => item.trim()).filter(Boolean))
  if (reserved.has(name)) throw new Error(`The name "${name}" is reserved.`)
}

function assertNameFree(community, name, ownId) {
  const response = storage.getPaginated(MEMBERS_TABLE, {
    filters: {community_id: community.id, name},
    limit: 20
  })
  const taken = response.data.some(
    member => member.id !== ownId && member.status !== 'removed' && !isStaleUnpaid(member)
  )
  if (taken) throw new Error(`The name "${name}" is already taken.`)
}

function privateCommunity(community) {
  return {
    ...publicCommunity(community),
    walletId: community.wallet_id,
    walletName: community.wallet_name,
    reservedNames: community.reserved_names || '',
    roomLink: community.room_link || '',
    createdAt: community.created_at,
    updatedAt: community.updated_at
  }
}

function publicCommunity(community) {
  return {
    id: community.id,
    name: community.name,
    description: community.description || '',
    nip05Domain: community.nip05_domain || '',
    relayUrl: community.relay_url || '',
    minSats: Number(community.min_sats || 0),
    manualApproval: community.manual_approval === true
  }
}

function privateMember(member) {
  return {
    id: member.id,
    name: member.name,
    pubkey: member.pubkey,
    status: member.status,
    amountSat: Number(member.amount_sat || 0),
    paidAt: member.paid_at || '',
    approvedAt: member.approved_at || '',
    createdAt: member.created_at,
    updatedAt: member.updated_at
  }
}

function publicMember(member, community) {
  return {
    id: member.id,
    name: member.name,
    pubkey: member.pubkey,
    status: member.status,
    amountSat: Number(member.amount_sat || 0),
    paymentHash: member.status === 'pending_payment' ? member.payment_hash || '' : '',
    nip05: community.nip05_domain ? `${member.name}@${community.nip05_domain}` : '',
    relayUrl: community.relay_url || '',
    // The chat room link is for approved members only: never in the public
    // community view, never before approval.
    roomLink: member.status === 'approved' ? community.room_link || '' : ''
  }
}

function normalizeStatus(value) {
  const status = cleanText(value, 32)
  if (!STATUSES.includes(status)) throw new Error(`status must be one of ${STATUSES.join(', ')}.`)
  return status
}

function normalizeName(value) {
  const name = cleanText(value, 64).toLowerCase()
  if (!NAME_PATTERN.test(name)) {
    throw new Error('Name: 2–30 characters, lowercase letters, digits, "-", "_" or ".", starting with a letter or digit.')
  }
  return name
}

function normalizeZap(value, minSat) {
  const raw = value === undefined || value === null || value === '' ? minSat : Number(value)
  if (!Number.isFinite(raw) || raw < 0) throw new Error('Amount must be zero or more sats.')
  const amount = Math.trunc(raw)
  if (amount < minSat) throw new Error(`Minimum amount is ${minSat} sats.`)
  if (amount > MAX_ZAP_SAT) throw new Error(`Maximum amount is ${MAX_ZAP_SAT} sats.`)
  return amount
}

function normalizeDomain(value) {
  const domain = cleanText(value, 253).toLowerCase()
  if (!domain) return ''
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new Error('NIP-05 domain must be a plain domain such as nostr.example.com.')
  }
  return domain
}

function normalizeRelayUrl(value) {
  const url = cleanText(value, 2048)
  if (!url) return ''
  if (!/^wss:\/\/[^\s/?#]+[^\s]*$/i.test(url)) throw new Error('Relay URL must start with wss://.')
  return url
}

// A Cordn room link as Staircase or cordn.net share it, e.g.
// https://staircase.chat/app/#cordn1…?m=… or https://cordn.net/chat/cordn1…
function normalizeRoomLink(value) {
  const url = cleanText(value, 2048)
  if (!url) return ''
  if (!/^https:\/\/[a-z0-9.-]+\/[^\s<>"']*cordn1[02-9ac-hj-np-z]{20,}[^\s<>"']*$/i.test(url)) {
    throw new Error('Room link must be an https:// link that contains a cordn1… room address.')
  }
  return url
}

function normalizeReservedList(value) {
  return cleanText(value, 2000)
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(item => NAME_PATTERN.test(item))
    .join(',')
}

function normalizePubkey(value) {
  const text = cleanText(value, 128).toLowerCase()
  if (HEX_PUBKEY_PATTERN.test(text)) return text
  if (text.startsWith('npub1')) return npubToHex(text)
  throw new Error('Public key must be an npub or 64 hex characters.')
}

// NIP-19 npub → hex (bech32, BIP-173 checksum).
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'

function bech32Polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
  let chk = 1
  for (const v of values) {
    const top = chk >>> 25
    chk = ((chk & 0x1ffffff) << 5) ^ v
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]
  }
  return chk >>> 0
}

function npubToHex(npub) {
  const sep = npub.lastIndexOf('1')
  const hrp = npub.slice(0, sep)
  const data = []
  for (const char of npub.slice(sep + 1)) {
    const index = BECH32_CHARSET.indexOf(char)
    if (index < 0) throw new Error('Invalid npub.')
    data.push(index)
  }
  const expanded = [...hrp].map(c => c.charCodeAt(0) >> 5).concat([0], [...hrp].map(c => c.charCodeAt(0) & 31))
  if (hrp !== 'npub' || data.length < 7 || bech32Polymod(expanded.concat(data)) !== 1) {
    throw new Error('Invalid npub.')
  }
  let acc = 0
  let bits = 0
  const bytes = []
  for (const value of data.slice(0, -6)) {
    acc = (acc << 5) | value
    bits += 5
    while (bits >= 8) {
      bits -= 8
      bytes.push((acc >> bits) & 255)
    }
  }
  if (bytes.length !== 32) throw new Error('Invalid npub.')
  return bytes.map(b => b.toString(16).padStart(2, '0')).join('')
}

function runJson(fn) {
  try {
    return JSON.stringify({ok: true, data: fn()})
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    system.log(`${EXTENSION_ID}: ${message}`, 'warning')
    return JSON.stringify({ok: false, error: message})
  }
}

function parseJsonObject(value) {
  if (!value) return {}
  const parsed = JSON.parse(value)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected a JSON object.')
  }
  return parsed
}

function objectValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function cleanText(value, maxLength) {
  if (value === undefined || value === null) return ''
  return String(value).trim().slice(0, maxLength)
}

function requiredText(value, field, maxLength) {
  const text = cleanText(value, maxLength)
  if (!text) throw new Error(`${field} is required.`)
  return text
}
