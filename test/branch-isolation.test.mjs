/**
 * R21 分支并行隔离（验收 F）。
 *
 * 场景：同一项目里主线已走过四个阶段，从「阶段二」分出一条分支，两边各自新增一个「阶段四」。
 * 断言：
 *   1. 分支内新增/归纳阶段不改动主线任何阶段的 id/标题/总结/状态/问题/下一步（字节级）；
 *   2. 反过来也一样；
 *   3. 两条线的阶段编号、当前阶段、未解决计数、推断计数、下一步、候选各自独立；
 *   4. 产物清理按分支限定，另一条分支的 artifacts 记录不被改写。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'pj-branch-'))
process.env.HOME = home
process.env.DSH_PROJECT_JOURNAL_NO_OPEN = '1'

const now = '2026-06-01T00:00:00.000Z'
const problem = (id, statement, quote, status = 'open') => ({ id, statement, quote, confidence: 'evidenced', resolution: '', status, at: now, sessionId: 's-main' })

const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    p1: {
      id: 'p1',
      title: '隔离项目',
      path: '/tmp/pj-branch-p1',
      order: 0,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [
        { id: 'main', title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null },
        { id: 'b1', title: '平行线', fromPhaseId: 'ph2', fromSeq: 2, status: 'active', createdAt: now, note: '', seedSessionId: null },
      ],
      phases: [
        { id: 'ph1', seq: 1, branchId: 'main', title: '阶段一', summary: '一', status: 'done', startedAt: '2026-05-01T00:00:00.000Z', endedAt: '2026-05-01T01:00:00.000Z', sessions: ['s-main'], artifacts: ['a.md'], manual: false, nextSteps: ['收尾一'], problems: [], sourceSessionId: 's-main', sourceSeq: 1 },
        { id: 'ph2', seq: 2, branchId: 'main', title: '阶段二', summary: '二', status: 'done', startedAt: '2026-05-02T00:00:00.000Z', endedAt: '2026-05-02T01:00:00.000Z', sessions: ['s-main'], artifacts: [], manual: false, nextSteps: [], problems: [problem('pb1', '主线未解决甲', '甲')], sourceSessionId: 's-main', sourceSeq: 2 },
        { id: 'ph3', seq: 3, branchId: 'main', title: '阶段三', summary: '三', status: 'done', startedAt: '2026-05-03T00:00:00.000Z', endedAt: '2026-05-03T01:00:00.000Z', sessions: ['s-main'], artifacts: [], manual: false, nextSteps: ['收尾三'], problems: [], sourceSessionId: 's-main', sourceSeq: 3 },
        { id: 'ph4', seq: 4, branchId: 'main', title: '阶段四', summary: '四', status: 'active', startedAt: '2026-05-04T00:00:00.000Z', endedAt: null, sessions: ['s-main'], artifacts: [], manual: false, nextSteps: [], problems: [problem('pb2', '主线未解决乙', '乙')], sourceSessionId: 's-main', sourceSeq: 4 },
        { id: 'pb1', seq: 1, branchId: 'b1', title: '分支阶段一', summary: '分支一', status: 'done', startedAt: '2026-05-05T00:00:00.000Z', endedAt: '2026-05-05T01:00:00.000Z', sessions: ['s-branch'], artifacts: ['b.md'], manual: false, nextSteps: [], problems: [], sourceSessionId: 's-branch', sourceSeq: 1 },
        { id: 'pb2', seq: 2, branchId: 'b1', title: '分支阶段二', summary: '分支二', status: 'active', startedAt: '2026-05-06T00:00:00.000Z', endedAt: null, sessions: ['s-branch'], artifacts: [], manual: false, nextSteps: ['分支收尾'], problems: [problem('pb-b', '分支未解决丙', '丙'), { id: 'pb-c', statement: '分支推测丁', quote: '', confidence: 'inferred', resolution: '', status: 'open', at: now, sessionId: 's-branch' }], sourceSessionId: 's-branch', sourceSeq: 2 },
      ],
    },
  },
  sessions: {
    's-main': { sessionId: 's-main', projectId: 'p1', branchId: 'main', title: '主线会话', cwd: projectPathFor('p1'), createdAt: now, updatedAt: now, cursorSeq: 4, lastSummarizedAt: now, state: 'done', attempts: 0, lastError: null, phaseIds: [] },
    's-branch': { sessionId: 's-branch', projectId: 'p1', branchId: 'b1', title: '分支会话', cwd: projectPathFor('p1'), createdAt: now, updatedAt: now, cursorSeq: 2, lastSummarizedAt: now, state: 'done', attempts: 0, lastError: null, phaseIds: [] },
  },
}

function projectPathFor() {
  return '/tmp/pj-branch-p1'
}

const DIR = join(home, '.dsh', 'project-journal')
mkdirSync(DIR, { recursive: true })
mkdirSync(join(DIR, 'backups'), { recursive: true })
writeFileSync(join(DIR, 'journal.json'), JSON.stringify(journal, null, 2))

const store = await import('../journal-store.js')

const readJournal = () => JSON.parse(readFileSync(join(DIR, 'journal.json'), 'utf8'))
// 主线快照要忽略「读时补齐」的字段（migrate 会给老阶段补 redoOf:null 等），
// 只比较用户可见语义字段：id/标题/总结/状态/问题/下一步/时间/产物/会话。
const semantic = (phase) => JSON.stringify({
  id: phase.id,
  seq: phase.seq,
  title: phase.title,
  summary: phase.summary,
  status: phase.status,
  startedAt: phase.startedAt ?? null,
  endedAt: phase.endedAt ?? null,
  nextSteps: phase.nextSteps ?? [],
  problems: (phase.problems ?? []).map((problem) => ({ id: problem.id, statement: problem.statement, quote: problem.quote, resolution: problem.resolution, status: problem.status })),
  artifacts: phase.artifacts ?? [],
  sessions: phase.sessions ?? [],
})
const mainSnapshot = (project) => JSON.stringify(((project.phases ?? []).filter((phase) => (phase.branchId ?? 'main') === 'main')).map(semantic))
const branchSnapshot = (project, branchId) => JSON.stringify((project.phases ?? []).filter((phase) => phase.branchId === branchId))

test('R21 分支内归纳不碰主线：applySummary 只改本分支阶段', async () => {
  const state = store.emptyJournal()
  state.projects = readJournal().projects
  const project = state.projects.p1
  const beforeMain = mainSnapshot(project)
  const beforeBranch = JSON.parse(branchSnapshot(project, 'b1'))

  store.applySummary(state, {
    project,
    sessionId: 's-branch',
    sessionStart: '2026-05-06T00:00:00.000Z',
    userText: 'U: 分支这边继续做丙',
    parsed: { phases: [{ id: 'pb2', title: '分支阶段二', summary: '分支二改过', nextSteps: ['分支收尾改过'], problems: [{ statement: '分支新问题', quote: 'U: 分支这边继续做丙', status: 'open' }] }] },
    branchId: 'b1',
    meta: { model: 'm', provider: 'p' },
    source: { sessionId: 's-branch', seq: 7 },
  })

  assert.equal(mainSnapshot(project), beforeMain, '主线阶段必须字节级不变')
  const afterBranch = JSON.parse(branchSnapshot(project, 'b1'))
  const target = afterBranch.find((phase) => phase.id === 'pb2')
  assert.equal(target.summary, '分支二改过')
  assert.notEqual(JSON.stringify(afterBranch), JSON.stringify(beforeBranch), '分支自己的阶段应该被更新')
})

test('R21 主线内归纳不碰分支：反过来也一样', async () => {
  const state = store.emptyJournal()
  state.projects = readJournal().projects
  const project = state.projects.p1
  const beforeBranch = branchSnapshot(project, 'b1')
  store.applySummary(state, {
    project,
    sessionId: 's-main',
    sessionStart: '2026-05-04T00:00:00.000Z',
    userText: 'U: 主线继续',
    parsed: { phases: [{ id: 'ph4', title: '阶段四', summary: '四改过', problems: [{ statement: '主线新问题', quote: 'U: 主线继续', status: 'open' }] }] },
    branchId: 'main',
    meta: { model: 'm', provider: 'p' },
    source: { sessionId: 's-main', seq: 8 },
  })
  assert.equal(branchSnapshot(project, 'b1'), beforeBranch, '分支阶段必须字节级不变')
})

test('R21 计数按分支独立：open/openInferred/nextSteps/candidates 各自算', () => {
  const state = store.emptyJournal()
  state.projects = readJournal().projects
  const project = state.projects.p1
  const main = store.branchStats(project, 'main')
  const branch = store.branchStats(project, 'b1')
  assert.equal(main.open, 2, '主线两个有原话的未解决（pb1/pb2）')
  assert.equal(main.openInferred, 0)
  assert.equal(main.nextSteps, 2)
  assert.equal(branch.open, 1, '分支只有一个有原话的未解决（pb-b），推测那条不算 open')
  assert.equal(branch.openInferred, 1)
  assert.equal(branch.nextSteps, 1)
  const all = store.projectBranchStats(project)
  assert.deepEqual(Object.keys(all).sort(), ['b1', 'main'])
})

test('R21 阶段编号按分支各自从 1 数，互不影响', () => {
  const state = store.emptyJournal()
  state.projects = readJournal().projects
  const project = state.projects.p1
  store.resequence(project)
  const main = (project.phases ?? []).filter((phase) => (phase.branchId ?? 'main') === 'main').map((phase) => phase.seq)
  const branch = (project.phases ?? []).filter((phase) => phase.branchId === 'b1').map((phase) => phase.seq)
  assert.deepEqual(main, [1, 2, 3, 4])
  assert.deepEqual(branch, [1, 2])
})

// ---- 路由层 ----

const { apply } = await import('../index.js')
let route = null
const rows = new Map([['p1', { id: 'p1', path: '/tmp/pj-branch-p1', title: '隔离项目', sessionIds: ['s-main', 's-branch'] }]])
const storageDomain = {
  get(name) {
    return name === 'workspace' ? storageDomain : undefined
  },
  table() {
    return {
      get(id) { return rows.get(id) },
      update(id, fn) { const current = rows.get(id); if (current !== undefined) rows.set(id, fn(current)) },
      entries() { return rows.entries() },
    }
  },
  global: { get: () => ({ workspaceIds: ['p1'], archivedSessionIds: [] }) },
}
apply({
  webServer: { register(options) { route = options.resource; return () => {} } },
  effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
  on() { return () => {} },
  get(name) {
    if (name === 'storageDomain') return storageDomain
    return undefined
  },
  sessionQuery: {
    async listSessions() { return [] },
    async readTitle() { return null },
    async readSession() { return { events: [] } },
  },
  llm: { async listProviders() { return [] } },
})
assert.ok(typeof route === 'function')

const call = async (path) => {
  const response = await route(new Request(`http://127.0.0.1:1/x-journal${path}`))
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, text, json }
}

test('R21 /api/state 每条分支都带自己的 counts，当前分支另有 activeBranchStats', async () => {
  const res = await call('/api/state')
  assert.equal(res.status, 200, res.text)
  const project = res.json.projects.find((item) => item.id === 'p1')
  const main = project.branches.find((item) => item.id === 'main')
  const branch = project.branches.find((item) => item.id === 'b1')
  assert.equal(main.counts.open, 2)
  assert.equal(branch.counts.open, 1)
  assert.equal(branch.counts.openInferred, 1)
  assert.equal(main.counts.currentPhaseId, 'ph4')
  assert.equal(branch.counts.currentPhaseId, 'pb2')
  assert.equal(project.activeBranchStats.branchId, 'main')
})

test('R21 分支内新增阶段不改主线：createPhase 只写自己那条线', async () => {
  const before = readJournal()
  const beforeMain = JSON.stringify(before.projects.p1.phases.filter((phase) => (phase.branchId ?? 'main') === 'main').map(semantic))
  const res = await call(`/api/phase/create?projectId=p1&branchId=b1&title=${encodeURIComponent('分支阶段性新增')}`)
  assert.equal(res.status, 200, res.text)
  const after = readJournal()
  const afterMain = JSON.stringify(after.projects.p1.phases.filter((phase) => (phase.branchId ?? 'main') === 'main').map(semantic))
  // 主线阶段的 active 状态/标题/总结等一个字都不能变；只有 seq 之外无变化。
  assert.equal(afterMain, beforeMain, '分支新增阶段不允许改动主线任何阶段')
  const branchPhases = after.projects.p1.phases.filter((phase) => phase.branchId === 'b1')
  assert.equal(branchPhases.length, 3)
  assert.equal(branchPhases.slice(-1)[0].seq, 3)
})

test('R21 产物清理按分支限定：另一条分支的 artifacts 记录不被改写', async () => {
  const before = readJournal()
  const branchArtifacts = JSON.stringify(before.projects.p1.phases.filter((phase) => phase.branchId === 'b1').map((phase) => phase.artifacts))
  const res = await call('/api/artifact/prune?projectId=p1&branchId=main&confirm=1')
  assert.equal(res.status, 200, res.text)
  const after = readJournal()
  const afterBranchArtifacts = JSON.stringify(after.projects.p1.phases.filter((phase) => phase.branchId === 'b1').map((phase) => phase.artifacts))
  assert.equal(afterBranchArtifacts, branchArtifacts, '清理主线时不能碰分支的产物记录')
})

test('R21 产物清理的分支不存在时给结构化 404', async () => {
  const res = await call('/api/artifact/prune?projectId=p1&branchId=nope')
  assert.equal(res.status, 404)
  assert.equal(res.json.error, 'branch-missing')
})

test('R21 /api/branch/diff 是唯一显式跨分支读取点，两边阶段都给', async () => {
  const res = await call('/api/branch/diff?projectId=p1&branchId=b1')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.branch.id, 'b1')
  assert.ok(Array.isArray(res.json.branchPhases))
  assert.ok(Array.isArray(res.json.mainAfterFork))
  // 前面的用例在 b1 上追加过一个阶段，所以这里只断言「至少包含分叉自带的两个」。
  assert.ok(res.json.branchPhases.length >= 2)
  assert.equal(res.json.mainAfterFork.length, 2, '分叉点在阶段二之后，主线四阶段里后两个算分叉后')
  assert.equal(res.json.inferredProblems.branch, 1)
  assert.equal(res.json.openProblems.branch, 1)
})
