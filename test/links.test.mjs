/**
 * R19 链接 / 本地文件正反用例 + 打开路由的越界校验。
 *
 * 纯函数部分从 client.js 抽源码跑（不另抄一份）；路由部分走真实 resource。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdirSync, writeFileSync, symlinkSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const here = new URL('../client.js', import.meta.url)
const source = readFileSync(here, 'utf8')

function sliceFrom(marker, stopMarker) {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `client.js 里找不到标记：${marker}`)
  const end = stopMarker === null ? source.length : source.indexOf(stopMarker, start)
  assert.ok(end > start, `client.js 里找不到结束标记：${stopMarker}`)
  return source.slice(start, end)
}

const region = sliceFrom('// 0.6.0 R19：把纯文本切成', 'function currentPhase(')
const { richTextTokens, trimTrailing, isSafeLocalPath } = new Function(
  `${region}\nreturn { richTextTokens, trimTrailing, isSafeLocalPath }`,
)()

const pick = (tokens) => tokens.filter((token) => token.type !== 'text')

test('R19 链接逐字保持：query 与 fragment 都在', () => {
  const tokens = pick(richTextTokens('见 https://example.com/a?q=1#x 结束'))
  assert.equal(tokens.length, 1)
  assert.equal(tokens[0].type, 'url')
  assert.equal(tokens[0].value, 'https://example.com/a?q=1#x')
})

test('R19 中文黏连：URL 后面的汉字不进链接', () => {
  const tokens = pick(richTextTokens('地址 https://example.com/a#x中文说明下面还有字'))
  assert.equal(tokens.length, 1)
  assert.equal(tokens[0].value, 'https://example.com/a#x')
})

test('R19 中文全角标点也要截断', () => {
  const tokens = pick(richTextTokens('看（https://example.com/a）这个'))
  assert.equal(tokens[0].value, 'https://example.com/a')
})

test('R19 句末英文标点不算链接的一部分', () => {
  const tokens = pick(richTextTokens('打开 https://example.com/a.'))
  assert.equal(tokens[0].value, 'https://example.com/a')
})

test('R19 本地路径：~/ 与绝对路径都能识别', () => {
  const tokens = pick(richTextTokens('产物在 ~/docs/report.md 和 /tmp/pj/a.docx 两处'))
  assert.deepEqual(tokens.map((token) => token.value), ['~/docs/report.md', '/tmp/pj/a.docx'])
  assert.ok(tokens.every((token) => token.type === 'path'))
})

test('R19 路径穿越不生成可点击入口', () => {
  const tokens = pick(richTextTokens('坏路径 ../escape/secret.txt 和 /Users/a/../b/x.md'))
  assert.equal(tokens.length, 0, `不该出现可点入口：${JSON.stringify(tokens)}`)
  assert.equal(isSafeLocalPath('../escape'), false)
  assert.equal(isSafeLocalPath('~/a.md'), true)
})

test('R19 URL 里的路径片段不会被再切一次', () => {
  const tokens = pick(richTextTokens('https://example.com/Users/a/b.md'))
  assert.equal(tokens.length, 1)
  assert.equal(tokens[0].type, 'url')
})

test('R19 没有链接时返回纯文本 token', () => {
  const tokens = richTextTokens('就是一句普通的中文，没有链接')
  assert.equal(pick(tokens).length, 0)
  assert.equal(tokens.map((token) => token.value).join(''), '就是一句普通的中文，没有链接')
})

test('R19 空白输入返回空数组（不崩）', () => {
  assert.deepEqual(richTextTokens(''), [])
  assert.deepEqual(richTextTokens(null), [])
  assert.deepEqual(richTextTokens(undefined), [])
})

// ---- 打开路由：越界一律拒绝 ----

const home = mkdtempSync(join(tmpdir(), 'pj-r19-'))
process.env.HOME = home
// 测试里不真的拉起 Finder（真跑会在 CI/无人值守环境弹窗）。
process.env.DSH_PROJECT_JOURNAL_NO_OPEN = '1'
const projectPath = join(home, 'proj')
const outsideDir = join(home, 'outside')
mkdirSync(join(home, '.dsh', 'project-journal'), { recursive: true })
mkdirSync(join(projectPath, 'docs'), { recursive: true })
mkdirSync(outsideDir, { recursive: true })
writeFileSync(join(projectPath, 'docs', 'a.md'), '# a\n')
writeFileSync(join(outsideDir, 'secret.md'), 'secret\n')
try {
  symlinkSync(join(outsideDir, 'secret.md'), join(projectPath, 'link.md'))
} catch {
  // 某些文件系统不允许建软链接：下面那条断言会自行跳过。
}

writeFileSync(
  join(home, '.dsh', 'project-journal', 'journal.json'),
  JSON.stringify({
    version: 3,
    updatedAt: '2026-01-01T00:00:00.000Z',
    config: {},
    sessions: {},
    projects: {
      p1: { id: 'p1', title: '项目一', path: projectPath, order: 0, branchId: 'main', activeBranchId: 'main', createdAt: '2026-01-01T00:00:00.000Z', phases: [], branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: 0, status: 'active' }] },
      p2: { id: 'p2', title: '项目二', path: outsideDir, order: 1, branchId: 'main', activeBranchId: 'main', createdAt: '2026-01-01T00:00:00.000Z', phases: [], branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: 0, status: 'active' }] },
    },
  }),
)

const { apply } = await import('../index.js')
const routes = []
const ctx = {
  webServer: { register: (options) => routes.push(options.resource) },
  effect: (run) => { const dispose = run(); if (typeof dispose === 'function') return dispose; return undefined },
  on: () => {},
  get: (key) => {
    if (key === 'storageDomain') {
      return {
        get: () => ({ get: () => ({ workspaceIds: ['p1', 'p2'], archivedSessionIds: [] }), update: () => {}, table: () => ({ get: () => null, entries: () => [] }) }),
        table: () => ({ get: () => null, entries: () => [] }),
      }
    }
    if (key === 'sessionQuery') return { listSessions: async () => [], readTitle: async () => null, readSession: async () => ({ events: [] }) }
    if (key === 'llm') return { listProviders: () => [], listModels: () => [] }
    return undefined
  },
}
apply(ctx)
const route = routes[0]
const call = (path) => route(new Request(`http://127.0.0.1:1/x-journal${path}`))

test('R19 打开：项目内相对路径可以（返回真实路径）', async () => {
  const res = await call('/api/artifact/open?projectId=p1&name=docs/a.md')
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  assert.equal(body.ok, true)
  assert.equal(body.path, realpathSync(join(projectPath, 'docs', 'a.md')))
})

test('R19 打开：裸文件名递归命中也要在项目根内', async () => {
  const res = await call('/api/artifact/open?projectId=p1&name=a.md')
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  assert.equal(body.path, realpathSync(join(projectPath, 'docs', 'a.md')))
})

test('R19 打开：别的项目的绝对路径被拒（0.5.x 会放行）', async () => {
  const res = await call(`/api/artifact/open?projectId=p1&name=${encodeURIComponent(join(outsideDir, 'secret.md'))}`)
  const body = await res.json()
  assert.equal(res.status, 403, JSON.stringify(body))
  assert.equal(body.error, 'outside-project')
})

test('R19 打开：../ 穿越被拒', async () => {
  const res = await call('/api/artifact/open?projectId=p1&name=../outside/secret.md')
  const body = await res.json()
  assert.notEqual(res.status, 200, JSON.stringify(body))
})

test('R19 打开：软链接指向项目外被拒', async (t) => {
  const res = await call('/api/artifact/open?projectId=p1&name=link.md')
  const body = await res.json()
  if (body.error === 'not-found') {
    t.diagnostic('这个文件系统没能建软链接，跳过')
    return
  }
  assert.equal(res.status, 403, JSON.stringify(body))
})

test('R19 打开：空名/空字节给 4xx', async () => {
  const empty = await call('/api/artifact/open?projectId=p1&name=')
  assert.equal(empty.status, 404)
  const nul = await call(`/api/artifact/open?projectId=p1&name=${encodeURIComponent('a\u0000b')}`)
  assert.ok(nul.status === 400 || nul.status === 404, String(nul.status))
})

test('R19 打开：项目不存在给 404', async () => {
  const res = await call('/api/artifact/open?projectId=nope&name=a.md')
  assert.equal(res.status, 404)
})
