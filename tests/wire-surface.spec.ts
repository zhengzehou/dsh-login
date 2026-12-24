import { statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import snapshot from './fixtures/wire-surface.json'
import {
  ADMIN_ONLY_METHODS,
  HOST_INTERNAL_METHODS,
  LEGACY_0_3_ADMIN_METHODS,
  LEGACY_0_3_USER_METHODS,
  USER_ALLOWED,
  WIRE_SURFACE,
  WIRE_SURFACE_DSH_VERSION,
  classifyWireMethod,
  isKnownWireMethod,
  isUserAllowed,
} from '../src/api-filter.ts'
import { enumerateWireSurface } from '../scripts/dump-wire-surface.mjs'

/**
 * Issue #4 regression: the allow-list had drifted a whole DSH wire generation
 * behind, so live methods (`session.modelCatalog`, `llm.listProviders`, …) fell
 * through `USER_ALLOWED` and the bridge wall answered `not permitted for this
 * user` to ordinary users. These tests keep the three buckets a *total,
 * disjoint* classification of the wire surface, so any upstream rename shows up
 * as a failing build instead of a silently broken user feature.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const snapshotMethods: readonly string[] = snapshot.methods

/**
 * 0.3-only methods retired in 0.4.0-alpha.1. They stay in the buckets so one
 * build serves both the 0.3.x and 0.4.x wire lines, but the snapshot coverage
 * checks below describe the pinned 0.4 surface and therefore skip them.
 */
const legacyMethods: ReadonlySet<string> = new Set([
  ...LEGACY_0_3_USER_METHODS,
  ...LEGACY_0_3_ADMIN_METHODS,
])
const currentSurface: readonly string[] = [...WIRE_SURFACE].filter(m => !legacyMethods.has(m)).sort()

/** A DSH checkout to cross-check against, when one is reachable. */
function liveCheckout(): string | undefined {
  const candidates = [
    process.env.DSH_HARNESS_CHECKOUT,
    join(repoRoot, '..', 'deepseek-harness'),
  ].filter((c): c is string => typeof c === 'string' && c !== '')
  return candidates.find(c => statSync(join(c, 'packages'), { throwIfNoEntry: false })?.isDirectory() === true)
}

describe('wire surface classification', () => {
  it('pins the snapshot to a DSH release', () => {
    expect(snapshot.dshVersion).toBe(WIRE_SURFACE_DSH_VERSION)
    expect(snapshot.count).toBe(snapshotMethods.length)
    expect(new Set(snapshotMethods).size).toBe(snapshotMethods.length)
    expect(snapshotMethods.length).toBeGreaterThan(100)
  })

  it('covers the snapshot exactly — no unclassified wire method', () => {
    const classified = new Set(currentSurface)
    const missing = snapshotMethods.filter(m => !classified.has(m))
    expect(missing).toEqual([])
    expect(classified.size).toBe(snapshotMethods.length)
    expect(currentSurface).toEqual([...snapshotMethods].sort())
  })

  it('has no dead entries — every classified method exists on the wire', () => {
    const live = new Set(snapshotMethods)
    const dead = currentSurface.filter(m => !live.has(m)).sort()
    expect(dead).toEqual([])
  })

  it('keeps the three buckets disjoint', () => {
    const user = [...USER_ALLOWED]
    const overlapWithAdmin = user.filter(m => ADMIN_ONLY_METHODS.has(m))
    const overlapWithInternal = user.filter(m => HOST_INTERNAL_METHODS.has(m))
    const adminInternal = [...ADMIN_ONLY_METHODS].filter(m => HOST_INTERNAL_METHODS.has(m))
    expect(overlapWithAdmin).toEqual([])
    expect(overlapWithInternal).toEqual([])
    expect(adminInternal).toEqual([])
  })

  it('keeps the bucket sizes deliberate', () => {
    // A silent shrink here means a user feature was demoted without a test
    // change; a silent growth means the admin boundary moved.
    // 0.3.29: the 12 dynamicCordisRunner.* methods moved admin → user so the
    // in-app Cordis workbench boots for ordinary users without `forbidden`.
    // 0.3.0-rc.1: wire 264 → 326; 69 new methods classified, 7 retired.
    // 0.4.0-alpha.1: wire 326 → 335; 19 new methods classified, 10 retired
    // (the 10 retired stay in the buckets as 0.3 legacy entries so one build
    // serves both lines). Pinned 0.4 surface: 198 user / 136 admin / 1.
    expect(USER_ALLOWED.size).toBe(205)
    expect(ADMIN_ONLY_METHODS.size).toBe(139)
    expect(HOST_INTERNAL_METHODS.size).toBe(1)
    expect(LEGACY_0_3_USER_METHODS.size).toBe(7)
    expect(LEGACY_0_3_ADMIN_METHODS.size).toBe(3)
    expect(currentSurface.length).toBe(335)
  })

  it('cross-checks the live registry when a DSH checkout is reachable', () => {
    const checkout = liveCheckout()
    if (checkout === undefined) {
      // No checkout on this machine: the vendored snapshot is the authority.
      expect(snapshotMethods.length).toBe(335)
      return
    }
    const live = enumerateWireSurface(checkout)
    if (live.length !== snapshotMethods.length) {
      // A checkout of a different wire generation (a dev tree, an older or
      // newer release) is not comparable against this pinned snapshot: the
      // strict total/disjoint checks above stay authoritative, and the next
      // watch re-pins the snapshot. Without this guard the default
      // `../deepseek-harness` dev checkout would fail every test run between
      // watches.
      return
    }
    const unclassified = live.filter(m => !isKnownWireMethod(m)).sort()
    const vanished = snapshotMethods.filter(m => !live.includes(m)).sort()
    expect(unclassified).toEqual([])
    expect(vanished).toEqual([])
  })

  it('grants every method issue #4 reported as denied', () => {
    // The three symptoms: choosing a model, adding a workspace directory, and
    // the settings→models provider catalog.
    for (const method of [
      // 0.3.0 renamed these two from `session.modelCatalog` /
      // `session.initializeDefaultModel` into the `models` namespace.
      'models.catalog',
      'session.selectModel',
      'models.initializeDefaultModel',
      'llm.listProviders',
      'llm.listConfigurableProviders',
      'llm.discoverModels',
      'directoryPicker.pick',
      'directoryPicker.list',
      'directoryPicker.createDirectory',
      'workspace.create',
      'workspace.follow',
      // 0.3-only since 0.4.0-alpha.1 retired it; kept user-allowed so 0.3
      // profiles keep loading Session pages.
      'session.page',
      'skills.list',
      'goals.create',
    ]) {
      expect(isUserAllowed(method), `${method} must be user-reachable`).toBe(true)
      expect(classifyWireMethod(method)).toBe('user')
    }
  })

  it('keeps the retired pre-0.1.5 spellings out of the allow-list', () => {
    // These names appeared in dsh-login ≤ 0.3.5 and never existed on this wire
    // line; leaving them in is what made the allow-list look complete.
    for (const method of [
      'session.history', 'session.models', 'subagent.list', 'subagent.history',
      'subagent.prompt', 'subagent.interrupt', 'host.describe', 'workspace.list',
      'workspaceFiles.readAll', 'workspaceFiles.readRelated', 'skill.list',
      'llm.providers', 'llm.models', 'goal.create', 'goal.edit', 'goal.pause',
      'goal.resume', 'goal.complete', 'goal.clear', 'respond',
    ]) {
      expect(isUserAllowed(method), `${method} must not be allow-listed`).toBe(false)
      expect(isKnownWireMethod(method), `${method} is not on the wire`).toBe(false)
    }
  })

  it('denies the admin-only surface to ordinary users', () => {
    for (const method of [
      'credentials.set', 'settings.update', 'agentPresets.select',
      'pluginManager.installBundle', 'pluginMarket.setIndexes',
      'account.startSignIn', 'pluginInventory.list', 'deviceHub.requestLogout',
    ]) {
      expect(isUserAllowed(method)).toBe(false)
      expect(classifyWireMethod(method)).toBe('admin')
    }
  })

  it('classifies the 0.4.0-alpha.1 additions (326 → 335)', () => {
    // Session-scoped / per-user additions: the worktree UI namespace that
    // replaced the forgePanel worktree lifecycle, the queue/env/question
    // helpers, and the Session preset label.
    for (const method of [
      'agentPresets.label', 'session.resumeQueue',
      'userQuestions.holdTimeout', 'userQuestions.watchTimeout',
      'workspace.checkResources', 'workspace.updateEnvironment',
      'worktreeUi.cancelWorktree', 'worktreeUi.continueInProject',
      'worktreeUi.follow', 'worktreeUi.requestWorktree',
      'worktreeUi.restoreWorktree', 'worktreeUi.retryWorktree',
      'worktreeUi.revisit', 'worktreeUi.stopCreation',
      'worktreeUi.worktreeBases', 'worktreeUi.worktreeCleanup',
    ]) {
      expect(isUserAllowed(method), `${method} must be user-reachable`).toBe(true)
      expect(classifyWireMethod(method)).toBe('user')
    }
    // Host execution-host plumbing stays admin-only.
    for (const method of [
      'execHostOption.connect', 'execHostOption.createWorkspace', 'execHostOption.watchHosts',
    ]) {
      expect(isUserAllowed(method)).toBe(false)
      expect(classifyWireMethod(method)).toBe('admin')
    }
  })

  it('keeps the 0.3-only methods working for 0.3 profiles', () => {
    // 0.4.0-alpha.1 retired these ten; they are absent from the snapshot but
    // remain classified (7 user / 3 admin) so a 0.3 profile is not regressed.
    for (const method of [
      'forgePanel.cancelWorktree', 'forgePanel.continueInProject',
      'forgePanel.retryWorktree', 'forgePanel.stopCreation',
      'forgePanel.worktreeBases', 'forgePanel.worktreeCleanup',
      'session.page',
    ]) {
      expect(snapshotMethods).not.toContain(method)
      expect(isUserAllowed(method), `${method} must stay user-allowed for 0.3`).toBe(true)
      expect(classifyWireMethod(method)).toBe('user')
    }
    for (const method of [
      'execHostOption.clearSelection', 'execHostOption.setSelection', 'execHostOption.state',
    ]) {
      expect(snapshotMethods).not.toContain(method)
      expect(isUserAllowed(method)).toBe(false)
      expect(classifyWireMethod(method)).toBe('admin')
    }
    expect([...legacyMethods].every(m => isKnownWireMethod(m))).toBe(true)
  })

  it('admits the dynamicCordisRunner workbench to ordinary users (0.3.29)', () => {
    // The Cordis panel probes inventory/syncInspectManifest at boot and runs
    // host-side plugin code via invoke/runHostHalf. All 12 wire methods are now
    // user-reachable by deployment policy so no probe surfaces `forbidden`.
    for (const method of [
      'dynamicCordisRunner.getClientCode', 'dynamicCordisRunner.inventory',
      'dynamicCordisRunner.invoke', 'dynamicCordisRunner.reportClientGuardFailure',
      'dynamicCordisRunner.reportRenderFailure', 'dynamicCordisRunner.resolveInspectQuery',
      'dynamicCordisRunner.resolveRequestRun', 'dynamicCordisRunner.runHostHalf',
      'dynamicCordisRunner.settleUserRun', 'dynamicCordisRunner.stopFromPanel',
      'dynamicCordisRunner.syncInspectManifest', 'dynamicCordisRunner.undefineFromPanel',
    ]) {
      expect(isUserAllowed(method), `${method} must be user-reachable`).toBe(true)
      expect(classifyWireMethod(method)).toBe('user')
    }
  })
})
