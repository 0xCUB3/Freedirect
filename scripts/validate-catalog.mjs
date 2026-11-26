import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const listeners = {}
function event(name) { return { addListener(callback) { listeners[name] = callback } } }

const localStorage = {}
let dynamicRules = []
let nativeMessageHandler = async () => ({ ok: true })
const dynamicRuleFailures = new Map()
let dnrRemoveChunkSize = 400
const browser = {
  storage: {
    local: {
      async get(keys) {
        const requested = Array.isArray(keys) ? keys : [keys]
        return Object.fromEntries(requested.filter(key => key in localStorage).map(key => [key, localStorage[key]]))
      },
      async set(value) { Object.assign(localStorage, value) }
    },
    onChanged: event('storage.onChanged')
  },
  declarativeNetRequest: {
    async getDynamicRules() { return dynamicRules },
    async updateDynamicRules({ removeRuleIds = [], addRules = [] }) {
      if (removeRuleIds.length > dnrRemoveChunkSize) throw new Error('Safari remove batch too large')
      for (const rule of addRules) {
        const remainingFailures = dynamicRuleFailures.get(rule.id) ?? 0
        if (remainingFailures > 0) {
          dynamicRuleFailures.set(rule.id, remainingFailures - 1)
          throw new Error(`transient replacement failure for ${rule.id}`)
        }
      }
      const removed = new Set(removeRuleIds)
      const retained = dynamicRules.filter(rule => !removed.has(rule.id))
      const retainedIds = new Set(retained.map(rule => rule.id))
      for (const rule of addRules) {
        if (retainedIds.has(rule.id)) throw new Error(`duplicate rule id ${rule.id}`)
        retainedIds.add(rule.id)
      }
      dynamicRules = [...retained, ...addRules]
    },
    async getSessionRules() { return [] },
    async updateSessionRules() {}
  },
  runtime: {
    onInstalled: event('runtime.onInstalled'),
    onStartup: event('runtime.onStartup'),
    onMessage: event('runtime.onMessage'),
    onMessageExternal: event('runtime.onMessageExternal'),
    openOptionsPage() {},
    async sendNativeMessage(...args) {
      const callback = typeof args.at(-1) === 'function' ? args.pop() : null
      const message = typeof args[0] === 'string' ? args[1] : args[0]
      const response = await nativeMessageHandler(message)
      callback?.(response)
      return response
    }
  },
  contextMenus: { async removeAll() {}, create() {}, onClicked: event('contextMenus.onClicked') },
  commands: { onCommand: event('commands.onCommand'), async getAll() { return [] } },
  webNavigation: { onBeforeNavigate: event('webNavigation.onBeforeNavigate') },
  tabs: { async query() { return [] }, async update() {}, async create() {}, async remove() {}, async reload() {} },
  permissions: { async request() { return true }, async contains() { return true } },
  i18n: { getMessage(key) { return key } }
}

let fetchImpl = async () => ({ ok: true, status: 200, type: 'basic', async text() { return '<html><head><title>Healthy Instance</title></head><body>Welcome</body></html>' } })
const context = vm.createContext({ browser, chrome: browser, console, URL, Date, RegExp, performance, setTimeout, clearTimeout, AbortController, fetch: (...args) => fetchImpl(...args) })
vm.runInContext(readFileSync('Shared (Extension)/Resources/background.js', 'utf8'), context, { filename: 'background.js' })
dnrRemoveChunkSize = vm.runInContext('DNR_REMOVE_CHUNK_SIZE', context)
const catalog = vm.runInContext('SERVICE_CATALOG', context)
const samples = JSON.parse(readFileSync('scripts/service-test-cases.json', 'utf8'))

const errors = []
const ids = Object.keys(catalog)
if (ids.length !== 51) errors.push(`expected 51 service groups, got ${ids.length}`)
const highCount = Object.values(catalog).filter(service => service.confidence === 'high').length
if (highCount !== 11) errors.push(`expected 11 high-confidence groups, got ${highCount}`)

const imginn = catalog.instagram?.frontends?.imginn
if (imginn?.name !== 'Imginn' || imginn.instances?.length !== 1 || imginn.instances[0] !== 'https://imginn.com') {
  errors.push('instagram/imginn: expected Imginn with instance https://imginn.com')
}
if (catalog.instagram?.defaultFrontend !== 'imginn') errors.push('instagram: default frontend must be imginn')

const defaultInstagramRedirect = vm.runInContext("applyTemplateRedirect('https://www.instagram.com/brunomars', defaultState())", context)
if (defaultInstagramRedirect !== 'https://imginn.com/brunomars') {
  errors.push(`instagram/imginn: default state redirected to ${defaultInstagramRedirect}, expected https://imginn.com/brunomars`)
}

const imginnRedirectCases = [
  ['https://www.instagram.com/brunomars', 'https://imginn.com/brunomars'],
  ['https://instagram.com/brunomars', 'https://imginn.com/brunomars'],
  ['https://www.instagram.com/p/example/', 'https://imginn.com/p/example/']
]
for (const [source, expected] of imginnRedirectCases) {
  const redirect = vm.runInContext(`(() => {
    const state = defaultState()
    state.globalEnabled = true
    state.services.instagram.enabled = true
    state.services.instagram.frontend = 'imginn'
    state.services.instagram.instance = 'https://imginn.com'
    return applyTemplateRedirect(${JSON.stringify(source)}, state)
  })()`, context)
  if (redirect !== expected) errors.push(`instagram/imginn: ${source} redirected to ${redirect}, expected ${expected}`)
}

function validateRule(serviceId, label, rule, { requireSlash = false } = {}) {
  try { new RegExp(rule.source) } catch (error) { errors.push(`${serviceId} ${label}: invalid regex ${error.message}`) }
  if (typeof rule.path !== 'string' || !rule.path) errors.push(`${serviceId} ${label}: invalid path ${rule.path}`)
  else if (requireSlash && !rule.path.startsWith('/')) errors.push(`${serviceId} ${label}: path must start with /: ${rule.path}`)
  for (const [index, nested] of (rule.dnrRules ?? []).entries()) validateRule(serviceId, `${label} dnrRule ${index}`, { ...rule, ...nested, dnrRules: [] }, { requireSlash })
}

for (const [serviceId, service] of Object.entries(catalog)) {
  if (!service.name) errors.push(`${serviceId}: missing display name`)
  if (!['high', 'starter'].includes(service.confidence)) errors.push(`${serviceId}: invalid confidence ${service.confidence}`)
  if (!Array.isArray(service.originalHosts) || !service.originalHosts.length) errors.push(`${serviceId}: missing original hosts`)
  if (!service.frontends?.[service.defaultFrontend]) errors.push(`${serviceId}: default frontend not present`)
  if (!Array.isArray(service.rules) || !service.rules.length) errors.push(`${serviceId}: missing redirect rules`)
  if (!samples[serviceId]) errors.push(`${serviceId}: missing service test sample`)

  for (const [frontendId, frontend] of Object.entries(service.frontends ?? {})) {
    if (!frontend.name) errors.push(`${serviceId}/${frontendId}: missing frontend name`)
    if (!Array.isArray(frontend.instances) || !frontend.instances.length) errors.push(`${serviceId}/${frontendId}: missing instances`)
    for (const instance of frontend.instances ?? []) {
      try {
        const url = new URL(instance)
        if (frontend.appProtocol) {
          if (!instance.endsWith('://')) errors.push(`${serviceId}/${frontendId}: app protocol instance should end in :// ${instance}`)
        } else {
          if (url.protocol !== 'https:') errors.push(`${serviceId}/${frontendId}: non-HTTPS instance ${instance}`)
          if (url.pathname !== '/' || url.search || url.hash) errors.push(`${serviceId}/${frontendId}: instance should be origin-only ${instance}`)
        }
      } catch {
        errors.push(`${serviceId}/${frontendId}: invalid instance URL ${instance}`)
      }
    }
    for (const [index, rule] of (frontend.rules ?? []).entries()) validateRule(serviceId, `${frontendId} rule ${index}`, rule)
  }

  for (const [index, rule] of (service.rules ?? []).entries()) validateRule(serviceId, `rule ${index}`, rule, { requireSlash: true })
}

const extraSamples = Object.keys(samples).filter(serviceId => !catalog[serviceId])
for (const serviceId of extraSamples) errors.push(`${serviceId}: sample has no catalog service`)

function checkRuleSet(name, rules) {
  if (!rules.length) errors.push(`${name} generated no rules`)
  if (rules.length > 5000) errors.push(`${name} generated too many rules: ${rules.length}`)
  const ruleIds = new Set()
  for (const rule of rules) {
    if (ruleIds.has(rule.id)) errors.push(`${name}: duplicate DNR rule id ${rule.id}`)
    ruleIds.add(rule.id)
    if (!['redirect', 'allow'].includes(rule.action?.type)) errors.push(`${name} rule ${rule.id}: unexpected action`)
    if (!rule.condition?.regexFilter) errors.push(`${name} rule ${rule.id}: missing regexFilter`)
  }
}

const strictRules = vm.runInContext(`(() => { const state = defaultState(); applyProfile(state, 'strict'); return makeRules(state); })()`, context)
checkRuleSet('strict profile', strictRules)
const staticOverrideRules = vm.runInContext(`(() => { const state = defaultState(); state.services.youtube.frontend = 'freetube'; state.services.youtube.instance = 'freetube://'; state.services.reddit.enabled = false; state.services.twitter.enabled = false; return makeRules(state); })()`, context)
checkRuleSet('static override profile', staticOverrideRules)

const instances = JSON.parse(readFileSync('Shared (Extension)/Resources/instances.json', 'utf8'))
for (const [frontendId, entry] of Object.entries(instances)) {
  if (!Array.isArray(entry?.clearnet)) {
    errors.push(`instances/${frontendId}: clearnet must be an array`)
    continue
  }
  for (const instance of entry.clearnet) {
    try {
      const url = new URL(instance)
      if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) errors.push(`instances/${frontendId}: invalid origin ${instance}`)
    } catch {
      errors.push(`instances/${frontendId}: invalid URL ${instance}`)
    }
  }
}

for (const [serviceId, sample] of Object.entries(samples)) {
  const redirect = vm.runInContext(`(() => {
    const state = defaultState()
    state.globalEnabled = true
    state.services[${JSON.stringify(serviceId)}].enabled = true
    return applyTemplateRedirect(${JSON.stringify(sample)}, state)
  })()`, context)
  if (!redirect) errors.push(`${serviceId}: sample URL does not redirect`)
}

localStorage.freedirectSyncMeta = { syncEnabled: false, deviceId: 'catalog-validator' }
dynamicRules = []
await vm.runInContext('rebuildRulesNow()', context)
const firstSafariRules = dynamicRules.map(rule => rule.id)
await vm.runInContext('rebuildRulesNow()', context)
const secondSafariRules = dynamicRules.map(rule => rule.id)
if (!firstSafariRules.length || firstSafariRules.join(',') !== secondSafariRules.join(',')) {
  errors.push('Safari rebuild did not preserve the generated dynamic rule set')
}

localStorage.freedirectState = vm.runInContext('defaultState()', context)
localStorage.freedirectState.services.reddit.instance = 'https://redlib.reallyaweso.me'
await vm.runInContext('rebuildRulesNow()', context)
const staleRedditRule = dynamicRules.find(rule => rule.action?.redirect?.regexSubstitution?.startsWith('https://redlib.reallyaweso.me'))
if (!staleRedditRule) {
  errors.push('could not seed a redlib.reallyaweso.me rule for Safari retry validation')
} else {
  localStorage.freedirectState.services.reddit.instance = 'https://safereddit.com'
  dynamicRuleFailures.set(staleRedditRule.id, 1)
  await vm.runInContext('rebuildRulesNow()', context)
  const replacedRedditRule = dynamicRules.find(rule => rule.id === staleRedditRule.id)
  if (!replacedRedditRule?.action?.redirect?.regexSubstitution?.startsWith('https://safereddit.com')) {
    errors.push('Safari retry preserved a stale Reddit instance after a transient replacement failure')
  }
}

localStorage.freedirectState = vm.runInContext('defaultState()', context)
localStorage.freedirectState.services.reddit.enabled = false
localStorage.freedirectState.services.reddit.instance = 'https://safereddit.com'
await new Promise((resolve, reject) => {
  listeners['runtime.onMessage'](
    { type: 'updateService', serviceId: 'reddit', patch: { enabled: true } },
    {},
    response => response?.error ? reject(new Error(response.error)) : resolve(response)
  )
})
if (localStorage.freedirectState.services.reddit.instance !== 'https://safereddit.com') {
  errors.push('enabling Reddit replaced the configured instance')
}

let contentStorageListener = null
const rewrittenAnchor = {
  href: 'https://www.reddit.com/r/privacy',
  dataset: {},
  rel: '',
  removeAttribute() {}
}
const contentWindow = {}
contentWindow.top = contentWindow
const contentContext = vm.createContext({
  browser: {
    runtime: {},
    storage: { onChanged: { addListener(listener) { contentStorageListener = listener } } }
  },
  window: contentWindow,
  document: {
    documentElement: {},
    readyState: 'complete',
    title: '',
    body: { innerText: '' },
    querySelectorAll() { return [rewrittenAnchor] },
    addEventListener() {}
  },
  location: { href: 'https://example.com/', protocol: 'https:', replace() {} },
  history: { length: 1, back() {} },
  MutationObserver: class {
    observe() {}
    disconnect() {}
  },
  URL,
  setTimeout() { return 1 },
  clearTimeout() {}
})
vm.runInContext(readFileSync('Shared (Extension)/Resources/content-script.js', 'utf8'), contentContext, { filename: 'content-script.js' })
vm.runInContext("rewriteAnchorHref(document.querySelectorAll()[0], 'https://www.reddit.com/r/privacy', 'https://safereddit.com/r/privacy')", contentContext)
await vm.runInContext('rewriteRedirectableLinks()', contentContext)
if (rewrittenAnchor.dataset.freedirectOriginal !== 'https://www.reddit.com/r/privacy') {
  errors.push('re-scanning a rewritten link clobbered its original URL')
}
contentStorageListener?.({ freedirectState: { oldValue: { globalEnabled: true, services: { reddit: { enabled: true, frontend: 'redlib', instance: 'https://safereddit.com' } }, diagnostics: { lastRuleCount: 1 } }, newValue: { globalEnabled: true, services: { reddit: { enabled: true, frontend: 'redlib', instance: 'https://safereddit.com' } }, diagnostics: { lastRuleCount: 2 } } } }, 'local')
if (rewrittenAnchor.href !== 'https://safereddit.com/r/privacy') {
  errors.push('diagnostics-only state change unnecessarily reset a rewritten link')
}
contentStorageListener?.({ freedirectState: { newValue: { globalEnabled: false } } }, 'local')
if (rewrittenAnchor.href !== 'https://www.reddit.com/r/privacy' || 'freedirectOriginal' in rewrittenAnchor.dataset) {
  errors.push('state change did not invalidate a rewritten Reddit link')
}

const selectedInstancePreserved = vm.runInContext(`(() => {
  const state = defaultState()
  const entry = Object.entries(SERVICE_CATALOG).find(([, service]) => Object.values(service.frontends).some(frontend => frontend.instances.length > 1))
  const [serviceId, service] = entry
  const [frontendId, frontend] = Object.entries(service.frontends).find(([, value]) => value.instances.length > 1)
  const originalInstances = [...frontend.instances]
  const selected = originalInstances[originalInstances.length - 1]
  state.services[serviceId].frontend = frontendId
  state.services[serviceId].instance = selected
  frontend.instances = [originalInstances[0]]
  const preserved = migrateState(state).services[serviceId].instance === selected
  frontend.instances = originalInstances
  return preserved
})()`, context)
if (!selectedInstancePreserved) errors.push('state migration discarded a valid selected instance missing from a refreshed catalog')

async function waitFor(predicate, label, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

console.log('catalog validation: testing sync push race')
localStorage.freedirectState = vm.runInContext('defaultState()', context)
localStorage.freedirectSyncMeta = {
  syncEnabled: true,
  deviceId: 'catalog-validator',
  localDirtyAt: '2026-01-01T00:00:00.000Z',
  pendingConflict: null
}
vm.runInContext('syncMetaCache = null', context)
let resolvePush
nativeMessageHandler = async message => {
  if (message.type !== 'syncPut') return { ok: true, available: true }
  return await new Promise(resolve => { resolvePush = resolve })
}
const pushPromise = vm.runInContext('syncPush()', context)
await waitFor(() => Boolean(resolvePush), 'native syncPut')
await vm.runInContext('withStateWrite(state => { state.globalEnabled = !state.globalEnabled })', context)
resolvePush({ ok: true, available: true, written: true, cloudUpdatedAt: '2026-01-01T00:00:00.000Z' })
const pushResult = await pushPromise
if (!pushResult.pending || !localStorage.freedirectSyncMeta.localDirtyAt) errors.push('sync push discarded a local edit made during the native write')
vm.runInContext('if (syncPushTimer) { clearTimeout(syncPushTimer); syncPushTimer = null }', context)

console.log('catalog validation: testing sync pull race')
const cloudState = vm.runInContext('(() => { const state = defaultState(); state.globalEnabled = false; return state })()', context)
localStorage.freedirectState = vm.runInContext('defaultState()', context)
localStorage.freedirectSyncMeta = {
  syncEnabled: true,
  deviceId: 'catalog-validator',
  localDirtyAt: null,
  cloudUpdatedAt: null,
  cloudHash: null,
  pendingConflict: null
}
vm.runInContext('syncMetaCache = null', context)
let resolvePull
nativeMessageHandler = async message => {
  if (message.type !== 'syncGet') return { ok: true, available: true }
  return await new Promise(resolve => { resolvePull = resolve })
}
const pullPromise = vm.runInContext('syncPull()', context)
await waitFor(() => Boolean(resolvePull), 'native syncGet')
await vm.runInContext('withStateWrite(state => { state.farsideFallbackEnabled = false })', context)
resolvePull({
  ok: true,
  available: true,
  payload: { format: 'freedirect-state', updatedAt: '2026-01-02T00:00:00.000Z', originDevice: 'other-device', state: cloudState },
  cloudUpdatedAt: '2026-01-02T00:00:00.000Z',
  cloudOrigin: 'other-device'
})
const pullResult = await pullPromise
if (!pullResult.pending || localStorage.freedirectState.farsideFallbackEnabled !== false || localStorage.freedirectState.globalEnabled !== true) {
  errors.push('sync pull overwrote a local edit made during the native read')
}
vm.runInContext('if (syncPushTimer) { clearTimeout(syncPushTimer); syncPushTimer = null }', context)
function sendBackground(message) {
  return new Promise((resolve, reject) => {
    listeners['runtime.onMessage'](
      message,
      {},
      response => response?.error ? reject(new Error(response.error)) : resolve(response)
    )
  })
}

async function diagnose(url) {
  return await vm.runInContext(`(async () => diagnoseUrl(${JSON.stringify(url)}, await getState()))()`, context)
}

console.log('catalog validation: testing disable-all and competing redirects')
nativeMessageHandler = async () => ({ ok: true })
localStorage.freedirectState = vm.runInContext('defaultState()', context)
localStorage.freedirectSyncMeta = { syncEnabled: false, deviceId: 'catalog-validator' }
vm.runInContext('syncMetaCache = null', context)
dynamicRules = []
await vm.runInContext('rebuildRulesNow()', context)
if (!dynamicRules.length) errors.push('could not seed dynamic rules before disable-all')
await sendBackground({ type: 'setAllServices', enabled: false })
if (dynamicRules.length) errors.push(`disable-all left ${dynamicRules.length} Safari DNR rules installed`)
for (const serviceId of ['twitter', 'reddit']) {
  const sample = samples[serviceId]
  const diagnosis = await diagnose(sample)
  if (diagnosis.redirectUrl) errors.push(`disable-all still redirected ${serviceId}: ${diagnosis.redirectUrl}`)
}

await vm.runInContext(`(async () => {
  await withStateWrite(state => {
    state.globalEnabled = false
    for (const service of Object.values(state.services)) service.enabled = true
  })
  await rebuildRulesNow()
})()`, context)
if (dynamicRules.length) errors.push(`global pause left ${dynamicRules.length} Safari DNR rules installed`)
for (const serviceId of ['twitter', 'reddit']) {
  const sample = samples[serviceId]
  const diagnosis = await diagnose(sample)
  if (diagnosis.redirectUrl) errors.push(`global pause still redirected ${serviceId}: ${diagnosis.redirectUrl}`)
}

await vm.runInContext(`(async () => {
  await withStateWrite(state => {
    state.globalEnabled = true
    state.services.twitter.enabled = false
    state.services.reddit.enabled = false
  })
})()`, context)
const twitterFrontend = await diagnose('https://xcancel.com/foo')
if (twitterFrontend.reason !== 'external-redirect' || !twitterFrontend.reverseUrl) {
  errors.push(`disabled twitter frontend was ${twitterFrontend.reason} without reverseUrl`)
}
const redditFrontend = await diagnose('https://safereddit.com/r/privacy/')
if (redditFrontend.reason !== 'external-redirect' || !redditFrontend.reverseUrl) {
  errors.push(`disabled reddit frontend was ${redditFrontend.reason} without reverseUrl`)
}

const bypassIsExact = vm.runInContext(`(() => {
  const regex = new RegExp(bypassRegexForUrl('https://www.youtube.com/watch?v=one'))
  return regex.test('https://www.youtube.com/watch?v=one') && !regex.test('https://www.youtube.com/watch?v=two')
})()`, context)
if (!bypassIsExact) errors.push('URL bypass matched a different query on the same path')

console.log('catalog validation: testing Google Maps -> Apple Maps, mobile hosts, exclusions, and health checks')
const appleMapsCases = [
  [
    'https://www.google.com/maps/dir//1600+Pennsylvania+Ave+NW,+Washington,+DC+20500/@38.8976763,-77.0365298,17z/data=!4m8!4m7',
    'https://maps.apple.com/?daddr=1600+Pennsylvania+Ave+NW,+Washington,+DC+20500&sll=38.8976763,-77.0365298'
  ],
  [
    'https://www.google.com/maps/dir//1600+Pennsylvania+Ave+NW/data=!4m8!4m7!1m0!1m5!1m1!1s0x0!2m2!1d-77.0365298!2d38.8976763',
    'https://maps.apple.com/?daddr=1600+Pennsylvania+Ave+NW&sll=38.8976763,-77.0365298'
  ],
  [
    'https://www.google.com/maps/dir/Boston,+MA/New+York,+NY/@41.5,-72.5,8z',
    'https://maps.apple.com/?saddr=Boston,+MA&daddr=New+York,+NY&sll=41.5,-72.5'
  ],
  [
    'https://www.google.com/maps/dir//White+House',
    'https://maps.apple.com/?daddr=White+House'
  ],
  [
    'https://www.google.com/maps/dir/?api=1&origin=Boston&destination=White+House',
    'https://maps.apple.com/?saddr=Boston&daddr=White+House'
  ],
  [
    'https://www.google.com/maps/place/White+House/@38.8976763,-77.0365298,17z/data=!4m6!3m5',
    'https://maps.apple.com/?q=White+House&ll=38.8976763,-77.0365298'
  ],
  [
    'https://www.google.com/maps/place/White+House/data=!3m1!4b1!4m6!3m5!1s0x0!8m2!3d38.8976763!4d-77.0365298',
    'https://maps.apple.com/?q=White+House&ll=38.8976763,-77.0365298'
  ],
  [
    'https://www.google.co.uk/maps/place/Big+Ben/data=!4m6',
    'https://maps.apple.com/?q=Big+Ben'
  ],
  [
    'https://www.google.com/maps/search/?api=1&query=coffee+near+me',
    'https://maps.apple.com/?q=coffee+near+me'
  ],
  [
    'https://www.google.com/maps?hl=en&oq=wrong&q=White+House',
    'https://maps.apple.com/?q=White+House'
  ]
]
for (const [source, expected] of appleMapsCases) {
  const redirect = vm.runInContext(`(() => {
    const state = defaultState()
    state.services.search.enabled = true
    state.services.maps.enabled = true
    state.services.maps.frontend = 'appleMaps'
    state.services.maps.instance = 'https://maps.apple.com'
    return applyTemplateRedirect(${JSON.stringify(source)}, state)
  })()`, context)
  if (redirect !== expected) errors.push(`maps/appleMaps: ${source} redirected to ${redirect}, expected ${expected}`)
}

const mobileAndQueryCases = [
  ['wikipedia', 'https://en.m.wikipedia.org/wiki/Privacy', 'https://wikiless.org/wiki/Privacy'],
  ['reddit', 'https://m.reddit.com/r/privacy/', 'https://safereddit.com/r/privacy/'],
  ['twitter', 'https://mobile.x.com/example/status/1', 'https://nitter.net/example/status/1'],
  ['tiktok', 'https://m.tiktok.com/@u/video/1', 'https://tok.habedieeh.re/@u/video/1'],
  ['imdb', 'https://m.imdb.com/title/tt0000001/', 'https://lmdb.hostux.net/title/tt0000001/'],
  ['youtube', 'https://youtu.be/dQw4w9WgXcQ?t=42', 'https://inv.thepixora.com/watch?v=dQw4w9WgXcQ&t=42&local=false']
]
for (const [serviceId, source, expected] of mobileAndQueryCases) {
  const redirect = vm.runInContext(`(() => {
    const state = defaultState()
    state.services[${JSON.stringify(serviceId)}].enabled = true
    return applyTemplateRedirect(${JSON.stringify(source)}, state)
  })()`, context)
  if (redirect !== expected) errors.push(`${serviceId}: ${source} redirected to ${redirect}, expected ${expected}`)
}

const reversedYoutube = vm.runInContext("reverseUrl('https://inv.thepixora.com/watch?v=dQw4w9WgXcQ&t=42&local=false', defaultState())", context)
if (reversedYoutube !== 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42') {
  errors.push(`youtube reverse kept local=false: ${reversedYoutube}`)
}

const migratedDefaults = vm.runInContext(`(() => {
  const raw = defaultState()
  raw.services.reddit.instance = 'https://redlib.net'
  raw.services.youtube.instance = 'https://inv.nadeko.net'
  return migrateState(raw)
})()`, context)
if (migratedDefaults.services.reddit.instance !== 'https://safereddit.com') {
  errors.push(`retired redlib.net was not migrated: ${migratedDefaults.services.reddit.instance}`)
}
if (migratedDefaults.services.youtube.instance !== 'https://inv.nadeko.net') {
  errors.push(`working inv.nadeko.net was unexpectedly overwritten: ${migratedDefaults.services.youtube.instance}`)
}

const exclusionCheck = vm.runInContext(`(() => {
  const state = defaultState()
  state.exclusions = ['instagram.com/specificpath']
  const excludedExact = diagnoseUrl('https://www.instagram.com/specificpath', state)
  const excludedSub = diagnoseUrl('https://instagram.com/specificpath/reels?x=1', state)
  const similarNotExcluded = diagnoseUrl('https://www.instagram.com/specificpath2', state)
  const otherNotExcluded = diagnoseUrl('https://www.instagram.com/brunomars', state)
  const rules = makeRules(state)
  return {
    excludedExact,
    excludedSub,
    similarNotExcluded,
    otherNotExcluded,
    allowRuleCount: rules.filter(r => r.action.type === 'allow').length
  }
})()`, context)
if (exclusionCheck.excludedExact.reason !== 'excluded' || exclusionCheck.excludedExact.redirectUrl) {
  errors.push('exact exclusion did not skip redirect')
}
if (exclusionCheck.excludedSub.reason !== 'excluded' || exclusionCheck.excludedSub.redirectUrl) {
  errors.push('subpath exclusion did not skip redirect')
}
if (exclusionCheck.similarNotExcluded.redirectUrl !== 'https://imginn.com/specificpath2') {
  errors.push('exclusion over-matched sibling path prefix')
}
if (exclusionCheck.otherNotExcluded.redirectUrl !== 'https://imginn.com/brunomars') {
  errors.push('exclusion blocked unrelated Instagram path')
}
if (exclusionCheck.allowRuleCount < 2) {
  errors.push(`expected allow DNR rules for exclusion, got ${exclusionCheck.allowRuleCount}`)
}

fetchImpl = async url => {
  if (url === 'https://safereddit.com') return { ok: false, status: 404, type: 'basic', async text() { return '404 Not Found' } }
  if (url === 'https://redlib.reallyaweso.me') return { ok: true, status: 200, type: 'basic', async text() { return '<html><title>Resource not found</title><body>Resource not found</body></html>' } }
  return { ok: true, status: 200, type: 'basic', async text() { return '<html><title>Redlib</title><body>Frontpage</body></html>' } }
}
const health404 = await vm.runInContext("fetchWithTimeout('https://safereddit.com', 2000, { checkBody: true })", context)
const healthSoft404 = await vm.runInContext("fetchWithTimeout('https://redlib.reallyaweso.me', 2000, { checkBody: true })", context)
const healthGood = await vm.runInContext("fetchWithTimeout('https://redlib.hbubli.cc', 2000, { checkBody: true })", context)
if (health404.ok) errors.push('HTTP 404 instance was marked healthy')
if (healthSoft404.ok) errors.push('soft 404 "Resource not found" instance was marked healthy')
if (!healthGood.ok) errors.push('healthy instance was rejected')

if (errors.length) {
  console.error(errors.map(error => `catalog validation: ${error}`).join('\n'))
  process.exit(1)
}

console.log(`catalog validation ok (${ids.length} services, ${strictRules.length} strict rules)`)
