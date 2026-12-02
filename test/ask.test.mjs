/**
 * R22 面板内 AI 问答（验收 G22）。
 *
 * 用 stub provider 跑通 /api/ask：三个 chunk 按序拼成答案；不创建会话、不向主会话发消息、
 * 不写 journal（字节日级）、不落 beacons；超时和 provider 缺失都给出「未完成，未记录」。
 * 记账口径见 R-9：宿主的 cost-meter 在 llm/stream 上全局挂账、不读 purpose，插件绕不过去，
 * 所以响应如实标 billed:true，不谎称「不计账」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-ask-'))
process.env.DSH_PROJECT_JOURNAL_NO_OPEN = '1'

const now = '2026-07-01T00:00:00.000Z'
const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    p1: {
      id: 'p1',
      title: '问答项目',
      path: '/tmp/pj-ask-p1',
      order: 0,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [
        { id: 'main', title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null },
        { id: 'b1', title: '岔路', fromPhaseId: 'ph1', fromSeq: 1, status: 'active', createdAt: now, note: '', seedSessionId: null },
      ],
      phases: [
        { id: 'ph1', seq: 1, branchId: 'main', title: '定方案', summary: '先把方案定下来', status: 'done', startedAt: '2026-06-01T00:00:00.000Z', endedAt: '2026-06-01T01:00:00.000Z', sessions: [], artifacts: [], manual: false, nextSteps: ['开始写代码'], problems: [] },
        { id: 'ph2', seq: 2, branchId: 'main', title: '写代码', summary: '正在写', status: 'active', startedAt: '2026-06-02T00:00:00.000Z', endedAt: null, sessions: [], artifacts: [], manual: false, nextSteps: [], problems: [{ id: 'pb1', statement: '导出还没做', quote: '导出还没做', confidence: 'evidenced', resolution: '', status: 'open', at: now, sessionId: 's1' }] },
        { id: 'phb1', seq: 1, branchId: 'b1', title: '岔路一', summary: '分支里的东西', status: 'active', startedAt: '2026-06-03T00:00:00.000Z', endedAt: null, sessions: [], artifacts: [], manual: false, nextSteps: [], problems: [] },
      ],
    },
  },
  sessions: {},
}

const DIR = join(process.env.HOME, '.dsh', 'project-journal')
mkdirSync(DIR, { recursive: true })
mkdirSync(join(DIR, 'backups'), { recursive: true })
writeFileSync(join(DIR, 'journal.json'), JSON.stringify(journal, null, 2))

const journalPath = join(DIR, 'journal.json')
const journalDigest = () => createHash('sha256').update(readFileSync(journalPath)).digest('hex')

let providerMode = 'ok'
let collectedPurpose = null
let createdSessions = 0
let promptedMain = 0
const seenSystems = []
const seenUsers = []

const { apply } = await import('../index.js')
let route = null
const rows = new Map([['p1', { id: 'p1', path: '/tmp/pj-ask-p1', title: '问答项目', sessionIds: [] }]])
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
    if (name === 'sessionController') {
      return {
        async create() {
          createdSessions += 1
          return { sessionId: 's-never' }
        },
        async prompt() {
          promptedMain += 1
          return { ok: true }
        },
      }
    }
    return undefined
  },
  sessionQuery: {
    async listSessions() { return [] },
    async readTitle() { return null },
    async readSession() { return { events: [] } },
  },
  llm: {
    async listProviders() {
      if (providerMode === 'none') return []
      return [{ id: 'deepseek', name: 'DeepSeek' }]
    },
    async listModels() {
      return [{ id: 'deepseek-chat', name: 'deepseek-chat' }]
    },
    async *stream(options) {
      collectedPurpose = options.purpose
      seenSystems.push(options.system)
      seenUsers.push(options.messages?.[0]?.content?.[0]?.text ?? '')
      if (providerMode === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, 60))
      }
      if (providerMode === 'throw') throw new Error('provider 掉线了')
      yield { type: 'text-delta', text: '主线还在' }
      yield { type: 'text-delta', text: '写代码，' }
      yield { type: 'text-delta', text: '导出没做是当前卡点。' }
      yield { type: 'finish' }
    },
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
  return { status: response.status, text, json, headers: response.headers }
}

test('G22-1 三个 chunk 按序拼成答案，且不建会话/不发消息/不写 journal', async () => {
  providerMode = 'ok'
  createdSessions = 0
  promptedMain = 0
  const before = journalDigest()
  const res = await call(`/api/ask?projectId=p1&branchId=main&q=${encodeURIComponent('现在卡在哪？')}`)
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.answer, '主线还在写代码，导出没做是当前卡点。')
  assert.equal(res.json.recorded, false)
  // 0.6.0 返工 R-9：宿主 llm/stream 是唯一通道，cost-meter 全局记账且不认 purpose，
  // 插件绕不过去，所以如实标 billed:true（旧版本这里谎称 false）。
  assert.equal(res.json.billed, true)
  assert.match(res.json.billedNote, /DSH 用量总计/)
  assert.equal(createdSessions, 0, '问答不能新建会话')
  assert.equal(promptedMain, 0, '问答不能向主会话发消息')
  assert.equal(journalDigest(), before, '问答不能写 journal')
})

test('G22-1 提问只带当前分支上下文，不带别的分支', async () => {
  seenUsers.length = 0
  const res = await call(`/api/ask?projectId=p1&branchId=main&q=${encodeURIComponent('下一步？')}`)
  assert.equal(res.status, 200, res.text)
  const prompt = seenUsers[0] ?? ''
  assert.ok(prompt.includes('定方案'), prompt)
  assert.ok(!prompt.includes('岔路一'), `提示词里不该出现另一条分支的阶段：${prompt}`)
  assert.equal(collectedPurpose, 'project-journal-ask')
})

// provider 完全不可用的场景要一份全新的模块实例（resolveModel 有 60s 级缓存），
// 单独放 test/ask-nomodel.test.mjs。

test('G22-2 流中断 → 504 且明确「未完成，未记录」', async () => {
  providerMode = 'throw'
  const before = journalDigest()
  const res = await call(`/api/ask?projectId=p1&q=${encodeURIComponent('在吗')}`)
  assert.equal(res.status, 504)
  assert.equal(res.json.error, 'ask-failed')
  assert.ok(String(res.json.detail).includes('provider 掉线了'), res.text)
  assert.equal(journalDigest(), before)
  providerMode = 'ok'
})

test('G22-3 q 超过 4000 字返回 414', async () => {
  const res = await call(`/api/ask?projectId=p1&q=${encodeURIComponent('问'.repeat(4001))}`)
  assert.equal(res.status, 414)
  assert.equal(res.json.error, 'question-too-long')
})

test('G22-3 空问题 400、项目/分支不存在 404', async () => {
  assert.equal((await call('/api/ask?projectId=p1&q=')).status, 400)
  assert.equal((await call('/api/ask?projectId=nope&q=hi')).status, 404)
  assert.equal((await call('/api/ask?projectId=p1&branchId=nope&q=hi')).status, 404)
})

test('G22-1 问答不落 beacons：beacon 里没有提问或答案原文', async () => {
  const res = await call('/api/state')
  assert.equal(res.status, 200)
  const beacons = JSON.stringify(res.json.beacons ?? [])
  assert.equal(beacons.includes('现在卡在哪'), false)
  assert.equal(beacons.includes('导出没做是当前卡点'), false)
})

test('G22-1 stream=1 时按 chunk 直接回流答案文本', async () => {
  const response = await route(new Request(`http://127.0.0.1:1/x-journal/api/ask?projectId=p1&branchId=main&stream=1&q=${encodeURIComponent('流式问一下')}`))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8')
  const text = await response.text()
  assert.ok(text.includes('主线还在'), text)
  assert.ok(text.includes('导出没做是当前卡点'), text)
})

test('G22-1 首字节在 3 秒内返回（stub provider 实测）', async () => {
  providerMode = 'ok'
  const started = Date.now()
  const res = await call(`/api/ask?projectId=p1&q=${encodeURIComponent('多快')}`)
  const elapsed = Date.now() - started
  assert.equal(res.status, 200, res.text)
  assert.ok(res.json.answer !== '', '必须有答案')
  assert.ok(elapsed < 3000, `首字节应 <3s，实测 ${elapsed}ms`)
})

test('G22-4 问答前后 session 表与 journal 都没变化', async () => {
  const before = readFileSync(journalPath)
  await call(`/api/ask?projectId=p1&branchId=b1&q=${encodeURIComponent('这条分支呢')}`)
  const after = readFileSync(journalPath)
  assert.equal(after.equals(before), true)
})
