import assert from 'node:assert/strict'
import {
  bool, nat, oneOf, fun, rule, when, yes, no,
  proveDecision, proveSteps, crossCheckDecision
} from 'gdp-wired'

export const decisions = {}
export const rules = {}

let proven = 0
let mutations = 0
let concrete = 0
let seed = 0x46524545
const draw = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0, Math.floor(seed / 2 ** 32 * n))

function assertVerdict(v, count = 1) {
  assert.equal(v.proven, true, JSON.stringify(v))
  assert.equal(v.checked, true, JSON.stringify(v))
  proven += count
}

function assertCrossCheck(v) {
  assert.equal(v.failure, undefined, JSON.stringify(v))
  assert.ok(v.checked > 0, JSON.stringify(v))
  concrete += v.checked
}

function defineDecision(name, inputs, outputs, laws, broken) {
  const model = fun(name).inputs(inputs).returns(outputs)
  const claims = laws(model)
  for (const claim of claims) {
    assertVerdict(proveDecision(claim))
    assertCrossCheck(crossCheckDecision(claim, { rand: draw }))
  }
  [].concat(broken).forEach((breaks, i) => {
    const mutant = fun(name).inputs(inputs).returns(e => ({ ...outputs(e), ...breaks(e) }))
    const refusal = proveDecision(laws(mutant)[i])
    assert.equal(refusal.proven, false, `${name} mutant ${i} escaped`)
    assert.equal(refusal.stuck, 'sat', JSON.stringify(refusal))
    mutations++
  })
  decisions[name] = model
  return model
}

const booleans = (...names) => Object.fromEntries(names.map(k => [k, bool]))

// 1. URL Routing & Diagnosis Policy (background.js: decideUrlRoute)
// action: 0=none, 1=allow, 2=redirect, 3=reverse-own, 4=reverse-external
// reason: 0=invalid-url, 1=excluded, 2=bypassed, 3=disabled, 4=matched, 5=frontend, 6=external-redirect, 7=no-match
const URL_ROUTE_INPUTS = booleans(
  'validUrl', 'matchesOriginal', 'excluded', 'bypassed',
  'globalEnabled', 'serviceEnabled', 'templateMatched',
  'knownFrontend', 'freedirectWouldSend'
)

function urlRouteOutputs(e, broken = '') {
  const orig = e.validUrl.and(e.matchesOriginal)
  const exc = broken === 'ignoreExclusion' ? no : e.excluded
  const byp = broken === 'ignoreBypass' ? no : e.bypassed
  const glob = broken === 'ignoreGlobal' ? yes : e.globalEnabled
  const doRedirect = orig.and(exc.not(), byp.not(), glob, e.serviceEnabled, e.templateMatched)
  const isFrontend = e.validUrl.and(e.matchesOriginal.not(), e.knownFrontend)
  const isOwnFrontend = broken === 'externalAsOwn' ? isFrontend : isFrontend.and(e.freedirectWouldSend)
  const isExternalFrontend = isFrontend.and(isOwnFrontend.not())

  const action = when(e.validUrl.not(), 0,
    when(orig,
      when(exc.or(byp), 1, when(doRedirect, 2, 0)),
      when(isOwnFrontend, 3, when(isExternalFrontend, 4, 0))
    ))
  const reason = when(e.validUrl.not(), 0,
    when(orig,
      when(exc, 1, when(byp, 2, when(glob.not(), 3, when(e.serviceEnabled.and(e.templateMatched), 4, 7)))),
      when(isOwnFrontend, 5, when(isExternalFrontend, 6, 7))
    ))
  return { action, reason }
}

export const urlDecision = defineDecision(
  'urlDecision',
  URL_ROUTE_INPUTS,
  e => urlRouteOutputs(e),
  m => [
    m.law('excluded original URLs never redirect and report excluded',
      e => e.validUrl.and(e.matchesOriginal, e.excluded),
      o => o.action.eq(1).and(o.reason.eq(1))),
    m.law('bypassed original URLs never redirect',
      e => e.validUrl.and(e.matchesOriginal, e.excluded.not(), e.bypassed),
      o => o.action.eq(1).and(o.reason.eq(2))),
    m.law('global pause stops all redirects',
      e => e.globalEnabled.not(),
      o => o.action.eq(2).not()),
    m.law('unowned known frontends report external-redirect',
      e => e.validUrl.and(e.matchesOriginal.not(), e.knownFrontend, e.freedirectWouldSend.not()),
      o => o.action.eq(4).and(o.reason.eq(6))),
    m.law('invalid URLs produce no action',
      e => e.validUrl.not(),
      o => o.action.eq(0).and(o.reason.eq(0))),
    m.law('disabled services never redirect',
      e => e.serviceEnabled.not(),
      o => o.action.eq(2).not()),
    m.law('enabled unexcluded unbypassed matching URLs redirect',
      e => e.validUrl.and(e.matchesOriginal, e.excluded.not(), e.bypassed.not(), e.globalEnabled, e.serviceEnabled, e.templateMatched),
      o => o.action.eq(2).and(o.reason.eq(4)))
  ],
  [
    e => urlRouteOutputs(e, 'ignoreExclusion'),
    e => urlRouteOutputs(e, 'ignoreBypass'),
    e => urlRouteOutputs(e, 'ignoreGlobal'),
    e => urlRouteOutputs(e, 'externalAsOwn')
  ]
)

// 2. Instance Health Policy (background.js: isHealthyResponse)
export const healthDecision = defineDecision(
  'healthDecision',
  booleans('opaque', 'statusOk', 'bodyError'),
  ({ opaque, statusOk, bodyError }) => ({
    healthy: opaque.or(statusOk.and(bodyError.not()))
  }),
  m => [
    m.law('non-opaque error HTTP statuses (404/410/429/5xx) are never healthy',
      ({ opaque, statusOk }) => opaque.not().and(statusOk.not()),
      o => o.healthy.not()),
    m.law('non-opaque soft-404 or error-body pages are never healthy',
      ({ opaque, bodyError }) => opaque.not().and(bodyError),
      o => o.healthy.not()),
    m.law('clean 2xx responses are healthy',
      ({ statusOk, bodyError }) => statusOk.and(bodyError.not()),
      o => o.healthy),
    m.law('opaque responses are treated as reachable',
      ({ opaque }) => opaque,
      o => o.healthy)
  ],
  [
    ({ opaque, statusOk }) => ({ healthy: opaque.or(statusOk.not()) }),
    ({ opaque, statusOk }) => ({ healthy: opaque.or(statusOk) })
  ]
)

// 3. iCloud Sync State Machine (background.js: syncStep)
// action: 0=none, 1=schedulePush, 2=push, 3=importCloud
export const SYNC_OPS = [
  'localEdit', 'disable', 'enableEmpty', 'enableSame', 'enableDiff',
  'pushOk', 'pushChanged', 'pushFail',
  'pullEmpty', 'pullSame', 'pullUnchanged', 'pullNew', 'pullNewRaced',
  'resolveLocalOk', 'resolveLocalFail', 'resolveCloudOk',
  'removeOk', 'removeFail'
]

const syncBase = rule('icloud sync')
  .inputs({ op: oneOf(...SYNC_OPS) })
  .state({
    enabled: bool.from(true),
    dirty: bool.from(false),
    conflict: bool.from(false),
    cloudPresent: bool.from(false),
    action: oneOf('none', 'schedulePush', 'push', 'importCloud').from('none')
  })

function syncModelStep(e, broken = '') {
  const { op, enabled, dirty, conflict, cloudPresent, action } = e
  const active = enabled.and(conflict.not())

  const nextEnabled = when(op.is('disable'), no,
    when(op.is('enableEmpty').or(op.is('enableSame'), op.is('enableDiff')), yes, enabled))

  const nextDirty =
    when(op.is('localEdit'), when(enabled, yes, dirty),
    when(op.is('enableSame'), no,
    when(op.is('pushOk'), when(active, no, dirty),
    when(op.is('pushChanged'), when(active, broken === 'dropRaceEdit' ? no : yes, dirty),
    when(op.is('pushFail'), when(active, yes, dirty),
    when(op.is('pullSame'), when(active, no, dirty),
    when(op.is('pullNew'), when(active, when(dirty, broken === 'clobberDirty' ? no : dirty, no), dirty),
    when(op.is('pullNewRaced'), when(active, yes, dirty),
    when(op.is('resolveLocalOk').or(op.is('resolveCloudOk')), when(conflict, no, dirty),
    when(op.is('removeOk'), no, dirty))))))))))

  const nextConflict =
    when(op.is('disable'), no,
    when(op.is('enableEmpty').or(op.is('enableSame')), no,
    when(op.is('enableDiff'), broken === 'skipEnableConflict' ? no : yes,
    when(op.is('pullNew'), when(active, when(dirty, broken === 'clobberDirty' ? no : yes, no), conflict),
    when(op.is('pullNewRaced'), when(active, yes, conflict),
    when(op.is('resolveLocalOk').or(op.is('resolveCloudOk')), no,
    when(op.is('resolveLocalFail'), when(conflict, broken === 'dropConflictOnFail' ? no : yes, conflict),
    when(op.is('removeOk'), no, conflict))))))))

  const nextCloud =
    when(op.is('enableEmpty').or(op.is('removeOk')), no,
    when(op.is('pullEmpty'), when(active, no, cloudPresent),
    when(op.is('enableSame').or(op.is('enableDiff')), yes,
    when(op.is('pushOk').or(op.is('pushChanged')), when(active, yes, cloudPresent),
    when(op.is('pullSame').or(op.is('pullUnchanged'), op.is('pullNew'), op.is('pullNewRaced')), when(active, yes, cloudPresent),
    when(op.is('resolveLocalOk').or(op.is('resolveCloudOk')), when(conflict, yes, cloudPresent), cloudPresent))))))

  const nextAction =
    when(op.is('localEdit'), when(active, action.of('schedulePush'), action.of('none')),
    when(op.is('enableEmpty'), action.of('push'),
    when(op.is('pushChanged').or(op.is('pushFail')), when(active, action.of('schedulePush'), action.of('none')),
    when(op.is('pullEmpty').or(op.is('pullUnchanged')), when(active.and(dirty), action.of('push'), action.of('none')),
    when(op.is('pullNew'), when(active.and(dirty.not()), action.of('importCloud'), when(active.and(dirty), broken === 'clobberDirty' ? action.of('importCloud') : action.of('none'), action.of('none'))),
    when(op.is('resolveCloudOk'), when(conflict, action.of('importCloud'), action.of('none')),
    action.of('none')))))))

  return { enabled: nextEnabled, dirty: nextDirty, conflict: nextConflict, cloudPresent: nextCloud, action: nextAction }
}

export const syncMachine = syncBase.step(e => syncModelStep(e))
const syncInvariants = [
  syncMachine.law('disabled sync never holds a pending conflict', ({ enabled, conflict }) => enabled.not().implies(conflict.not()))
]
const syncStepLaws = [
  syncMachine.stepLaw('pulling new cloud state while dirty raises conflict and never imports over local edits',
    (_, a) => a.conflict.and(a.dirty, a.action.is('importCloud').not()),
    e => e.op.is('pullNew').and(e.enabled, e.conflict.not(), e.dirty)),
  syncMachine.stepLaw('raced push preserves dirty and reschedules push',
    (_, a) => a.dirty.and(a.action.is('schedulePush')),
    e => e.op.is('pushChanged').and(e.enabled, e.conflict.not())),
  syncMachine.stepLaw('failed local conflict resolution keeps conflict retryable',
    (_, a) => a.conflict,
    e => e.op.is('resolveLocalFail').and(e.conflict)),
  syncMachine.stepLaw('enabling sync with divergent cloud raises conflict',
    (_, a) => a.enabled.and(a.conflict),
    e => e.op.is('enableDiff')),
  syncMachine.stepLaw('local edit while enabled marks state dirty',
    (_, a) => a.dirty,
    e => e.op.is('localEdit').and(e.enabled)),
  syncMachine.stepLaw('failed cloud removal preserves conflict and cloud presence',
    (b, a) => a.conflict.iff(b.conflict).and(a.cloudPresent.iff(b.cloudPresent)),
    e => e.op.is('removeFail')),
  syncMachine.stepLaw('resolving conflict toward cloud imports and clears conflict and dirty',
    (_, a) => a.conflict.not().and(a.dirty.not(), a.action.is('importCloud')),
    e => e.op.is('resolveCloudOk').and(e.conflict))
]
rules.syncMachine = syncMachine

// 4. DNR Temporary Lift & Restore State Machine (background.js: shouldRestoreLiftedRules)
export const LIFT_OPS = ['lift', 'restore', 'rebuild']
const liftBase = rule('dnr lift restore')
  .inputs({ op: oneOf(...LIFT_OPS) })
  .state({
    generation: 0,
    lifted: bool.from(false),
    liftedGen: 0,
    wroteStale: bool.from(false)
  })

function liftStep({ op, generation, lifted, liftedGen }, broken = '') {
  const canRestore = lifted.and(broken === 'ignoreGen' ? yes : liftedGen.eq(generation))
  const isStaleRestore = op.is('restore').and(lifted, liftedGen.lt(generation), canRestore)
  return {
    generation: when(op.is('rebuild'), generation.plus(1), generation),
    lifted: when(op.is('lift'), yes, when(op.is('restore'), no, lifted)),
    liftedGen: when(op.is('lift'), generation, liftedGen),
    wroteStale: isStaleRestore
  }
}

export const liftRestoreRule = liftBase.step(e => liftStep(e))
const liftInvariants = [
  liftRestoreRule.law('lifted generation never exceeds current generation', ({ lifted, liftedGen, generation }) => lifted.implies(liftedGen.atMost(generation))),
  liftRestoreRule.law('stale lifted rules are never restored after a rebuild', ({ wroteStale }) => wroteStale.not())
]
const liftStepLaws = [
  liftRestoreRule.stepLaw('restore always clears lifted state', (_, a) => a.lifted.not(), e => e.op.is('restore')),
  liftRestoreRule.stepLaw('lift records current generation', (b, a) => a.lifted.and(a.liftedGen.eq(b.generation)), e => e.op.is('lift'))
]
rules.liftRestoreRule = liftRestoreRule

// 5. Content-script Link Rewrite State Machine (content-script.js)
export const LINK_OPS = ['scanMatched', 'rescanMutation', 'diagOnlyChange', 'configChange']
const linkBase = rule('content link rewrite')
  .inputs({ op: oneOf(...LINK_OPS) })
  .state({
    rewritten: bool.from(false),
    originalPreserved: bool.from(true)
  })

function linkStep({ op, rewritten, originalPreserved }, broken = '') {
  return {
    rewritten: when(op.is('scanMatched'), yes,
      when(op.is('configChange'), no,
      when(op.is('diagOnlyChange'), broken === 'resetOnDiag' ? no : rewritten, rewritten))),
    originalPreserved: when(op.is('rescanMutation').and(rewritten), broken === 'clobberOriginal' ? no : originalPreserved,
      when(op.is('configChange'), yes, originalPreserved))
  }
}

export const linkRewriteRule = linkBase.step(e => linkStep(e))
const linkInvariants = [
  linkRewriteRule.law('original anchor URL is always preserved', ({ originalPreserved }) => originalPreserved)
]
const linkStepLaws = [
  linkRewriteRule.stepLaw('diagnostics-only state changes keep rewritten links intact', (b, a) => a.rewritten.iff(b.rewritten), e => e.op.is('diagOnlyChange')),
  linkRewriteRule.stepLaw('config state changes reset rewritten links', (_, a) => a.rewritten.not(), e => e.op.is('configChange'))
]
rules.linkRewriteRule = linkRewriteRule

export function verifyAllProofs() {
  // Verify syncMachine + mutants
  assertVerdict(proveSteps(syncMachine, syncInvariants, syncStepLaws), syncInvariants.length + syncStepLaws.length)
  assertCrossCheck(syncMachine.crossCheck(syncInvariants, syncStepLaws, { rand: draw }))
  const syncMutants = [
    ['clobberDirty', 0],
    ['dropRaceEdit', 1],
    ['dropConflictOnFail', 2],
    ['skipEnableConflict', 3]
  ]
  for (const [mut, lawIdx] of syncMutants) {
    const m = syncBase.step(e => syncModelStep(e, mut))
    const r = proveSteps(m, syncInvariants, [syncStepLaws[lawIdx]])
    assert.equal(r.proven, false, `syncMachine mutant ${mut} escaped`)
    mutations++
  }

  // Verify liftRestoreRule + mutant
  assertVerdict(proveSteps(liftRestoreRule, liftInvariants, liftStepLaws), liftInvariants.length + liftStepLaws.length)
  assertCrossCheck(liftRestoreRule.crossCheck(liftInvariants, liftStepLaws, { rand: draw }))
  const brokenLift = liftBase.step(e => liftStep(e, 'ignoreGen'))
  assert.equal(proveSteps(brokenLift, liftInvariants, liftStepLaws).proven, false, 'liftRestore mutant escaped')
  mutations++

  // Verify linkRewriteRule + mutants
  assertVerdict(proveSteps(linkRewriteRule, linkInvariants, linkStepLaws), linkInvariants.length + linkStepLaws.length)
  assertCrossCheck(linkRewriteRule.crossCheck(linkInvariants, linkStepLaws, { rand: draw }))
  for (const mut of ['clobberOriginal', 'resetOnDiag']) {
    const m = linkBase.step(e => linkStep(e, mut))
    assert.equal(proveSteps(m, linkInvariants, linkStepLaws).proven, false, `linkRewrite mutant ${mut} escaped`)
    mutations++
  }

  return { proven, mutations, concrete }
}
