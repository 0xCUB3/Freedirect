'use strict'

const api = globalThis.chrome ?? globalThis.browser
const $ = id => document.getElementById(id)
const t = (key, subs) => api?.i18n?.getMessage(key, subs) || key
let primaryAction = null
let exclusionTarget = null
let isCurrentExcluded = false

document.querySelectorAll('[data-i18n]').forEach(node => { node.textContent = t(node.dataset.i18n) })

function msg(type, body = {}) {
  const payload = { type, ...body }
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => finish(null, new Error('Extension background did not respond.')), 5000)
    const finish = (value, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else if (value?.error) reject(new Error(value.error))
      else resolve(value)
    }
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

function shortUrl(value) {
  if (!value) return '—'
  try {
    const url = new URL(value)
    return `${url.hostname}${url.pathname === '/' ? '' : url.pathname}`
  } catch { return String(value) }
}

function exclusionKeyForUrl(value) {
  try {
    const url = new URL(value)
    if (!/^https?:$/.test(url.protocol)) return null
    const host = url.hostname.toLowerCase().replace(/^www\./, '')
    const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')
    return `${host}${path}`
  } catch { return null }
}

function setPrimary(kind, label) {
  primaryAction = kind
  $('primaryAction').textContent = label
  $('primaryAction').classList.toggle('hidden', !kind)
}

function setStatus(text, cls = '') {
  $('status').textContent = text
  $('status').className = `status ${cls}`.trim()
}

function render(payload, diagnosis, farside) {
  const state = payload.state
  $('enabled').checked = !!state.globalEnabled
  $('farsideAction').classList.toggle('hidden', !farside?.url)

  const canExcludeUrl = diagnosis?.reason === 'excluded'
    ? diagnosis.url
    : (diagnosis?.redirectUrl ? diagnosis.url : (diagnosis?.reverseUrl || null))
  exclusionTarget = canExcludeUrl ? exclusionKeyForUrl(canExcludeUrl) : null
  isCurrentExcluded = diagnosis?.reason === 'excluded'
  const showExclude = Boolean(exclusionTarget && (diagnosis?.redirectUrl || diagnosis?.reason === 'excluded' || diagnosis?.reason === 'frontend'))
  $('excludeAction').classList.toggle('hidden', !showExclude)
  if (showExclude) {
    $('excludeAction').textContent = isCurrentExcluded ? t('popupRemoveExclusion') : t('popupExcludePath')
  }

  if (diagnosis?.redirectUrl) {
    $('pageMatch').textContent = diagnosis.serviceName
    $('pageTarget').textContent = `→ ${shortUrl(diagnosis.redirectUrl)}`
    setPrimary('redirect', t('popupRedirectPage'))
  } else if (diagnosis?.reason === 'excluded') {
    $('pageMatch').textContent = t('popupExcluded')
    $('pageTarget').textContent = shortUrl(diagnosis.url)
    setPrimary(null, '')
    setStatus(t('popupExcluded'), 'warn')
    return
  } else if (diagnosis?.reason === 'external-redirect' && diagnosis?.reverseUrl) {
    $('pageMatch').textContent = t('popupNotFreedirectRedirect')
    $('pageTarget').textContent = shortUrl(diagnosis.reverseUrl)
    setPrimary('reverse', t('popupOpenOriginal'))
    setStatus(t('popupExternalRedirectHint'), 'warn')
    return
  } else if (diagnosis?.reverseUrl) {
    $('pageMatch').textContent = diagnosis.serviceName || t('popupCanOpenOriginal')
    $('pageTarget').textContent = shortUrl(diagnosis.reverseUrl)
    setPrimary('reverse', t('popupOpenOriginal'))
  } else {
    $('pageMatch').textContent = t('popupNoMatch')
    $('pageTarget').textContent = shortUrl(diagnosis?.url)
    setPrimary(null, '')
  }

  setStatus(state.globalEnabled ? t('popupReady') : t('popupPaused'), state.globalEnabled ? 'ok' : '')
}

function renderError(error) {
  setStatus(t('popupError', [error?.message || String(error)]), 'err')
}

async function refresh() {
  try {
    const [state, current, farside] = await Promise.all([msg('getState'), msg('diagnoseCurrent'), msg('farsideCurrent')])
    render(state, current.diagnosis, farside)
  } catch (error) {
    renderError(error)
    $('pageMatch').textContent = t('popupNoMatch')
    $('pageTarget').textContent = '—'
    setPrimary(null, '')
  }
}

$('enabled').addEventListener('change', async event => {
  try { await msg('setGlobalEnabled', { enabled: event.target.checked }); await refresh() }
  catch (error) { await refresh(); renderError(error) }
})
$('primaryAction').addEventListener('click', () => {
  const type = primaryAction === 'redirect' ? 'redirectCurrent' : (primaryAction === 'reverse' ? 'reverseCurrent' : null)
  if (type) msg(type).then(refresh).catch(renderError)
})
$('farsideAction').addEventListener('click', () => msg('openFarsideCurrent').then(refresh).catch(renderError))
$('excludeAction').addEventListener('click', async () => {
  if (!exclusionTarget) return
  try {
    await msg(isCurrentExcluded ? 'removeExclusion' : 'addExclusion', { pattern: exclusionTarget })
    await refresh()
  } catch (error) { renderError(error) }
})
$('options').addEventListener('click', async () => {
  const url = api.runtime.getURL?.('options.html')
  if (url && api.tabs?.create) { try { await api.tabs.create({ url }); return } catch {} }
  api.runtime.openOptionsPage()
})

refresh()
