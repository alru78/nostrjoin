const client = window.createLNbitsExtensionClient({extensionId: 'nostrjoin'})

const state = {editingId: null, communities: [], wallets: [], selectedId: null}
const $ = selector => document.querySelector(selector)
const form = $('#community-form')
const field = name => form.querySelector(`[name="${name}"]`)

$('#save-button').addEventListener('click', () => save().catch(showError))
$('#cancel-button').addEventListener('click', resetForm)

init().catch(showError)

async function init() {
  const {wallets} = await client.listWallets()
  state.wallets = wallets || []
  const select = field('walletId')
  select.textContent = ''
  for (const w of state.wallets) {
    const option = document.createElement('option')
    option.value = w.id
    option.textContent = w.name || w.id
    select.appendChild(option)
  }
  await refresh()
}

async function refresh() {
  const {communities} = await client.listCommunities()
  state.communities = communities || []
  renderCommunities()
  if (state.selectedId) await showMembers(state.selectedId)
}

function payload() {
  return {
    name: field('name').value,
    description: field('description').value,
    nip05Domain: field('nip05Domain').value,
    relayUrl: field('relayUrl').value,
    minSats: Math.trunc(Number(field('minSats').value || 0)),
    walletId: field('walletId').value,
    reservedNames: field('reservedNames').value,
    roomLink: field('roomLink').value,
    manualApproval: field('manualApproval').checked
  }
}

async function save() {
  $('#save-button').disabled = true
  try {
    if (state.editingId) await client.updateCommunity(state.editingId, payload())
    else await client.createCommunity(payload())
    await client.notify('Saved')
    resetForm()
    await refresh()
  } finally {
    $('#save-button').disabled = false
  }
}

function edit(community) {
  state.editingId = community.id
  field('name').value = community.name
  field('description').value = community.description
  field('nip05Domain').value = community.nip05Domain
  field('relayUrl').value = community.relayUrl
  field('minSats').value = String(community.minSats)
  field('walletId').value = community.walletId
  field('reservedNames').value = community.reservedNames
  field('roomLink').value = community.roomLink || ''
  field('manualApproval').checked = community.manualApproval
  $('#form-title').textContent = `Edit ${community.name}`
  $('#cancel-button').hidden = false
}

function resetForm() {
  state.editingId = null
  for (const input of form.querySelectorAll('input, textarea')) {
    if (input.type === 'checkbox') input.checked = false
    else input.value = input.name === 'minSats' ? '0' : ''
  }
  $('#form-title').textContent = 'New community'
  $('#cancel-button').hidden = true
}

function renderCommunities() {
  const list = $('#community-list')
  list.textContent = ''
  if (!state.communities.length) {
    list.innerHTML = '<p class="muted">No communities yet.</p>'
    return
  }
  for (const c of state.communities) {
    const row = document.createElement('div')
    row.className = 'member-row'
    const info = document.createElement('div')
    const title = document.createElement('div')
    title.className = 'text-weight-bold'
    title.textContent = c.name
    const meta = document.createElement('div')
    meta.className = 'muted small mono'
    meta.textContent = `id ${c.id} · ${c.nip05Domain || 'no NIP-05 domain'} · ${c.minSats > 0 ? `min ${c.minSats} sats` : 'free'}${c.manualApproval ? ' · manual approval' : ''}`
    info.append(title, meta)
    const actions = document.createElement('div')
    actions.className = 'choice'
    actions.append(
      button('Open join page', () => client.openNewTab(`${window.location.origin}/ext/nostrjoin/${encodeURIComponent(c.id)}`).catch(showError)),
      button('Members', () => showMembers(c.id).catch(showError)),
      button('Edit', () => edit(c)),
      button('Delete', () => removeCommunity(c).catch(showError))
    )
    row.append(info, actions)
    list.appendChild(row)
  }
}

async function removeCommunity(community) {
  if (!window.confirm(`Delete ${community.name} and its member list?`)) return
  await client.deleteCommunity(community.id)
  if (state.selectedId === community.id) {
    state.selectedId = null
    $('#members-panel').hidden = true
  }
  await refresh()
}

async function showMembers(communityId) {
  state.selectedId = communityId
  const community = state.communities.find(c => c.id === communityId)
  const {members, total} = await client.listMembers(communityId, {limit: 500})
  $('#members-panel').hidden = false
  $('#members-title').textContent = `Members of ${community?.name || ''} (${total})`
  $('#worker-hint').textContent =
    `The NIP-05 worker reads approved members from POST /api/v1/ext/nostrjoin/public/${communityId}/members ` +
    'and adds them to the relay. Removing a member drops the NIP-05 name; remove relay access in the relay admin.'
  const list = $('#member-list')
  list.textContent = ''
  if (!members.length) {
    list.innerHTML = '<p class="muted">No members yet.</p>'
    return
  }
  for (const m of members) {
    const row = document.createElement('div')
    row.className = 'member-row'
    const info = document.createElement('div')
    const name = document.createElement('div')
    name.className = 'text-weight-bold'
    name.textContent = m.name
    const status = document.createElement('span')
    status.className = `small status-${m.status}`
    status.textContent = ` ${m.status.replace('_', ' ')}`
    name.appendChild(status)
    const meta = document.createElement('div')
    meta.className = 'muted small mono'
    meta.textContent = `${m.pubkey.slice(0, 16)}… · ${m.amountSat} sats · ${new Date(Number(m.createdAt) * 1000).toLocaleString()}`
    info.append(name, meta)
    const actions = document.createElement('div')
    actions.className = 'choice'
    if (m.status === 'pending_approval' || m.status === 'removed') {
      actions.appendChild(button('Approve', () => setStatus(m, 'approved')))
    }
    if (m.status !== 'removed' && m.status !== 'pending_payment') {
      actions.appendChild(button('Remove', () => setStatus(m, 'removed')))
    }
    row.append(info, actions)
    list.appendChild(row)
  }
}

async function setStatus(member, status) {
  try {
    await client.setMemberStatus(member.id, status)
    await showMembers(state.selectedId)
  } catch (error) {
    showError(error)
  }
}

function button(label, onClick) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'q-btn text-grey-2'
  b.textContent = label
  b.addEventListener('click', onClick)
  return b
}

function showError(error) {
  const message = error instanceof Error ? error.message : String(error)
  client.notifyError(message).catch(() => {})
}
