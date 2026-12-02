/**
 * 0.6.0 验收返工（docs/research/journal-0.6-verify.md §8）的界面侧回归。
 *
 * 与 time-client/links 测试同一手法：**从 client.js 抽源码来跑**。
 * 抽源码而不是另抄一份，这样函数被删掉或改跑偏时会真的失败。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function sliceFrom(marker, stopMarker) {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `client.js 里找不到标记：${marker}`)
  const end = stopMarker === null ? source.length : source.indexOf(stopMarker, start)
  assert.ok(end > start, `client.js 里找不到结束标记：${stopMarker}`)
  return source.slice(start, end)
}

// R-3：提问前的本地预检。
const askRegion = sliceFrom('// 0.6.0 返工 R-3', 'async function runAsk(')
const { askQueryLength, askQueryTooLong, ASK_QUERY_LIMIT } = new Function(
  `${askRegion}\nreturn { askQueryLength, askQueryTooLong, ASK_QUERY_LIMIT }`,
)()

test('R-3：阈值低于宿主约 16KB 的上限，留出余量', () => {
  assert.equal(typeof ASK_QUERY_LIMIT, 'number')
  assert.ok(ASK_QUERY_LIMIT < 16000, '必须低于宿主 URL 上限，否则照样撞 431')
  assert.ok(ASK_QUERY_LIMIT >= 8000, '也不能低到误伤正常的长问题')
})

test('R-3：中文问题按编码后长度预检（1800 CJK 会撞宿主上限，必须在本地就拦住）', () => {
  const short = '这条分支现在卡在哪？'
  assert.equal(askQueryTooLong(short), false)
  // 1800 个汉字经 encodeURIComponent 约 16.2KB —— 正是 verifier 撞到 431 的尺寸。
  const heavy = '卡'.repeat(1800)
  assert.ok(askQueryLength(heavy) > 16000)
  assert.equal(askQueryTooLong(heavy), true, '超长问题必须在发请求前就判为过长')
  // 恰好等于阈值的仍放行（边界只拒绝真正超出的）。
  const boundary = 'a'.repeat(ASK_QUERY_LIMIT)
  assert.equal(askQueryLength(boundary), ASK_QUERY_LIMIT)
  assert.equal(askQueryTooLong(boundary), false)
  assert.equal(askQueryTooLong('a'.repeat(ASK_QUERY_LIMIT + 1)), true)
})

test('R-3：预检发生在发请求之前（runAsk 里先判后 fetch）', () => {
  const run = sliceFrom('async function runAsk(', 'function useStore(')
  const guardAt = run.indexOf('askQueryTooLong(question)')
  const fetchAt = run.indexOf('await fetch(')
  assert.ok(guardAt >= 0, 'runAsk 里必须有过长预检')
  assert.ok(fetchAt > guardAt, '预检必须在 fetch 之前，超长时一个请求都不发')
})

// R-2：左栏计数跟随当前选中的分支。
// 从 confidenceOf 开始抽：branchCounts 依赖它判断「有原话 / 推测」。
const countsRegion = sliceFrom('// t26 ②：只有带原话的问题才算', 'function gapSummaryText(')
const { branchPhasesOf, branchCounts, problemOpenCount, inferredOpenCount } = new Function(
  `${countsRegion}\nreturn { branchPhasesOf, branchCounts, problemOpenCount, inferredOpenCount }`,
)()

function fixture() {
  return {
    id: 'p1',
    activeBranchId: 'main',
    branches: [
      { id: 'main', title: '主线', fromPhaseId: null, fromSeq: 0, status: 'active' },
      { id: 'b1', title: '岔路一', fromPhaseId: 'ph2', fromSeq: 2, status: 'active' },
    ],
    phases: [
      { id: 'ph1', seq: 1, branchId: 'main', status: 'done', problems: [{ statement: 'm1', status: 'open', quote: '原话' }], nextSteps: ['收尾一'] },
      { id: 'ph2', seq: 2, branchId: 'main', status: 'done', problems: [], nextSteps: [] },
      { id: 'ph3', seq: 3, branchId: 'main', status: 'active', problems: [{ statement: 'm2', status: 'open', quote: '原话' }], nextSteps: ['收尾三'] },
      { id: 'pb1', seq: 1, branchId: 'b1', status: 'done', problems: [], nextSteps: [] },
      { id: 'pb2', seq: 2, branchId: 'b1', status: 'active', problems: [{ statement: 'b1', status: 'open', quote: '' }], nextSteps: ['分支收尾'] },
    ],
  }
}

test('R-2：计数按传入的分支算，不再回落 activeBranchId', () => {
  const project = fixture()
  assert.equal(branchPhasesOf(project, 'main').length, 3)
  assert.equal(branchPhasesOf(project, 'b1').length, 2)
  assert.equal(branchCounts(project, 'main').open, 2)
  assert.equal(branchCounts(project, 'b1').open, 0, 'b1 的唯一未解决问题没有原话，只算推测')
  assert.equal(problemOpenCount(project, 'b1'), 0)
  assert.equal(inferredOpenCount(project, 'b1'), 1)
  assert.equal(branchCounts(project, 'b1').nextSteps, 1)
  // 显式传分支时不能读 activeBranchId 的口径（两边数字必须不同，否则测试没意义）。
  assert.notEqual(branchCounts(project, 'main').open, branchCounts(project, 'b1').open)
})

test('R-2：服务端给了 branchStats 时优先用服务端口径', () => {
  const project = fixture()
  project.branchStats = { main: { branchId: 'main', phaseCount: 3, open: 9, openInferred: 0, nextSteps: 9 }, b1: { branchId: 'b1', phaseCount: 2, open: 1, openInferred: 0, nextSteps: 1 } }
  assert.equal(branchCounts(project, 'b1').open, 1)
  assert.equal(branchCounts(project, 'main').open, 9)
})

test('R-2：左栏项目副标题按当前选中的分支取数（branchSelected，而不是 activeBranchId）', () => {
  const rail = sliceFrom("h('div', { className: 'pj-rail-list' }", "h('div', { className: 'pj-rail-foot' }")
  // 注释里会原样提到旧写法，先剥掉行注释再断言「实际代码里没有不带分支的调用」。
  const railCode = rail.split('\n').map((line) => line.replace(/\/\/.*$/, '')).join('\n')
  assert.match(railCode, /const railBranch = branchSelected\(project\)/, '左栏必须解析当前选中的分支')
  assert.match(railCode, /projectChain\(project, railBranch\)/, '阶段数必须按该分支的时间线节点算，才能和中栏对齐')
  assert.match(railCode, /problemOpenCount\(project, railBranch\)/, '未解决计数也必须按该分支算')
  assert.equal(railCode.includes('branchCounts(project)'), false, '不能再不带分支调 branchCounts（会回落 activeBranchId）')
  assert.equal(railCode.includes('problemOpenCount(project)'), false, '不能再不带分支调 problemOpenCount')
})

test('R-2：左栏阶段数 = 中栏节点数（主线前缀 + 本分支），不是只剩自有阶段', () => {
  // 把 projectChain 抽出来，验证两条线的数字确实一致。
  const chainRegion = sliceFrom('// 0.5.0 UI：一条分支在界面上的阶段序列', 'function nextCount(')
  const { projectChain } = new Function(`${chainRegion}\nreturn { projectChain }`)()
  const project = fixture()
  assert.equal(projectChain(project, 'main').chain.length, 3)
  // b1 从主线第 2 段分叉：节点 = 主线前缀 1 条 + 本分支 2 条 = 3，与中栏一致。
  assert.equal(projectChain(project, 'b1').chain.length, 3)
  assert.notEqual(projectChain(project, 'b1').chain.length, branchPhasesOf(project, 'b1').length)
})

// R-5：归档口径要在界面上说清楚「有界」。
test('R-5：可能性页签写明每阶段归档只保留最近 20 条', () => {
  assert.match(source, /归档每阶段只保留最近 20 条/)
  assert.match(source, /不是无损保存/)
})
