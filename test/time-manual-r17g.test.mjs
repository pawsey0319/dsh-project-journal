/**
 * R17g 补测：手填时间 + 倒挂阶段的提示必须能兑现。
 *
 * 0.6.1 修 R17g 时发现两件事：
 *   ① 倒挂阶段两个时间字段都有值，旧代码直接落到「已有完整时间」分支——最该修的阶段
 *      反而被告知不用修（`reason` 自相矛盾）；
 *   ② 修不掉时界面会提示「请手动改时间」，但 `/api/phase` 根本没有设置时间的入口，
 *      提示兑现不了。
 *
 * 本文件锁住：倒挂阶段的 reason 分支、手填时间的写入/清空/来源标注、以及两层倒挂拦截
 * （客户端输入解析 + 服务端写路径）都不许退化。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-manual-time-'))

const now = '2026-06-01T00:00:00.000Z'
const BAD_START = '2026-05-20T10:00:00.000Z'
const BAD_END = '2026-01-01T00:00:00.000Z'

// 两个阶段都是倒挂的：`ph-two` 有两个会话（无法一一对应 → 提示应为「多会话」），
// `ph-one` 只有一个会话但没有可用事件（提示应为「单会话也定位不了」）。
const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    p1: {
      id: 'p1',
      title: 'P1',
      path: '/tmp/pj-manual-time-p1',
      order: 0,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null }],
      phases: [
        { id: 'ph-two', seq: 1, title: '倒挂且多会话', summary: '', status: 'done', branchId: 'main', sessions: ['s1', 's2'], sourceSessionId: 's1', startedAt: BAD_START, endedAt: BAD_END, problems: [], nextSteps: [], artifacts: [] },
        { id: 'ph-one', seq: 2, title: '倒挂但会话里没事件', summary: '', status: 'done', branchId: 'main', sessions: ['s3'], sourceSessionId: 's3', startedAt: BAD_START, endedAt: BAD_END, problems: [], nextSteps: [], artifacts: [] },
        { id: 'ph-none', seq: 3, title: '倒挂且没有会话', summary: '', status: 'done', branchId: 'main', sessions: [], sourceSessionId: null, startedAt: BAD_START, endedAt: BAD_END, problems: [], nextSteps: [], artifacts: [] },
      ],
    },
  },
  sessions: {
    s1: { sessionId: 's1', projectId: 'p1', branchId: 'main', title: '会话一', cwd: '/tmp/pj-manual-time-p1', createdAt: now, updatedAt: null, cursorSeq: 0, lastSummarizedAt: null, state: 'done', attempts: 0, lastError: null, phaseIds: [] },
    s2: { sessionId: 's2', projectId: 'p1', branchId: 'main', title: '会话二', cwd: '/tmp/pj-manual-time-p1', createdAt: now, updatedAt: null, cursorSeq: 0, lastSummarizedAt: null, state: 'done', attempts: 0, lastError: null, phaseIds: [] },
    s3: { sessionId: 's3', projectId: 'p1', branchId: 'main', title: '会话三', cwd: '/tmp/pj-manual-time-p1', createdAt: now, updatedAt: null, cursorSeq: 0, lastSummarizedAt: null, state: 'done', attempts: 0, lastError: null, phaseIds: [] },
  },
}
const DIR = join(process.env.HOME, '.dsh', 'project-journal')
mkdirSync(DIR, { recursive: true })
mkdirSync(join(DIR, 'backups'), { recursive: true })
writeFileSync(join(DIR, 'journal.json'), JSON.stringify(journal, null, 2))

const { apply } = await import('../index.js')

const rows = new Map([['p1', { id: 'p1', path: '/tmp/pj-manual-time-p1', title: 'P1', sessionIds: ['s1', 's2', 's3'] }]])
const storage = { domain: null }
storage.domain = {
  get(name) { return name === 'workspace' ? storage.domain : undefined },
  table() {
    return {
      get: (id) => rows.get(id),
      update: (id, fn) => { const current = rows.get(id); if (current !== undefined) rows.set(id, fn(current)) },
      entries: () => rows.entries(),
    }
  },
  global: { get: () => ({ workspaceIds: ['p1'], archivedSessionIds: [] }) },
}

let route = null
const ctx = {
  webServer: { register(options) { route = options.resource; return () => {} } },
  effect(fn) { const disposer = fn(); return typeof disposer === 'function' ? disposer : () => {} },
  on() { return () => {} },
  get(name) { return name === 'storageDomain' ? storage.domain : undefined },
  sessionQuery: {
    async listSessions() { return [] },
    async readTitle() { return null },
    async readSession() { return { events: [] } },
  },
  llm: { async listProviders() { return [] } },
}
apply(ctx)
assert.ok(typeof route === 'function')

const call = async (path) => {
  const response = await route(new Request(`http://127.0.0.1:1/x-journal${path}`))
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: response.status, text, json }
}
const readJournal = () => JSON.parse(readFileSync(join(DIR, 'journal.json'), 'utf8'))
const phaseOf = (id) => readJournal().projects.p1.phases.find((item) => item.id === id)

test('倒挂 + 多会话：不许再说「已有完整时间」', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-two')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.candidates.length, 0, '两个会话无法一一对应，不应给候选')
  assert.doesNotMatch(String(res.json.reason), /已有完整时间/, '倒挂阶段不该被说成「已有完整时间」')
  assert.match(String(res.json.reason), /时间倒挂/)
  assert.match(String(res.json.reason), /多个会话/)
})

test('倒挂 + 单会话但无可归属事件：说明「不猜」，同样不提「已有完整时间」', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-one')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.candidates.length, 0)
  assert.doesNotMatch(String(res.json.reason), /已有完整时间/)
  assert.match(String(res.json.reason), /时间倒挂/)
})

test('倒挂 + 没有关联会话：提示手动改时间（这条提示必须存在，因为手填入口已实现）', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-none')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.candidates.length, 0)
  assert.doesNotMatch(String(res.json.reason), /已有完整时间/)
  assert.match(String(res.json.reason), /手动改时间/)
})

test('手填时间：写入 ISO 并把来源标成 manual（不是 stored）', async () => {
  const res = await call('/api/phase?projectId=p1&phaseId=ph-none&startedAt=2026-02-01T09:00:00.000Z&endedAt=2026-02-01T11:30:00.000Z')
  assert.equal(res.status, 200, res.text)
  const phase = phaseOf('ph-none')
  assert.equal(phase.startedAt, '2026-02-01T09:00:00.000Z')
  assert.equal(phase.endedAt, '2026-02-01T11:30:00.000Z')
  assert.equal(phase.timeMeta.startedSource, 'manual')
  assert.equal(phase.timeMeta.endedSource, 'manual')

  const state = await call('/api/state')
  const project = state.json.projects.find((item) => item.id === 'p1')
  const rendered = project.phases.find((item) => item.id === 'ph-none')
  assert.equal(rendered.timeMeta.inverted, false, '手填正确后倒挂标记应消失')
  assert.equal(rendered.timeMeta.startedSource, 'manual')
  assert.equal(project.activeBranchStats.invertedStarts, 2, '三条倒挂修好一条后应剩两条')
})

test('手填两端倒挂：服务端 400 inverted-time，且一个字节都不写', async () => {
  const before = readFileSync(join(DIR, 'journal.json'), 'utf8')
  const res = await call('/api/phase?projectId=p1&phaseId=ph-one&startedAt=2026-03-10T00:00:00.000Z&endedAt=2026-03-01T00:00:00.000Z')
  assert.equal(res.status, 400, res.text)
  assert.equal(res.json.error, 'inverted-time')
  assert.equal(readFileSync(join(DIR, 'journal.json'), 'utf8'), before, '被拒绝的写入不许落盘')
})

test('手填非法时间：服务端 400 bad-time（不是静默写 null）', async () => {
  for (const field of ['startedAt', 'endedAt']) {
    const res = await call(`/api/phase?projectId=p1&phaseId=ph-one&${field}=昨天下午`)
    assert.equal(res.status, 400, `${field}: ${res.text}`)
    assert.equal(res.json.error, 'bad-time')
    assert.equal(res.json.field, field)
  }
})

test('留空串 = 明确清成时间未知（与「不传该参数」区分开）', async () => {
  const res = await call('/api/phase?projectId=p1&phaseId=ph-one&startedAt=&endedAt=')
  assert.equal(res.status, 200, res.text)
  const phase = phaseOf('ph-one')
  assert.equal(phase.startedAt, null, '空串必须真的把值清成 null')
  assert.equal(phase.endedAt, null)
  const state = await call('/api/state')
  const rendered = state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-one')
  assert.equal(rendered.timeMeta.inverted, false, '两端都清空后不再倒挂')
  assert.equal(rendered.timeMeta.startedSource, 'missing')
})

test('只传一端也能改，另一端保持原值', async () => {
  const before = phaseOf('ph-two')
  assert.equal(before.endedAt, BAD_END)
  const res = await call('/api/phase?projectId=p1&phaseId=ph-two&startedAt=2025-12-01T00:00:00.000Z')
  assert.equal(res.status, 200, res.text)
  const after = phaseOf('ph-two')
  assert.equal(after.startedAt, '2025-12-01T00:00:00.000Z')
  assert.equal(after.endedAt, BAD_END, '没传的字段不许被顺手改掉')
  // 来源标签是读期计算的（磁盘上只有「谁标过」），所以要看 /api/state 渲染出来的值：
  // 手填的那端是 manual，没动的那端仍然是 stored。
  const state = await call('/api/state')
  const rendered = state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-two')
  assert.equal(rendered.timeMeta.startedSource, 'manual')
  assert.equal(rendered.timeMeta.endedSource, 'stored', '没手填的那一端来源保持原样')
})

test('手填时间会进修订历史（和改标题一样可追溯）', async () => {
  const phase = phaseOf('ph-none')
  assert.ok(Array.isArray(phase.revisions) && phase.revisions.length > 0, '手填时间应留下修订记录')
  const last = phase.revisions[phase.revisions.length - 1]
  assert.ok(last.before !== undefined && last.after !== undefined, '修订记录要有 before/after')
})
