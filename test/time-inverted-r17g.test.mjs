/**
 * R17g 回归测试：时间倒挂（结束早于开始）。
 *
 * 0.6.0 的真实数据里有 13 个阶段 `startedAt > endedAt`（全在 default-workspace，历史批量写入
 * 遗留），界面照原样渲染成「开始 11/13 … 结束 11/11」而没有任何提示
 * （docs/research/journal-0.6-verify-final.md §12 R17g）。
 *
 * 0.6.1 的两件事：
 *   ① 读期标出 `timeMeta.inverted`，state 里给 `invertedStarts` 计数，界面显示「时间倒挂」；
 *   ② 倒挂的阶段**两个字段都可以重新回填**——旧实现只补缺失字段，倒挂数据有值却不可信，
 *      等于永远修不好，而且旧的 `startedAt/endedAt` 还被当成区间边界把历史事件全排除掉。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-inverted-'))

const now = '2026-05-06T07:08:09.000Z'
// 会话事件真实发生在 2026-03-04 05:06 ~ 05:09。
// 坏数据：开始 2026-05-20（晚），结束 2026-01-01（早）——两个方向都错，且互相倒挂。
const BAD_START = '2026-05-20T10:00:00.000Z'
const BAD_END = '2026-01-01T00:00:00.000Z'

const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    p1: {
      id: 'p1',
      title: 'P1',
      path: '/tmp/pj-inverted-p1',
      order: 0,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null }],
      phases: [
        { id: 'ph-bad', seq: 1, title: '时间倒挂的阶段', summary: '', status: 'done', branchId: 'main', sessions: ['s1'], sourceSessionId: 's1', startedAt: BAD_START, endedAt: BAD_END, problems: [], nextSteps: [], artifacts: [] },
        { id: 'ph-ok', seq: 2, title: '时间正常的阶段', summary: '', status: 'done', branchId: 'main', sessions: ['s2'], sourceSessionId: 's2', startedAt: '2026-03-05T00:00:00.000Z', endedAt: '2026-03-05T01:00:00.000Z', problems: [], nextSteps: [], artifacts: [] },
      ],
    },
  },
  sessions: {
    s1: { sessionId: 's1', projectId: 'p1', branchId: 'main', title: '会话一', cwd: '/tmp/pj-inverted-p1', createdAt: now, updatedAt: null, cursorSeq: 3, lastSummarizedAt: '2026-03-04T05:10:00.000Z', state: 'done', attempts: 0, lastError: null, phaseIds: [] },
    s2: { sessionId: 's2', projectId: 'p1', branchId: 'main', title: '会话二', cwd: '/tmp/pj-inverted-p1', createdAt: now, updatedAt: null, cursorSeq: 1, lastSummarizedAt: null, state: 'done', attempts: 0, lastError: null, phaseIds: [] },
  },
}
const DIR = join(process.env.HOME, '.dsh', 'project-journal')
mkdirSync(DIR, { recursive: true })
mkdirSync(join(DIR, 'backups'), { recursive: true })
writeFileSync(join(DIR, 'journal.json'), JSON.stringify(journal, null, 2))

const events = [
  { type: 'user/message', seq: 0, time: Date.parse('2026-03-04T05:06:07.000Z'), data: { content: [{ type: 'text', text: '一' }] } },
  { type: 'assistant/message', seq: 1, time: Date.parse('2026-03-04T05:07:00.000Z'), data: { message: { content: [{ type: 'text', text: '二' }] } } },
  { type: 'turn/end', seq: 2, time: Date.parse('2026-03-04T05:09:30.000Z'), data: {} },
]

const { apply } = await import('../index.js')

const rows = new Map([['p1', { id: 'p1', path: '/tmp/pj-inverted-p1', title: 'P1', sessionIds: ['s1', 's2'] }]])
const storage = { domain: null }
storage.domain = {
  get(name) {
    return name === 'workspace' ? storage.domain : undefined
  },
  table() {
    return {
      get: (id) => rows.get(id),
      update: (id, fn) => {
        const current = rows.get(id)
        if (current !== undefined) rows.set(id, fn(current))
      },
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
    async readSession(id) { return { events: id === 's1' ? events : [] } },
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

test('读期标注：倒挂阶段带 inverted，正常阶段不带', async () => {
  const res = await call('/api/state')
  assert.equal(res.status, 200, res.text)
  const project = res.json.projects.find((item) => item.id === 'p1')
  assert.ok(project !== undefined, 'state 里应有 p1')
  const bad = project.phases.find((item) => item.id === 'ph-bad')
  const ok = project.phases.find((item) => item.id === 'ph-ok')
  assert.equal(bad.timeMeta.inverted, true, '结束早于开始必须被标出来')
  assert.equal(ok.timeMeta.inverted, false, '正常阶段不能被误标')
})

test('分支统计给出 invertedStarts 计数（界面提示的数据来源）', async () => {
  const res = await call('/api/state')
  const project = res.json.projects.find((item) => item.id === 'p1')
  const stats = project.activeBranchStats ?? (project.branchStats ?? {})['main']
  assert.ok(stats !== undefined, 'state 应给出当前分支统计')
  assert.equal(stats.invertedStarts, 1)
})

test('倒挂阶段可以重填：旧值不再被当作区间边界把事件全排除', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-bad')
  assert.equal(res.status, 200, res.text)
  const started = res.json.candidates.find((item) => item.field === 'startedAt')
  const ended = res.json.candidates.find((item) => item.field === 'endedAt')
  assert.ok(started !== undefined, '倒挂阶段必须能给出开始时间候选')
  assert.ok(ended !== undefined, '倒挂阶段必须能给出结束时间候选')
  assert.equal(started.value, '2026-03-04T05:06:07.000Z')
  assert.equal(ended.value, '2026-03-04T05:09:30.000Z')
})

test('confirm=1 写入后倒挂消失，且新时间不早于开始', async () => {
  const before = readJournal()
  const bad = before.projects.p1.phases.find((item) => item.id === 'ph-bad')
  assert.equal(bad.startedAt, BAD_START, '前置：测试数据确实是坏的')

  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-bad&confirm=1')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.written, 2, `应写入两个字段，实际 ${res.json.written}`)

  const after = readJournal()
  const fixed = after.projects.p1.phases.find((item) => item.id === 'ph-bad')
  assert.equal(fixed.startedAt, '2026-03-04T05:06:07.000Z')
  assert.equal(fixed.endedAt, '2026-03-04T05:09:30.000Z')
  assert.ok(Date.parse(fixed.endedAt) >= Date.parse(fixed.startedAt), '修完之后结束不得早于开始')
  assert.equal(fixed.timeMeta.startedSource, 'event')
  assert.equal(fixed.timeMeta.endedSource, 'event')
})

test('修好的阶段再预览：没有候选、说明「已有完整时间」', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-bad')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.candidates.length, 0)
  assert.match(String(res.json.reason), /已有完整时间/)
})
