const client = window.createLNbitsExtensionClient({extensionId: 'nostrjoin'})

const state = {community: null, communityId: null, keys: null, mode: '', member: null, invoice: null, qrApps: {}, unsubscribe: null}
const $ = selector => document.querySelector(selector)
const statusText = $('#status')

$('#new-key-button').addEventListener('click', () => chooseNewKey())
$('#own-key-button').addEventListener('click', () => chooseOwnKey())
$('#copy-nsec-button').addEventListener('click', () => copy(state.keys?.nsec, 'Secret key copied'))
$('#show-qr-button').addEventListener('click', () => {
  const box = $('#nsec-qr')
  box.hidden = !box.hidden
  if (!box.hidden) renderQr('nsec-qr', state.keys.nsec)
})
$('#saved-check').addEventListener('change', updateJoinButton)
$('#npub-input').addEventListener('input', updateJoinButton)
$('#name-input').addEventListener('input', updateJoinButton)
$('#join-button').addEventListener('click', () => join().catch(showError))
$('#copy-invoice-button').addEventListener('click', () => copy(state.invoice?.paymentRequest, 'Invoice copied'))

init().catch(showError)

async function init() {
  const context = await client.context()
  state.communityId = context.routeParams?.communityId || null
  if (!state.communityId) throw new Error('Community not found.')
  const {community} = await client.getPublicCommunity(state.communityId)
  state.community = community
  $('#community-name').textContent = `Join ${community.name}`
  $('#community-description').textContent = community.description
  const facts = []
  if (community.nip05Domain) facts.push(`You get a name like you@${community.nip05Domain}.`)
  if (community.relayUrl) facts.push(`Access to the community relay ${community.relayUrl}.`)
  facts.push(community.minSats > 0 ? `Joining costs at least ${community.minSats} sats.` : 'Joining is free.')
  if (community.manualApproval) facts.push('An admin approves new members.')
  $('#community-facts').textContent = facts.join(' ')
  $('#domain-suffix').textContent = community.nip05Domain ? `@${community.nip05Domain}` : ''
  if (community.minSats > 0) {
    $('#zap-label').textContent = `Amount (at least ${community.minSats} sats)`
    $('#zap-input').value = String(community.minSats)
  }
  statusText.hidden = true
  $('#intro').hidden = false
  $('#step-key').hidden = false
}

function chooseNewKey() {
  if (!state.keys) state.keys = window.NostrJoinKeys.generate()
  state.mode = 'new'
  $('#nsec').textContent = state.keys.nsec
  $('#npub').textContent = state.keys.npub
  $('#new-key').hidden = false
  $('#own-key').hidden = true
  $('#step-name').hidden = false
  updateJoinButton()
}

function chooseOwnKey() {
  state.mode = 'own'
  $('#own-key').hidden = false
  $('#new-key').hidden = true
  $('#step-name').hidden = false
  updateJoinButton()
}

function pubkey() {
  if (state.mode === 'new') return state.keys?.pubkeyHex || ''
  return $('#npub-input').value.trim()
}

function updateJoinButton() {
  const keyReady = state.mode === 'new' ? $('#saved-check').checked : /^npub1[0-9a-z]{58}$/.test(pubkey())
  $('#join-button').disabled = !(keyReady && $('#name-input').value.trim().length >= 2)
}

async function join() {
  const button = $('#join-button')
  button.disabled = true
  try {
    const result = await client.join(state.communityId, {
      pubkey: pubkey(),
      name: $('#name-input').value.trim().toLowerCase(),
      amountSat: Math.trunc(Number($('#zap-input').value || 0))
    })
    state.member = result.member
    if (result.invoice) {
      state.invoice = result.invoice
      renderQr('qrcode', `lightning:${result.invoice.paymentRequest}`.toUpperCase())
      $('#invoice').hidden = false
      $('#step-name').hidden = true
      await watchPayment(result.invoice.paymentHash)
      return
    }
    showDone(result.alreadyJoined)
  } finally {
    updateJoinButton()
  }
}

async function watchPayment(paymentHash) {
  stopWatching()
  state.unsubscribe = await client.subscribePayment(paymentHash, event => {
    if (event.event === 'payment.error') {
      $('#invoice-status').textContent = 'Lost the payment listener. Reload the page after paying.'
      return
    }
    const payment = event.data || {}
    if (event.event === 'payment.settled' || payment.pending === false) waitForMembership().catch(showError)
  })
}

async function waitForMembership() {
  $('#invoice-status').textContent = 'Payment received, confirming…'
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const {member} = await client.checkJoin(state.communityId, state.member.id)
    if (member.status !== 'pending_payment') {
      state.member = member
      stopWatching()
      $('#invoice').hidden = true
      showDone(false)
      return
    }
    await sleep(1000)
  }
  $('#invoice-status').textContent = 'Payment received but not confirmed yet. Reload the page in a moment.'
}

function showDone(alreadyJoined) {
  const m = state.member
  $('#step-key').hidden = true
  $('#step-name').hidden = true
  $('#done').hidden = false
  $('#done-title').textContent = alreadyJoined
    ? 'This key is already a member.'
    : m.status === 'pending_approval'
      ? 'Thanks! An admin will approve your membership soon.'
      : 'Welcome to the community!'
  $('#done-text').textContent = m.nip05 ? `Your name: ${m.nip05}` : ''
  $('#done-nip05').textContent = m.nip05 || '—'
  $('#done-relay').textContent = m.relayUrl || '—'
  const roomLink = safeRoomLink(m.roomLink)
  $('#done-chat').hidden = !roomLink
  $('#done-chat-later').hidden = Boolean(roomLink) || m.status !== 'pending_approval'
  if (roomLink) $('#done-room-link').href = roomLink
}

// Only https links reach the page; the server checks the same when the admin saves.
function safeRoomLink(value) {
  try {
    const url = new URL(String(value || ''))
    return url.protocol === 'https:' && /cordn1/i.test(url.href) ? url.href : ''
  } catch {
    return ''
  }
}

function renderQr(containerId, value) {
  if (state.qrApps[containerId]) state.qrApps[containerId].unmount()
  const container = document.getElementById(containerId)
  container.textContent = ''
  if (!window.Vue || !window.QrcodeVue?.default) {
    container.textContent = value
    return
  }
  state.qrApps[containerId] = window.Vue.createApp({
    render() {
      return window.Vue.h(window.QrcodeVue.default, {value, size: 260, margin: 3, level: 'Q', renderAs: 'svg', class: 'qrcode-svg'})
    }
  })
  state.qrApps[containerId].mount(container)
}

function stopWatching() {
  if (!state.unsubscribe) return
  state.unsubscribe()
  state.unsubscribe = null
}

function copy(text, message) {
  if (!text) return
  navigator.clipboard
    ?.writeText(text)
    .then(() => client.notify(message))
    .catch(() => client.notifyError('Copying is not available here. Select the text and copy it by hand.'))
}

function sleep(ms) {
  return new Promise(resolve => window.setTimeout(resolve, ms))
}

function showError(error) {
  const message = error instanceof Error ? error.message : String(error)
  statusText.textContent = message
  statusText.hidden = false
  client.notifyError(message).catch(() => {})
}
