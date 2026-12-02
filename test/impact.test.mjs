/**
 * R23 新建阶段两模式（验收 H23）。
 *
 * - 缺省 impact → record_only；非法值 400（不静默降级）。
 * - 只记录不进模型归纳上下文；影响后续进，并标成「用户意图」。
 * - 模型归纳不会覆盖手动阶段的产物/标题/总结；affect_future 允许回填 fusion 审计字段。
 * - 「同时告知当前会话」必须二次确认：没有 confirm=1 只回确认要求，确认后只发一次，
 *   会话不可用/已离线时如实报错且不发送。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-impact-'))
process.env.DSH_PROJECT_JOURNAL_NO_OPEN = '1'

const now = '2026-07-01T00:00:00.000Z'
const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    p1: {
      id: 'p1',
      title: '影响范围项目',
      path: '/tmp/pj-impact-p1',
      order: 0,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null }],
      phases: [
        { id: 'ph1', seq: 1, branchId: 'main', title: '自动阶段', summary: '模型归纳出来的', status: 'active', startedAt: '2026-06-01T00:00:00.000Z', endedAt: null, sessions: [], artifacts: [], manual: false, nextSteps: [], problems: [] },
        { id: 'ph2', seq: 2, branchId: 'main', title: '手动只记录', summary: '先记一笔', status: 'done', startedAt: '2026-06-02T00:00:00.000Z', endedAt: '2026-06-02T01:00:00.000Z', sessions: ['s1'], artifacts: ['手动产物.md'], manual: true, impact: 'record_only', fusion: null, nextSteps: [], problems: [] },
        { id: 'ph3', seq: 3, branchId: 'main', title: '手动影响后续', summary: '以后别用 X 库', status: 'done', startedAt: '2026-06-03T00:00:00.000Z', endedAt: '2026-06-03T01:00:00.000Z', sessions: ['s1'], artifacts: [], manual: true, impact: 'affect_future', fusion: null, nextSteps: [], problems: [] },
      ],
    },
  },
  sessions: { s1: { sessionId: 's1', projectId: 'p1', branchId: 'main', cursorSeq: 0, state: 'done', createdAt: now, updatedAt: now } },
}

const DIR = join(process.env.HOME, '.dsh', 'project-journal')
mkdirSync(DIR, { recursive: true })
mkdirSync(join(DIR, 'backups'), { recursive: true })
writeFileSync(join(DIR, 'journal.json'), JSON.stringify(journal, null, 2))

const store = await import('../journal-store.js')
const { apply } = await import('../index.js')

let promptCount = 0
let promptText = ''
let promptSession = ''
let controllerMode = 'ok'
let liveSessions = ['s1']

let route = null
const rows = new Map([['p1', { id: 'p1', path: '/tmp/pj-impact-p1', title: '影响范围项目', sessionIds: ['s1'] }]])
const storageDomain = {
  get(name) { return name === 'workspace' ? storageDomain : undefined },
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
    if (name === 'sessionController') {
      if (controllerMode === 'none') return undefined
      return {
        async create() { return { sessionId: 's-never' } },
        async prompt(options) {
          promptCount += 1
          promptSession = options.sessionId
          promptText = options.content?.[0]?.text ?? ''
          if (controllerMode === 'throw') throw new Error('会话正在重启')
          return { ok: true }
        },
      }
    }
    return undefined
  },
  sessionQuery: {
    async listSessions() { return liveSessions.map((id) => ({ header: { id } })) },
    async readTitle() { return null },
    async readSession() { return { events: [] } },
  },
  llm: {
    async listProviders() { return [{ id: 'deepseek', name: 'DeepSeek' }] },
    async listModels() { return [{ id: 'deepseek-chat', name: 'deepseek-chat' }] },
    async *stream() { yield { type: 'finish' } },
  },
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

const readJournal = () => JSON.parse(require('node:fs').readFileSync(join(DIR, 'journal.json'), 'utf8'))

test('H23-1 缺省 impact 按只记录写入', async () => {
  const res = await call(`/api/phase/create?projectId=p1&title=${encodeURIComponent('新阶段A')}&summary=${encodeURIComponent('随手记')}`)
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.impact, 'record_only')
  const state = await call('/api/state')
  const project = state.json.projects.find((item) => item.id === 'p1')
  const created = project.phases.find((item) => item.id === res.json.phaseId)
  assert.equal(created.impact, 'record_only')
  assert.equal(created.manual, true)
})

test('H23-1 非法 impact 直接 400，不静默降级', async () => {
  const res = await call(`/api/phase/create?projectId=p1&title=${encodeURIComponent('非法')}&impact=whatever`)
  assert.equal(res.status, 400)
  assert.equal(res.json.error, 'bad-impact')
})

test('H23-1 只记录不进归纳上下文；影响后续进且标成用户意图', () => {
  const state = store.emptyJournal()
  const project = store.ensureProject(state, { id: 'p1', title: '上下文项目', path: '/tmp/pj-impact-ctx' }, 0)
  project.phases.push(
    { id: 'a1', seq: 1, branchId: 'main', title: '自动', summary: '', status: 'done', startedAt: '2026-06-01T00:00:00.000Z', endedAt: null, sessions: [], artifacts: [], manual: false, nextSteps: [], problems: [] },
    { id: 'a2', seq: 2, branchId: 'main', title: '只记录的那条', summary: '', status: 'done', startedAt: '2026-06-02T00:00:00.000Z', endedAt: null, sessions: [], artifacts: [], manual: true, impact: 'record_only', nextSteps: [], problems: [] },
    { id: 'a3', seq: 3, branchId: 'main', title: '影响后续的那条', summary: '', status: 'done', startedAt: '2026-06-03T00:00:00.000Z', endedAt: null, sessions: [], artifacts: [], manual: true, impact: 'affect_future', nextSteps: [], problems: [] },
  )
  const context = store.branchContext(project, 'main', 12)
  assert.ok(!context.includes('只记录的那条'), context)
  assert.ok(context.includes('影响后续的那条'))
  // 0.6.0 返工 R-10：标签区分「已融合/未融合」，这条没有 fusion，应当标成未融合。
  assert.ok(context.includes('（用户意图·未融合，影响后续）'), context)
})

test('H23-4 模型归纳不覆盖手动阶段的产物，也不吞掉内容', () => {
  const state = store.emptyJournal()
  const project = store.ensureProject(state, { id: 'p1', title: '保护项目', path: '/tmp/pj-impact-protect' }, 0)
  const manual = { id: 'ph-m', seq: 1, branchId: 'main', title: '人写的标题', summary: '人写的总结', status: 'active', startedAt: '2026-06-01T00:00:00.000Z', endedAt: null, sessions: [], artifacts: ['原有产物.md'], manual: true, impact: 'record_only', nextSteps: [], problems: [] }
  project.phases.push(manual)
  store.applySummary(state, {
    project,
    sessionId: 's1',
    sessionStart: '2026-06-02T00:00:00.000Z',
    parsed: { phases: [{ id: 'ph-m', title: '模型想改的标题', summary: '模型想改的总结', status: 'done', artifacts: ['模型塞进来的.md'], nextSteps: ['模型给的下一步'], problems: [] }] },
    userText: '',
    branchId: 'main',
    meta: { model: 'deepseek-chat', provider: 'deepseek' },
    source: { sessionId: 's1', seq: 3 },
  })
  assert.deepEqual(manual.artifacts, ['原有产物.md'])
  assert.equal(manual.title, '人写的标题')
  assert.equal(manual.summary, '人写的总结')
})

test('H23-2 影响后续的手动阶段可以写入 fusion 审计字段，但作者仍是用户', () => {
  const state = store.emptyJournal()
  const project = store.ensureProject(state, { id: 'p1', title: '融合项目', path: '/tmp/pj-impact-fuse' }, 0)
  const manual = { id: 'ph-f', seq: 1, branchId: 'main', title: '人写的标题', summary: '人写的总结', status: 'active', startedAt: '2026-06-01T00:00:00.000Z', endedAt: null, sessions: [], artifacts: [], manual: true, impact: 'affect_future', fusion: null, nextSteps: [], problems: [] }
  project.phases.push(manual)
  store.applySummary(state, {
    project,
    sessionId: 's1',
    sessionStart: '2026-06-02T00:00:00.000Z',
    parsed: { phases: [{ id: 'ph-f', title: '模型想改的标题', fusion: { summary: '理解为不要再用 X 库', scope: ['依赖管理'], pending: ['旧代码要不要一起换'] }, problems: [] }] },
    userText: '',
    branchId: 'main',
    meta: { model: 'deepseek-chat', provider: 'deepseek' },
    source: { sessionId: 's1', seq: 3 },
  })
  assert.equal(manual.title, '人写的标题')
  assert.equal(manual.fusion.summary, '理解为不要再用 X 库')
  assert.deepEqual(manual.fusion.scope, ['依赖管理'])
  assert.equal(manual.summaryMeta.by, 'user')
  assert.equal(manual.summaryMeta.fused, true)
  assert.equal(manual.fusion.model, 'deepseek-chat')
})

test('H23-3 告知会话：没有 confirm=1 只回确认要求，不发送', async () => {
  promptCount = 0
  const res = await call('/api/session-steer?projectId=p1&phaseId=ph3')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.confirmRequired, true)
  assert.ok(res.json.text.includes('手动影响后续'))
  assert.equal(promptCount, 0, '未确认不能发消息')
})

test('H23-3 告知会话：确认后只发一次，并把审计写回阶段', async () => {
  promptCount = 0
  promptText = ''
  const before = promptCount
  const res = await call('/api/session-steer?projectId=p1&phaseId=ph3&confirm=1')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.sessionId, 's1')
  assert.equal(promptCount, before + 1, '确认后只发一次')
  assert.ok(promptText.includes('【项目进展】'))
  assert.ok(promptText.includes('以后别用 X 库'))
  assert.equal(promptSession, 's1')
  const state = await call('/api/state')
  const project = state.json.projects.find((item) => item.id === 'p1')
  const phase = project.phases.find((item) => item.id === 'ph3')
  assert.equal(phase.steer.sessionId, 's1')
  assert.equal(phase.steer.text, promptText)
})

test('H23-3 只记录的手动阶段不能告知会话', async () => {
  promptCount = 0
  const res = await call('/api/session-steer?projectId=p1&phaseId=ph2&confirm=1')
  assert.equal(res.status, 400)
  assert.equal(res.json.error, 'not-affect-future')
  assert.equal(promptCount, 0)
})

test('H23-3 会话控制器缺失时如实报错且计数不变', async () => {
  controllerMode = 'none'
  promptCount = 0
  const res = await call('/api/session-steer?projectId=p1&phaseId=ph3&confirm=1')
  assert.equal(res.status, 503)
  assert.equal(res.json.error, 'session-unavailable')
  assert.equal(promptCount, 0)
  controllerMode = 'ok'
})

test('H23-3 会话已离线时不发送，并说明原因', async () => {
  liveSessions = []
  promptCount = 0
  const res = await call('/api/session-steer?projectId=p1&phaseId=ph3&confirm=1')
  assert.equal(res.status, 409)
  assert.equal(res.json.error, 'session-unavailable')
  assert.ok(res.json.detail.includes('s1'))
  assert.equal(promptCount, 0)
  liveSessions = ['s1']
})

test('H23-3 prompt 失败保留原阶段并返回结构化原因', async () => {
  controllerMode = 'throw'
  promptCount = 0
  const res = await call('/api/session-steer?projectId=p1&phaseId=ph3&confirm=1')
  assert.equal(res.status, 502)
  assert.equal(res.json.error, 'steer-failed')
  assert.equal(promptCount, 1)
  controllerMode = 'ok'
})

test('H23-4 旧数据没有 impact 字段时按只记录读', () => {
  const state = store.emptyJournal()
  const project = store.ensureProject(state, { id: 'p1', title: '旧项目', path: '/tmp/pj-impact-old' }, 0)
  project.phases.push({ id: 'old', seq: 1, branchId: 'main', title: '旧手动阶段', summary: '', status: 'done', startedAt: '2026-06-01T00:00:00.000Z', endedAt: null, sessions: [], artifacts: [], manual: true, nextSteps: [], problems: [] })
  const brief = store.phaseBrief(project.phases[0], '/tmp/pj-impact-old')
  assert.equal(brief.impact, 'record_only')
  assert.equal(brief.fusion, null)
  assert.ok(!store.branchContext(project, 'main', 12).includes('旧手动阶段'))
})
