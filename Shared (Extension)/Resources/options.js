'use strict'

const api = globalThis.chrome ?? globalThis.browser
const $ = id => document.getElementById(id)
const t = (key, subs) => api?.i18n?.getMessage(key, subs) || key
const esc = v => String(v ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]))
const shortHost = url => String(url || '').replace(/^https?:\/\//, '').replace(/\/$/, '')
const nextPaint = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))

document.querySelectorAll('[data-i18n]').forEach(n => { n.textContent = t(n.dataset.i18n) })
document.querySelectorAll('[data-i18n-placeholder]').forEach(n => { n.placeholder = t(n.dataset.i18nPlaceholder) })
document.querySelectorAll('[data-i18n-aria-label]').forEach(n => { n.setAttribute('aria-label', t(n.dataset.i18nAriaLabel)) })

let current = null
let customServiceId = null
let serviceFilter = 'all'
const HEALTH_STALE_MS = 7 * 24 * 60 * 60 * 1000

function messageTimeout(type) {
  if (['selectBestInstance', 'updateService'].includes(type)) return 75000
  if (['refreshPublicInstances', 'setAllServices'].includes(type)) return 45000
  if (['checkInstanceHealth', 'rebuildRules', 'applyProfile', 'resetState', 'importState', 'syncSetEnabled', 'syncRefresh', 'syncResolve', 'syncRemoveCloud'].includes(type)) return 20000
  return 10000
}

function msg(type, body = {}) {
  const payload = { type, ...body }
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (value, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else if (value?.error) reject(new Error(value.error))
      else resolve(value)
    }
    const timer = setTimeout(() => finish(null, new Error('Extension background did not respond.')), messageTimeout(type))
    try {
      const result = api.runtime.sendMessage(payload, res => finish(res, api?.runtime?.lastError?.message ? new Error(api.runtime.lastError.message) : null))
      if (result?.then) result.then(v => finish(v), e => finish(null, e))
    } catch {
      try {
        const result = api.runtime.sendMessage(payload)
        if (result?.then) result.then(v => finish(v), e => finish(null, e))
        else finish(result)
      } catch (e) { finish(null, e) }
    }
  })
}

function setBusy(btn, busy, label) {
  if (!btn) return
  if (busy) {
    btn.dataset.originalText = btn.textContent
    btn.textContent = label || t('working')
    btn.disabled = true
  } else {
    btn.textContent = btn.dataset.originalText || btn.textContent
    btn.disabled = false
  }
}

async function runButtonAction(btn, label, action, { refreshAfter = true } = {}) {
  setBusy(btn, true, label)
  await nextPaint()
  try {
    await action()
    if (refreshAfter) await refresh()
  } catch (error) {
    $('diag').innerHTML = `<span class="bad">${esc(error?.message || String(error))}</span>`
  } finally {
    setBusy(btn, false)
  }
}

const effectiveFrontends = (service, config) => ({ ...service.frontends, ...(config.customFrontends || {}) })
const optionList = (entries, selected, label = v => v.name) =>
  entries.map(([id, item]) => `<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${esc(label(item, id))}</option>`).join('')

function instanceList(service, config) {
  const frontends = effectiveFrontends(service, config)
  const frontend = frontends[config.frontend] || frontends[service.defaultFrontend]
  const values = Array.from(new Set([...(config.favoriteInstances || []), ...(config.customInstances || []), ...frontend.instances]))
  return values.map(v => `<option value="${esc(v)}" ${v === config.instance ? 'selected' : ''}>${esc(shortHost(v))}</option>`).join('')
}

function healthBadgeFor(config, service) {
  const frontend = effectiveFrontends(service, config)[config.frontend]
  if (frontend?.appProtocol) return { text: t('notApplicable'), cls: 'na', title: 'Native app scheme', clickable: false }
  const health = config.health?.[config.instance]
  if (!health) return { text: t('check'), cls: '', title: 'Tap to check reachability', clickable: true }
  const stale = Number.isFinite(Date.parse(health.checkedAt || '')) && Date.now() - Date.parse(health.checkedAt) > HEALTH_STALE_MS
  if (health.ok) return { text: `${health.latencyMs ?? 'ok'} ms`, cls: stale ? 'warn' : 'ok', title: 'Tap to re-check', clickable: true }
  if (current?.state?.farsideFallbackEnabled) {
    const fallback = config.health?.[current?.state?.farsideBaseUrl || 'https://farside.link']
    if (fallback && !fallback.ok) return { text: t('failed'), cls: 'bad', title: fallback.error || health.error || 'failed', clickable: true }
    return { text: 'Fallback', cls: 'warn', title: 'Primary failed; will retry via Farside', clickable: true }
  }
  return { text: t('failed'), cls: 'bad', title: health.error || 'failed', clickable: true }
}

function setRowBadge(serviceId, text, cls = '', title = '') {
  const el = document.querySelector(`.service[data-service="${CSS.escape(serviceId)}"] .badge`)
  if (!el) return
  el.className = `badge ${cls}`.trim()
  el.textContent = text
  el.title = title
}

function render(data) {
  current = data
  $('farsideBaseUrl').value = data.state.farsideBaseUrl || data.farside?.baseUrl || 'https://farside.link'
  $('farsideFallbackEnabled').checked = data.state.farsideFallbackEnabled !== false

  const query = $('serviceSearch').value.trim().toLowerCase()
  const rows = Object.entries(data.catalog).filter(([id, svc]) => {
    const cfg = data.state.services[id]
    if (serviceFilter === 'enabled' && !cfg.enabled) return false
    if (serviceFilter === 'disabled' && cfg.enabled) return false
    if (!query) return true
    const frontends = effectiveFrontends(svc, cfg)
    return [id, svc.name, svc.originalHosts.join(' '), Object.values(frontends).map(f => f.name).join(' ')].join(' ').toLowerCase().includes(query)
  }).sort(([aId, aSvc], [bId, bSvc]) => {
    const diff = Number(data.state.services[bId].enabled) - Number(data.state.services[aId].enabled)
    return diff || aSvc.name.localeCompare(bSvc.name)
  })

  const enabledCount = Object.values(data.state.services).filter(c => c.enabled).length
  const ruleCount = data.state.diagnostics.lastRuleCount || 0
  $('serviceSummary').textContent = `${enabledCount} of ${Object.keys(data.catalog).length} enabled · ${ruleCount} rules`

  $('services').innerHTML = rows.map(([id, svc]) => {
    const cfg = data.state.services[id]
    const frontends = effectiveFrontends(svc, cfg)
    const frontendEntries = Object.entries(frontends)
    const isCustom = (cfg.customInstances || []).includes(cfg.instance)
    const badge = healthBadgeFor(cfg, svc)
    const frontendCol = frontendEntries.length > 1
      ? `<select data-field="frontend" aria-label="${esc(svc.name)} ${esc(t('frontend'))}">${optionList(frontendEntries, cfg.frontend, (f, fid) => `${f.name}${fid.startsWith('custom:') ? ' *' : ''}`)}</select>`
      : `<span class="frontend-chip">${esc(frontends[cfg.frontend]?.name || '')}</span>`
    return `<div class="service ${cfg.enabled ? '' : 'disabled'}" data-service="${esc(id)}">
      <label class="switch"><input type="checkbox" data-field="enabled" ${cfg.enabled ? 'checked' : ''} aria-label="${esc(svc.name)}"></label>
      <div class="name"><strong>${esc(svc.name)}</strong><div class="hosts">${esc(svc.originalHosts.slice(0, 2).join(', '))}</div></div>
      ${frontendCol}
      <select data-field="instance" aria-label="${esc(svc.name)} ${esc(t('instance'))}">${instanceList(svc, cfg)}</select>
      <div class="row-actions">
        <button type="button" class="badge ${esc(badge.cls)}" ${badge.clickable ? 'data-action="health"' : 'disabled'} title="${esc(badge.title)}">${esc(badge.text)}</button>
        <button type="button" class="btn-sm" data-action="best">${esc(t('selectBest'))}</button>
        <button type="button" class="btn-sm" data-action="custom" title="Add custom instance or frontend">+</button>
        ${isCustom ? '<button type="button" class="btn-sm danger" data-action="removeCustom" title="Remove custom instance">×</button>' : ''}
      </div>
    </div>`
  }).join('')

  const exclusions = data.state.exclusions || []
  $('exclusionsList').innerHTML = exclusions.length
    ? exclusions.map(item => `<li class="chip-row"><code>${esc(item)}</code><button type="button" class="btn-sm subtle" data-remove-exclusion="${esc(item)}">Remove</button></li>`).join('')
    : `<li class="summary">${esc(t('noExclusions'))}</li>`

  const bypasses = data.state.diagnostics.bypassedUrls || []
  $('bypassesWrap').classList.toggle('hidden', !bypasses.length)
  $('bypasses').innerHTML = bypasses.map(item => `<li class="chip-row"><code>${esc(item)}</code></li>`).join('')

  const d = data.state.diagnostics
  $('diag').innerHTML = `${d.lastRuleCount || 0} rules · updated ${esc(d.lastGeneratedAt ? new Date(d.lastGeneratedAt).toLocaleTimeString() : 'never')}${d.lastError ? ` · <span class="bad">${esc(d.lastError)}</span>` : ''}`
}

async function refresh() {
  try { render(await msg('getState')) }
  catch (error) { $('diag').innerHTML = `<span class="bad">${esc(error?.message || String(error))}</span>` }
}

async function checkService(serviceId) {
  const cfg = current?.state?.services?.[serviceId]
  if (!cfg) return
  const svc = current.catalog[serviceId]
  if (effectiveFrontends(svc, cfg)[cfg.frontend]?.appProtocol) return
  setRowBadge(serviceId, '…')
  await nextPaint()
  const health = await msg('checkInstanceHealth', { serviceId, instance: cfg.instance }).then(r => r.health, () => ({ ok: false }))
  if (!health?.ok && current?.state?.farsideFallbackEnabled) {
    await msg('checkInstanceHealth', { serviceId, instance: current.state.farsideBaseUrl || 'https://farside.link' }).catch(() => null)
  }
  const data = await msg('getState').catch(() => null)
  if (data?.state?.services?.[serviceId]) {
    current.state.services[serviceId] = data.state.services[serviceId]
    const b = healthBadgeFor(data.state.services[serviceId], svc)
    setRowBadge(serviceId, b.text, b.cls, b.title)
  }
}

async function runOnEnabled(concurrency, worker) {
  const ids = Object.keys(current?.state?.services || {}).filter(id => current.state.services[id].enabled)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
    while (i < ids.length) await worker(ids[i++])
  }))
  await refresh()
}

function openCustomDialog(serviceId) {
  customServiceId = serviceId
  const svc = current.catalog[serviceId]
  const cfg = current.state.services[serviceId]
  const frontends = effectiveFrontends(svc, cfg)
  $('customTitle').textContent = `${svc.name} custom`
  $('customFrontendType').innerHTML = `${optionList(Object.entries(frontends), cfg.frontend)}<option value="__new__">New frontend…</option>`
  $('customInstanceUrl').value = ''
  $('customFrontendName').value = ''
  $('customFrontendNameRow').classList.add('hidden')
  $('removeCustomFrontend').hidden = !cfg.frontend.startsWith('custom:')
  $('customDialog').showModal()
}

// --- Events ---
$('presetBalanced').addEventListener('click', e => runButtonAction(e.currentTarget, '…', () => msg('applyProfile', { profile: 'balanced' })))
$('enableAll').addEventListener('click', e => {
  if (!confirm('Enable redirects for all 51 services?')) return
  runButtonAction(e.currentTarget, 'Enabling…', async () => { await msg('setAllServices', { enabled: true }); await refresh() }, { refreshAfter: false })
})
$('disableAll').addEventListener('click', e => {
  if (!confirm('Disable all redirects?')) return
  runButtonAction(e.currentTarget, 'Disabling…', () => msg('setAllServices', { enabled: false }))
})
$('bestAll').addEventListener('click', e => runButtonAction(e.currentTarget, 'Finding…', () => runOnEnabled(2, async id => {
  setRowBadge(id, '…', 'warn')
  try { await msg('selectBestInstance', { serviceId: id }) } catch { setRowBadge(id, t('failed'), 'bad') }
}), { refreshAfter: false }))
$('checkAll').addEventListener('click', e => runButtonAction(e.currentTarget, 'Checking…', () => runOnEnabled(4, checkService), { refreshAfter: false }))
$('refreshInstances').addEventListener('click', e => runButtonAction(e.currentTarget, 'Updating…', () => msg('refreshPublicInstances')))
$('rebuild').addEventListener('click', e => runButtonAction(e.currentTarget, 'Rebuilding…', () => msg('rebuildRules')))
$('resetDefaults').addEventListener('click', () => { if (confirm('Reset Freedirect settings to defaults?')) msg('resetState').then(refresh) })

$('serviceSearch').addEventListener('input', () => { if (current) render(current) })
$('serviceFilter').addEventListener('click', event => {
  const btn = event.target.closest('button[data-filter]')
  if (!btn) return
  serviceFilter = btn.dataset.filter
  $('serviceFilter').querySelectorAll('button').forEach(b => {
    const active = b.dataset.filter === serviceFilter
    b.classList.toggle('active', active)
    b.setAttribute('aria-checked', String(active))
  })
  if (current) render(current)
})

$('services').addEventListener('change', async event => {
  const row = event.target.closest('.service')
  const field = event.target.dataset.field
  if (!row || !field) return
  const serviceId = row.dataset.service
  const patch = { [field]: field === 'enabled' ? event.target.checked : event.target.value }
  if (field === 'frontend') patch.instance = effectiveFrontends(current.catalog[serviceId], current.state.services[serviceId])[event.target.value].instances[0]
  try {
    await msg('updateService', { serviceId, patch })
    await refresh()
    if (current?.state?.services?.[serviceId]?.enabled) await checkService(serviceId)
  } catch (error) {
    await refresh()
    alert(error?.message || String(error))
  }
})

$('services').addEventListener('click', async event => {
  const btn = event.target.closest('button[data-action]')
  if (!btn) return
  const row = btn.closest('.service')
  const serviceId = row.dataset.service
  const action = btn.dataset.action
  const instance = row.querySelector('[data-field="instance"]').value
  if (action === 'health') return checkService(serviceId)
  if (action === 'custom') return openCustomDialog(serviceId)
  if (action === 'best') {
    setBusy(btn, true, '…')
    setRowBadge(serviceId, '…', 'warn')
    try { await msg('selectBestInstance', { serviceId }); await refresh() }
    catch (error) { alert(error?.message || String(error)); await refresh() }
    finally { setBusy(btn, false) }
    return
  }
  if (action === 'removeCustom') {
    try { await msg('removeCustomInstance', { serviceId, instance }); await refresh() }
    catch (error) { alert(error?.message || String(error)) }
  }
})

$('customFrontendType').addEventListener('change', e => $('customFrontendNameRow').classList.toggle('hidden', e.target.value !== '__new__'))
$('saveCustom').addEventListener('click', async () => {
  if (!customServiceId) return
  try {
    const url = new URL($('customInstanceUrl').value.trim())
    if (url.protocol !== 'https:') throw new Error('Custom instance must be an HTTPS URL')
    const type = $('customFrontendType').value
    if (type === '__new__') await msg('addCustomFrontend', { serviceId: customServiceId, name: $('customFrontendName').value.trim(), instance: url.origin })
    else await msg('addCustomInstance', { serviceId: customServiceId, frontend: type, instance: url.origin })
    $('customDialog').close()
    await refresh()
  } catch (error) { alert(error?.message || String(error)) }
})
$('removeCustomFrontend').addEventListener('click', async () => {
  if (!customServiceId) return
  try {
    await msg('removeCustomFrontend', { serviceId: customServiceId, frontendId: current.state.services[customServiceId].frontend })
    $('customDialog').close()
    await refresh()
  } catch (error) { alert(error?.message || String(error)) }
})

$('addExclusion').addEventListener('click', async () => {
  const pattern = $('exclusionPattern').value.trim()
  if (!pattern) return
  try { await msg('addExclusion', { pattern }); $('exclusionPattern').value = ''; await refresh() }
  catch (error) { alert(error?.message || String(error)) }
})
$('clearExclusions').addEventListener('click', () => msg('clearExclusions').then(refresh))
$('exclusionsList').addEventListener('click', async event => {
  const btn = event.target.closest('button[data-remove-exclusion]')
  if (!btn) return
  try { await msg('removeExclusion', { pattern: btn.dataset.removeExclusion }); await refresh() }
  catch (error) { alert(error?.message || String(error)) }
})
$('clearBypasses').addEventListener('click', () => msg('clearBypasses').then(refresh))

$('farsideFallbackEnabled').addEventListener('change', e => msg('setFarsideFallbackEnabled', { enabled: e.target.checked }).then(refresh))
$('saveFarsideBase').addEventListener('click', e => runButtonAction(e.currentTarget, 'Saving…', () => msg('setFarsideBaseUrl', { url: $('farsideBaseUrl').value.trim() })))

$('debugRedirect').addEventListener('click', async () => {
  const d = (await msg('diagnoseUrl', { url: $('debugUrl').value.trim() })).diagnosis
  if (d?.redirectUrl) $('debugResult').textContent = d.redirectUrl
  else if (d?.reason === 'excluded') $('debugResult').textContent = t('debugExcluded')
  else if (d?.reason === 'external-redirect') $('debugResult').textContent = t('debugExternalRedirect', [d.frontendName || 'an alternative frontend', d.serviceName || 'this service'])
  else $('debugResult').textContent = 'No enabled redirect matched this URL.'
})
$('debugReverse').addEventListener('click', async () => {
  $('debugResult').textContent = (await msg('previewReverse', { url: $('debugUrl').value.trim() })).url || 'No known frontend instance matched this URL.'
})
$('previewRules').addEventListener('click', async () => {
  const el = $('rulesPreview')
  const res = await msg('getRules')
  el.classList.remove('hidden')
  el.textContent = res.rulePreview.map(r => `${r.id} ${r.serviceName} → ${r.frontendName} (${r.instance})\n  ${r.source}\n  ${r.substitution}`).join('\n\n') || 'No generated rules.'
})
$('export').addEventListener('click', async () => { $('backup').value = JSON.stringify((await msg('exportState')).exported, null, 2) })
$('import').addEventListener('click', async () => {
  try {
    const imported = JSON.parse($('backup').value)
    const state = imported?.format === 'freedirect-state' ? imported.state : imported
    if (!state || typeof state !== 'object' || Array.isArray(state) || !Number.isFinite(state.schemaVersion) || !state.services || typeof state.services !== 'object' || Array.isArray(state.services)) {
      throw new Error('Backup must contain a Freedirect settings object')
    }
    await msg('importState', { state: imported })
    await refresh()
  } catch (error) { alert(`Import failed: ${error.message || error}`) }
})

// --- iCloud Sync ---
function formatSyncStatus(status) {
  if (!status || !status.available) return ''
  if (!status.syncEnabled) return t('syncDisabled')
  const parts = []
  if (status.lastSyncAt) {
    const pushed = status.cloudOrigin && status.deviceId && status.cloudOrigin === status.deviceId
    parts.push(`${pushed ? 'Pushed' : 'Pulled'} ${new Date(status.lastSyncAt).toLocaleString()}`)
  } else {
    parts.push(status.cloudUpdatedAt ? `Cloud updated ${new Date(status.cloudUpdatedAt).toLocaleString()}` : 'Cloud empty')
  }
  if (status.localDirtyAt) parts.push('Pending upload')
  if (status.lastSyncError) parts.push(`Error: ${status.lastSyncError}`)
  return parts.join(' · ')
}

async function refreshSync() {
  let status
  try { status = await msg('syncStatus') }
  catch (error) { status = { available: false, syncEnabled: false, lastSyncError: error?.message } }
  const enabled = Boolean(status?.syncEnabled)
  $('syncEnabled').checked = enabled
  const conflict = status?.pendingConflict
  $('syncConflict').hidden = !conflict
  if (conflict) {
    const when = conflict.cloudUpdatedAt ? new Date(conflict.cloudUpdatedAt).toLocaleString() : 'unknown time'
    $('syncConflictSummary').textContent = `${t('syncConflictFound')} (${when}).`
    $('syncStatus').textContent = ''
  } else {
    $('syncStatus').textContent = formatSyncStatus(status)
  }
  $('syncRemoveCloud').disabled = !enabled || Boolean(conflict)
  $('syncRefresh').disabled = !enabled || Boolean(conflict)
  const noteEl = $('syncNote')
  noteEl.textContent = status?.available === false ? t('syncUnavailable') : ''
  noteEl.hidden = status?.available !== false
}

$('syncEnabled').addEventListener('change', async e => {
  try { await msg('syncSetEnabled', { enabled: e.target.checked }) }
  catch (error) { alert(error?.message || String(error)) }
  finally { await refreshSync() }
})
$('syncResolveApply').addEventListener('click', async e => {
  const choice = document.querySelector('input[name="syncResolve"]:checked')?.value
  if (!choice) return
  runButtonAction(e.currentTarget, 'Applying…', async () => { await msg('syncResolve', { direction: choice }); await refreshSync() })
})
$('syncRefresh').addEventListener('click', e => runButtonAction(e.currentTarget, 'Syncing…', async () => { await msg('syncRefresh'); await refreshSync() }))
$('syncRemoveCloud').addEventListener('click', e => {
  if (!confirm('Remove Freedirect settings from iCloud? Local settings stay intact.')) return
  runButtonAction(e.currentTarget, 'Clearing…', async () => { await msg('syncRemoveCloud'); await refreshSync() })
})

refreshSync()
refresh()
