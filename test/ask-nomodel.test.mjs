/**
 * R22：provider 完全不可用时 /api/ask 的结构化降级（验收 G22-2）。
 *
 * 单独一份文件是因为 resolveModel() 有模块级缓存：要测「provider 列表为空」，
 * 必须在一个没有解析过模型的全新模块实例里跑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-ask-nomodel-'))

const now = '2026-07-02T00:00:00.000Z'
const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    p1: {
      id: 'p1', title: '无模型项目', path: '/tmp/pj-ask-nomodel', order: 0, createdAt: now, updatedAt: now, locked: false,
      activeBranchId: 'main',
      branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null }],
      phases: [{ id: 'ph1', seq: 1, branchId: 'main', title: '唯一阶段', summary: '内容', status: 'active', startedAt: now, endedAt: null, sessions: [], artifacts: [], manual: false, nextSteps: [], problems: [] }],
    },
  },
  sessions: {},
}

const DIR = join(process.env.HOME, '.dsh', 'project-journal')
mkdirSync(DIR, { recursive: true })
mkdirSync(join(DIR, 'backups'), { recursive: true })
writeFileSync(join(DIR, 'journal.json'), JSON.stringify(journal, null, 2))
const journalPath = join(DIR, 'journal.json')
const digest = () => createHash('sha256').update(readFileSync(journalPath)).digest('hex')

const { apply } = await import('../index.js')
let route = null
const rows = new Map([['p1', { id: 'p1', path: '/tmp/pj-ask-nomodel', title: '无模型项目', sessionIds: [] }]])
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
    return undefined
  },
  sessionQuery: {
    async listSessions() { return [] },
    async readTitle() { return null },
    async readSession() { return { events: [] } },
  },
  llm: {
    async listProviders() { return [] },
    async listModels() { return [] },
    async *stream() { throw new Error('不该被调用') },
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

test('G22-2 没有可用 provider：/api/ask 回 503 model-unavailable，且不写 journal', async () => {
  const before = digest()
  const res = await call(`/api/ask?projectId=p1&q=${encodeURIComponent('在吗')}`)
  assert.equal(res.status, 503, res.text)
  assert.equal(res.json.ok, false)
  assert.equal(res.json.error, 'model-unavailable')
  assert.equal(digest(), before, '模型不可用时不能留下任何写入')
})

test('G22-2 没有可用 provider：stream=1 也回结构化错误而不是空流', async () => {
  const res = await call(`/api/ask?projectId=p1&stream=1&q=${encodeURIComponent('在吗')}`)
  assert.equal(res.status, 503, res.text)
  assert.equal(res.json.error, 'model-unavailable')
})
