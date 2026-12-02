/**
 * R-8b / R-8c：流式路径的首字节与总时长闸门。
 *
 * 第一轮实现里流式是「裸直通」：`stream=1` 先回 200，然后 provider 挂多久就等多久，
 * 5 秒后才吐第一个字也照样算成功（见 docs/research/journal-0.6-verify.md 第 227 行）。
 * 返工后 `pullFirstAskText()` 在返回 Response 之前先把第一个文本块拉出来，
 * 超时就中止并以和非流式完全一致的 504 返回。
 *
 * 用 DSH_PROJECT_JOURNAL_ASK_FIRST_BYTE_MS / _TOTAL_MS 把闸门缩到毫秒级，
 * 这样不用真的等 3 秒就能测到行为。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-ask-stream-'))
process.env.DSH_PROJECT_JOURNAL_NO_OPEN = '1'
// 闸门缩到毫秒级：首字节 120ms、总时长 400ms。
process.env.DSH_PROJECT_JOURNAL_ASK_FIRST_BYTE_MS = '120'
process.env.DSH_PROJECT_JOURNAL_ASK_TOTAL_MS = '400'

const now = '2026-07-01T00:00:00.000Z'
const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    p1: {
      id: 'p1',
      title: '流式项目',
      path: '/tmp/pj-ask-stream-p1',
      order: 0,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null }],
      phases: [
        { id: 'ph1', seq: 1, branchId: 'main', title: '定方案', summary: '先把方案定下来', status: 'active', startedAt: '2026-06-01T00:00:00.000Z', endedAt: null, sessions: [], artifacts: [], manual: false, nextSteps: [], problems: [] },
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

let mode = 'ok'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const { apply } = await import('../index.js')
let route = null
const rows = new Map([['p1', { id: 'p1', path: '/tmp/pj-ask-stream-p1', title: '流式项目', sessionIds: [] }]])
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
  llm: {
    async listProviders() { return [{ id: 'deepseek', name: 'DeepSeek' }] },
    async listModels() { return [{ id: 'deepseek-chat', name: 'deepseek-chat' }] },
    async *stream() {
      if (mode === 'late') {
        // 首字节迟到 5 个闸门周期：旧实现会先回 200 再慢慢吐字，新实现必须 504。
        await sleep(600)
        yield { type: 'text-delta', text: '迟到' }
        yield { type: 'finish' }
        return
      }
      if (mode === 'hang') {
        // 永不吐字：总时长闸门必须兜住。
        await sleep(1200)
        yield { type: 'text-delta', text: '太晚了' }
        yield { type: 'finish' }
        return
      }
      if (mode === 'slowbody') {
        // 首字节很快，但后续块拖过总时长：应当先给出首块，再被总时长闸门截断。
        yield { type: 'text-delta', text: '开头' }
        await sleep(500)
        yield { type: 'text-delta', text: '结尾' }
        yield { type: 'finish' }
        return
      }
      yield { type: 'text-delta', text: '第一块' }
      yield { type: 'text-delta', text: '第二块' }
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

const q = encodeURIComponent('现在怎么样？')

test('R-8b 流式首字节超时：不再先回 200，而是 504 ask-timeout', async () => {
  mode = 'late'
  const before = journalDigest()
  const started = Date.now()
  const res = await call(`/api/ask?projectId=p1&branchId=main&stream=1&q=${q}`)
  const elapsed = Date.now() - started
  assert.equal(res.status, 504, res.text)
  assert.equal(res.json.ok, false)
  assert.equal(res.json.error, 'ask-timeout')
  assert.match(res.json.detail, /首字节超过/)
  // 闸门是 120ms，绝不能等到 provider 的 600ms。
  assert.ok(elapsed < 600, `流式必须被闸门截断，实测 ${elapsed}ms`)
  assert.equal(journalDigest(), before, '超时不能写 journal')
})

test('R-8b 流式总时长超时：首块之后被截断，流内写明已停止', async () => {
  mode = 'slowbody'
  const res = await call(`/api/ask?projectId=p1&branchId=main&stream=1&q=${q}`)
  assert.equal(res.status, 200, res.text)
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.ok(res.text.includes('开头'), res.text)
  assert.ok(res.text.includes('[已停止'), `超时要写进流里：${res.text}`)
  assert.ok(res.text.includes('未写入项目进展'), res.text)
})

test('R-8b 一直不吐字：流式同样被首字节闸门拦下', async () => {
  mode = 'hang'
  const res = await call(`/api/ask?projectId=p1&branchId=main&stream=1&q=${q}`)
  assert.equal(res.status, 504, res.text)
  assert.equal(res.json.error, 'ask-timeout')
})

test('R-8a 流式正常路径：首块与后续块按序拼成完整答案', async () => {
  mode = 'ok'
  const before = journalDigest()
  const res = await call(`/api/ask?projectId=p1&branchId=main&stream=1&q=${q}`)
  assert.equal(res.status, 200, res.text)
  assert.equal(res.text, '第一块第二块')
  assert.equal(journalDigest(), before, '问答不能写 journal')
})

test('R-8 非流式路径在同样的闸门下仍然可用（回退路径不打折）', async () => {
  mode = 'ok'
  const res = await call(`/api/ask?projectId=p1&branchId=main&q=${q}`)
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.answer, '第一块第二块')
  assert.equal(res.json.billed, true, 'R-9：如实标成会记账')
})

test('R-8 非流式首字节超时仍是 504（与流式同一套文案）', async () => {
  mode = 'late'
  const res = await call(`/api/ask?projectId=p1&branchId=main&q=${q}`)
  assert.equal(res.status, 504, res.text)
  assert.equal(res.json.error, 'ask-timeout')
})

// ---------------------------------------------------------------------------
// R-8a：客户端必须真的走流式，并且逐块渲染（不是拿一整段再一次性 setState）。
// client.js 不是 ESM，沿用其余客户端测试的手法：抽源码断言结构。
test('R-8a 客户端 runAsk 请求 stream=1，并在读循环里逐块 setState', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = source.indexOf('async function runAsk(')
  assert.ok(start > 0, 'client.js 里找不到 runAsk')
  const end = source.indexOf('function useStore(', start)
  const body = source.slice(start, end)

  assert.ok(body.includes('&stream=1'), '必须请求流式接口')
  assert.ok(body.includes('getReader()'), '必须用 ReadableStream reader 逐块读')
  const loopAt = body.indexOf('const step = await reader.read()')
  const setAt = body.indexOf('setState({ askBusy: true, askAnswer: answer })')
  assert.ok(loopAt > 0 && setAt > loopAt, 'setState 必须在读循环内部（首块到达即显示）')
  // 非流式仍保留为回退路径。
  assert.ok(body.includes('`${base}/api/ask?${query}`'), '必须保留非流式回退')
})

test('R-9 面板文案如实说明会计入 DSH 用量总计，不再宣称「不计账」', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // 「不计账」只允许出现在解释为什么不能这么说的注释里，不能出现在任何渲染给用户的字符串里。
  const offending = source
    .split('\n')
    .map((line, index) => ({ line: line.trim(), index }))
    .filter((item) => item.line.includes('不计账') && !item.line.startsWith('//'))
  assert.deepEqual(offending, [], 'client.js 的界面文案不能残留「不计账」的说法')
  assert.ok(source.includes('会计入 DSH 用量总计'), '必须如实标注会计入用量总计')
})
