/**
 * R17 阶段时间回填路由（/api/phase/backfill-time）回归测试。
 *
 * 关键约束（验收 B④）：默认只读预览不写库；confirm=1 才写，写前必须备份；
 * 只有「一个阶段明确对应一个会话」时才敢用会话时间，一对多宁可留缺失。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-backfill-'))

const now = '2026-05-06T07:08:09.000Z'
const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    p1: {
      id: 'p1',
      title: 'P1',
      path: '/tmp/pj-backfill-p1',
      order: 0,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null }],
      phases: [
        // 完全没有时间、且只有一个会话 → 可以回填
        { id: 'ph-one', seq: 1, title: '单会话阶段', summary: '', status: 'done', branchId: 'main', sessions: ['s1'], sourceSessionId: 's1', problems: [], nextSteps: [], artifacts: [] },
        // 两个会话 → 无法一一对应，必须拒绝回填
        { id: 'ph-many', seq: 2, title: '多会话阶段', summary: '', status: 'done', branchId: 'main', sessions: ['s1', 's2'], problems: [], nextSteps: [], artifacts: [] },
        // 已有完整时间 → 什么都不该改
        { id: 'ph-full', seq: 3, title: '已有时间', summary: '', status: 'done', branchId: 'main', sessions: ['s1'], startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-02T00:00:00.000Z', problems: [], nextSteps: [], artifacts: [] },
      ],
    },
  },
  sessions: {
    s1: {
      sessionId: 's1',
      projectId: 'p1',
      branchId: 'main',
      title: '会话一',
      cwd: '/tmp/pj-backfill-p1',
      createdAt: '2026-03-04T05:06:07.000Z',
      updatedAt: null,
      cursorSeq: 3,
      lastSummarizedAt: '2026-03-04T05:10:00.000Z',
      state: 'done',
      attempts: 0,
      lastError: null,
      phaseIds: [],
    },
  },
}
const DIR = join(process.env.HOME, '.dsh', 'project-journal')
mkdirSync(DIR, { recursive: true })
mkdirSync(join(DIR, 'backups'), { recursive: true })
writeFileSync(join(DIR, 'journal.json'), JSON.stringify(journal, null, 2))

const sessionEvents = [
  { type: 'user/message', seq: 0, time: Date.parse('2026-03-04T05:06:07.000Z'), data: { content: [{ type: 'text', text: '一' }] } },
  { type: 'assistant/message', seq: 1, time: Date.parse('2026-03-04T05:07:00.000Z'), data: { message: { content: [{ type: 'text', text: '二' }] } } },
  { type: 'turn/end', seq: 2, time: Date.parse('2026-03-04T05:09:30.000Z'), data: {} },
]

const { apply } = await import('../index.js')

let route = null
// workspace 域夹具：p1 必须在可见项目列表里，/api/state 才有它。
const storage = { domain: null }
const ctx = {
  webServer: {
    register(options) {
      route = options.resource
      return () => {}
    },
  },
  effect(fn) {
    const disposer = fn()
    return typeof disposer === 'function' ? disposer : () => {}
  },
  on() {
    return () => {}
  },
  get(name) {
    if (name === 'storageDomain') return storage.domain
    return undefined
  },
  sessionQuery: {
    async listSessions() {
      return []
    },
    async readTitle() {
      return null
    },
    async readSession(sessionId) {
      if (sessionId === 's1') return { events: sessionEvents }
      return { events: [] }
    },
  },
  llm: {
    async listProviders() {
      return []
    },
  },
}
const rows = new Map([
  ['p1', { id: 'p1', path: '/tmp/pj-backfill-p1', title: 'P1', sessionIds: ['s1'] }],
])
storage.domain = {
  get(name) {
    return name === 'workspace' ? storage.domain : undefined
  },
  table() {
    return {
      get(id) {
        return rows.get(id)
      },
      update(id, fn) {
        const current = rows.get(id)
        if (current !== undefined) rows.set(id, fn(current))
      },
      entries() {
        return rows.entries()
      },
    }
  },
  global: { get: () => ({ workspaceIds: ['p1'], archivedSessionIds: [] }) },
}
apply(ctx)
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
const readJournal = () => JSON.parse(readFileSync(join(DIR, 'journal.json'), 'utf8'))
const hashOf = (value) => JSON.stringify(value)

test('回填预览是只读的：dry=true、给候选，但 journal 一个字节都不变', async () => {
  const before = hashOf(readJournal())
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-one')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.dry, true)
  assert.equal(res.json.soleSession, 's1')
  const started = res.json.candidates.find((item) => item.field === 'startedAt')
  const ended = res.json.candidates.find((item) => item.field === 'endedAt')
  assert.equal(started.source, 'event')
  assert.equal(started.value, '2026-03-04T05:06:07.000Z')
  assert.equal(ended.source, 'event')
  assert.equal(ended.value, '2026-03-04T05:09:30.000Z')
  // 0.6.0 返工 R-4：有候选时 reason 必须描述候选，不能说「会话里没有可用时间」。
  assert.match(res.json.reason, /可回填 2 项/)
  assert.match(res.json.reason, /开始时间/)
  assert.match(res.json.reason, /结束时间/)
  assert.equal(res.json.reason.includes('没有可用时间'), false)
  assert.equal(hashOf(readJournal()), before, '预览不允许写库')
})

test('一对多会话的阶段拒绝回填：给原因、不给候选', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-many&confirm=1')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.written, 0)
  assert.deepEqual(res.json.candidates, [])
  assert.match(res.json.reason, /多个会话/)
})

test('已有完整时间的阶段不写：written=0，时间原样', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-full&confirm=1')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.written, 0)
  assert.equal(res.json.reason, '已有完整时间')
})

test('confirm=1 只改目标阶段的时间，并写来源与备份', async () => {
  const backupsBefore = readdirSync(join(DIR, 'backups')).length
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-one&confirm=1')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.written, 2)
  assert.match(res.json.backup, /^backfill-time-/)
  assert.equal(readdirSync(join(DIR, 'backups')).length, backupsBefore + 1, '写前必须备份')

  const after = readJournal()
  const phase = after.projects.p1.phases.find((item) => item.id === 'ph-one')
  assert.equal(phase.startedAt, '2026-03-04T05:06:07.000Z')
  assert.equal(phase.endedAt, '2026-03-04T05:09:30.000Z')
  assert.equal(phase.timeMeta.startedSource, 'event')
  assert.equal(phase.timeMeta.endedSource, 'event')
  assert.match(phase.timeMeta.filledAt, /^\d{4}-/)

  // 其它阶段一个字都不许动。
  const full = after.projects.p1.phases.find((item) => item.id === 'ph-full')
  assert.equal(full.startedAt, '2026-01-01T00:00:00.000Z')
  assert.equal(full.endedAt, '2026-01-02T00:00:00.000Z')
  assert.equal(full.timeMeta, undefined)
  const many = after.projects.p1.phases.find((item) => item.id === 'ph-many')
  assert.equal(many.startedAt, undefined)
})

test('回填写完后 phaseBrief.timeMeta 能读出 event 来源', async () => {
  const res = await call('/api/state')
  assert.equal(res.status, 200, res.text)
  const phase = res.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-one')
  assert.equal(phase.timeMeta.startedSource, 'event')
  assert.equal(phase.timeMeta.endedAt, Date.parse('2026-03-04T05:09:30.000Z'))
  // 旧字段仍然在：老客户端不受影响。
  assert.equal(phase.startedAt, '2026-03-04T05:06:07.000Z')
})

test('缺参给 404：项目不存在 / 阶段不存在', async () => {
  assert.equal((await call('/api/phase/backfill-time?phaseId=ph-one')).status, 404)
  assert.equal((await call('/api/phase/backfill-time?projectId=p1&phaseId=nope')).status, 404)
})

test('导出也写时间：有时间的给 ISO+来源，没时间的写「时间未知 / 未结束」', async () => {
  const res = await call('/api/export?projectId=p1')
  assert.equal(res.status, 200, res.text)
  const lines = res.text.match(/^时间：.*$/gm) ?? []
  assert.equal(lines.length, 3, `每个阶段都要有一行时间：${lines.join(' / ')}`)
  assert.ok(lines.includes('时间：开始 2026-03-04T05:06:07.000Z（会话事件） · 结束 2026-03-04T05:09:30.000Z（会话事件）'), lines.join(' / '))
  assert.ok(lines.includes('时间：开始 时间未知 · 结束 未结束'), lines.join(' / '))
})
