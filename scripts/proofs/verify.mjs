import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {
  urlDecision, healthDecision,
  syncMachine, SYNC_OPS,
  liftRestoreRule, LIFT_OPS,
  linkRewriteRule, LINK_OPS,
  verifyAllProofs
} from './policies.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

// 1. Run all gdp-wired formal proofs & mutant refutations
const stats = verifyAllProofs()

// 2. Load the actual shipping extension scripts into isolated VMs to cross-check
//    their real runtime behavior against every proven gdp-wired model.
const noopEvent = () => ({ addListener() {} })
const browser = {
  storage: { local: { async get() { return {} }, async set() {} }, onChanged: noopEvent() },
  declarativeNetRequest: { async getDynamicRules() { return [] }, async updateDynamicRules() {}, async getSessionRules() { return [] }, async updateSessionRules() {} },
  runtime: { onInstalled: noopEvent(), onStartup: noopEvent(), onMessage: noopEvent(), onMessageExternal: noopEvent(), openOptionsPage() {}, async sendNativeMessage() { return { ok: true } } },
  contextMenus: { async removeAll() {}, create() {}, onClicked: noopEvent() },
  commands: { onCommand: noopEvent() },
  webNavigation: { onBeforeNavigate: noopEvent(), onHistoryStateUpdated: noopEvent(), onCompleted: noopEvent(), onErrorOccurred: noopEvent() },
  tabs: { async query() { return [] }, async update() {}, async create() {}, async remove() {}, async reload() {}, onActivated: noopEvent(), onUpdated: noopEvent() },
  i18n: { getMessage: k => k }
}
const bgCtx = vm.createContext({ browser, chrome: browser, console, URL, Date, RegExp, performance, setTimeout, clearTimeout, AbortController, fetch: async () => ({ ok: true, status: 200, type: 'basic' }) })
vm.runInContext(readFileSync(resolve(root, 'Shared (Extension)/Resources/background.js'), 'utf8'), bgCtx, { filename: 'background.js' })

// 2a. Exhaustive cross-check of decideUrlRoute (all 2^9 = 512 combinations)
const ACTIONS = ['none', 'allow', 'redirect', 'reverse-own', 'reverse-external']
const REASONS = ['invalid-url', 'excluded', 'bypassed', 'disabled', 'matched', 'frontend', 'external-redirect', 'no-match']
const routeKeys = ['validUrl', 'matchesOriginal', 'excluded', 'bypassed', 'globalEnabled', 'serviceEnabled', 'templateMatched', 'knownFrontend', 'freedirectWouldSend']
let urlChecks = 0
for (let mask = 0; mask < (1 << routeKeys.length); mask++) {
  const input = Object.fromEntries(routeKeys.map((k, i) => [k, Boolean(mask & (1 << i))]))
  const expected = urlDecision.run(input)
  const actual = bgCtx.decideUrlRoute(input)
  assert.deepEqual({ ...actual }, { action: ACTIONS[expected.action], reason: REASONS[expected.reason] }, `decideUrlRoute mismatch on ${JSON.stringify(input)}`)
  urlChecks++
}

// 2b. Exhaustive cross-check of isHealthyResponse (all 2^3 = 8 combinations)
const healthKeys = ['opaque', 'statusOk', 'bodyError']
let healthChecks = 0
for (let mask = 0; mask < (1 << healthKeys.length); mask++) {
  const input = Object.fromEntries(healthKeys.map((k, i) => [k, Boolean(mask & (1 << i))]))
  const expected = healthDecision.run(input)
  const actual = bgCtx.isHealthyResponse(input)
  assert.equal(actual, expected.healthy, `isHealthyResponse mismatch on ${JSON.stringify(input)}`)
  healthChecks++
}

// 2c. Trace cross-check of syncStep against proven syncMachine (200 randomized 30-step traces)
const compiledSync = syncMachine.compiled()
const syncParams = syncMachine.encodeParams({})
let seed = 0x53594e43
const rand = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0, Math.floor(seed / 2 ** 32 * n))
let syncSteps = 0
for (let trace = 0; trace < 200; trace++) {
  let modelState = compiledSync.init(syncParams)
  let prodState = { enabled: true, dirty: false, conflict: false, cloudPresent: false, action: 'none' }
  for (let step = 0; step < 30; step++) {
    const op = SYNC_OPS[rand(SYNC_OPS.length)]
    modelState = compiledSync.step(syncParams, modelState, syncMachine.encodeInput({ op }))
    const decoded = syncMachine.decode(modelState)
    prodState = bgCtx.syncStep(prodState, op)
    assert.deepEqual({ ...prodState }, decoded, `syncStep diverged at trace=${trace} step=${step} op=${op}`)
    syncSteps++
  }
}

// 2d. Trace cross-check of shouldRestoreLiftedRules against proven liftRestoreRule
const compiledLift = liftRestoreRule.compiled()
const liftParams = liftRestoreRule.encodeParams({})
let liftSteps = 0
for (let trace = 0; trace < 100; trace++) {
  let modelState = compiledLift.init(liftParams)
  let generation = 0
  let lifted = false
  let liftedGen = 0
  for (let step = 0; step < 25; step++) {
    const op = LIFT_OPS[rand(LIFT_OPS.length)]
    modelState = compiledLift.step(liftParams, modelState, liftRestoreRule.encodeInput({ op }))
    const decoded = liftRestoreRule.decode(modelState)
    let wroteStale = false
    if (op === 'rebuild') {
      generation += 1
    } else if (op === 'lift') {
      lifted = true
      liftedGen = generation
    } else if (op === 'restore') {
      if (lifted && bgCtx.shouldRestoreLiftedRules(liftedGen, generation) && liftedGen < generation) {
        wroteStale = true
      }
      lifted = false
    }
    assert.deepEqual({ generation, lifted, liftedGen, wroteStale }, decoded, `liftRestore diverged at trace=${trace} step=${step} op=${op}`)
    liftSteps++
  }
}

// 2e. Trace cross-check of content-script.js link rewriting against proven linkRewriteRule
const compiledLink = linkRewriteRule.compiled()
const linkParams = linkRewriteRule.encodeParams({})
let linkSteps = 0
for (let trace = 0; trace < 40; trace++) {
  let storageListener = null
  const anchor = { href: 'https://www.reddit.com/r/privacy', dataset: {}, rel: '', removeAttribute() {} }
  const contentWindow = {}
  contentWindow.top = contentWindow
  const contentCtx = vm.createContext({
    browser: { runtime: {}, storage: { onChanged: { addListener(fn) { storageListener = fn } } } },
    window: contentWindow,
    document: { documentElement: {}, readyState: 'complete', title: '', body: { innerText: '' }, querySelectorAll() { return [anchor] }, addEventListener() {} },
    location: { href: 'https://example.com/', protocol: 'https:', replace() {} },
    history: { length: 1, back() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    URL, setTimeout: () => 1, clearTimeout() {}
  })
  vm.runInContext(readFileSync(resolve(root, 'Shared (Extension)/Resources/content-script.js'), 'utf8'), contentCtx, { filename: 'content-script.js' })

  let modelState = compiledLink.init(linkParams)
  for (let step = 0; step < 15; step++) {
    const op = LINK_OPS[rand(LINK_OPS.length)]
    modelState = compiledLink.step(linkParams, modelState, linkRewriteRule.encodeInput({ op }))
    const decoded = linkRewriteRule.decode(modelState)
    if (op === 'scanMatched' && anchor.href === 'https://www.reddit.com/r/privacy') {
      contentCtx.rewriteAnchorHref(anchor, 'https://www.reddit.com/r/privacy', 'https://safereddit.com/r/privacy')
    } else if (op === 'rescanMutation') {
      await contentCtx.rewriteRedirectableLinks()
    } else if (op === 'diagOnlyChange') {
      storageListener?.({
        freedirectState: {
          oldValue: { globalEnabled: true, exclusions: [], services: { reddit: { enabled: true, frontend: 'redlib', instance: 'https://safereddit.com' } }, diagnostics: { lastRuleCount: 1 } },
          newValue: { globalEnabled: true, exclusions: [], services: { reddit: { enabled: true, frontend: 'redlib', instance: 'https://safereddit.com' } }, diagnostics: { lastRuleCount: 2 } }
        }
      }, 'local')
    } else if (op === 'configChange') {
      storageListener?.({
        freedirectState: {
          oldValue: { globalEnabled: true, exclusions: [], services: { reddit: { enabled: true, frontend: 'redlib', instance: 'https://safereddit.com' } } },
          newValue: { globalEnabled: false, exclusions: [], services: { reddit: { enabled: true, frontend: 'redlib', instance: 'https://safereddit.com' } } }
        }
      }, 'local')
    }
    const actualRewritten = anchor.href === 'https://safereddit.com/r/privacy'
    const actualOriginalPreserved = actualRewritten
      ? anchor.dataset.freedirectOriginal === 'https://www.reddit.com/r/privacy'
      : anchor.href === 'https://www.reddit.com/r/privacy'
    assert.deepEqual({ rewritten: actualRewritten, originalPreserved: actualOriginalPreserved }, decoded, `linkRewrite diverged at trace=${trace} step=${step} op=${op}`)
    linkSteps++
  }
}

console.log(`gdp-wired proofs ok: ${stats.proven} laws proven & kernel-checked, ${stats.mutations} mutants refused, ${stats.concrete} builder cross-checks, shipping code verified (${urlChecks} url + ${healthChecks} health + ${syncSteps} sync + ${liftSteps} dnr + ${linkSteps} link steps)`)
