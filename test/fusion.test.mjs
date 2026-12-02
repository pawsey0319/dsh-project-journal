/**
 * R-10：fusion 必须真的被消费，而不是只躺在审计字段里。
 *
 * 第一轮实现把「影响后续」的融合结果写进 phase.fusion 就结束了：
 * branchContext / buildSeed / steerTextFor 三处仍然只读 phase.summary 原文，
 * 于是「影响后续」和「只记录」在真正影响模型的地方没有区别。
 * 返工后三处都走 phaseIntent()：有 fusion 用融合摘要 + 影响范围 + 待确认，
 * 没有 fusion 才回落原文并明确标「未融合」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-fusion-'))

const store = await import('../journal-store.js')

const T = '2026-06-01T00:00:00.000Z'

function fixture(overrides = {}) {
  const state = store.emptyJournal()
  const project = store.ensureProject(state, { id: 'p1', title: '融合项目', path: '/tmp/pj-fusion-p1' }, 0)
  const phase = {
    id: 'ph-m',
    seq: 1,
    branchId: 'main',
    title: '人写的意图',
    summary: '用户随手写的原文，很短',
    status: 'active',
    startedAt: T,
    endedAt: null,
    sessions: [],
    artifacts: [],
    manual: true,
    impact: 'affect_future',
    nextSteps: [],
    problems: [],
    ...overrides,
  }
  project.phases.push(phase)
  return { state, project, phase }
}

const FUSION = {
  at: '2026-06-02T00:00:00.000Z',
  by: 'model',
  model: 'deepseek-chat',
  provider: 'deepseek',
  sessionId: 's1',
  summary: '先把导出补齐，再统一错误提示',
  scope: ['导出', '错误处理'],
  pending: ['是否需要兼容旧格式'],
}

test('R-10a 没有 fusion 时回落原文，并明确标「未融合」', () => {
  const { project } = fixture()
  const context = store.branchContext(project, 'main', 12)
  assert.ok(context.includes('用户随手写的原文'), context)
  assert.ok(context.includes('未融合'), context)
  assert.ok(!context.includes('已融合'), context)
})

test('R-10a 有 fusion 时上下文用融合摘要，不再用原文', () => {
  const { project } = fixture({ fusion: FUSION })
  const context = store.branchContext(project, 'main', 12)
  assert.ok(context.includes('先把导出补齐，再统一错误提示'), context)
  assert.ok(context.includes('已融合'), context)
  assert.ok(!context.includes('用户随手写的原文，很短'), `上下文里不该还出现原文：${context}`)
  assert.ok(context.includes('影响范围：导出 / 错误处理'), context)
  assert.ok(context.includes('待确认：是否需要兼容旧格式'), context)
})

test('R-10a 融合摘要为空时视为未融合（不把空串当真）', () => {
  const { project } = fixture({ fusion: { ...FUSION, summary: '   ' } })
  const context = store.branchContext(project, 'main', 12)
  assert.ok(context.includes('未融合'), context)
  assert.ok(context.includes('用户随手写的原文'), context)
})

test('R-10 phaseIntent：有 fusion 用 fusion，没有回落 summary，且 fused 标记准确', () => {
  const { phase } = fixture()
  const plain = store.phaseIntent(phase)
  assert.equal(plain.fused, false)
  assert.equal(plain.summary, '用户随手写的原文，很短')
  assert.deepEqual(plain.scope, [])

  const fused = store.phaseIntent({ ...phase, fusion: FUSION })
  assert.equal(fused.fused, true)
  assert.equal(fused.summary, '先把导出补齐，再统一错误提示')
  assert.deepEqual(fused.scope, ['导出', '错误处理'])
  assert.deepEqual(fused.pending, ['是否需要兼容旧格式'])
})

test('R-10 phaseIntentLine：未融合时把状态写进同一行', () => {
  const { phase } = fixture()
  assert.match(store.phaseIntentLine(phase), /未融合/)
  assert.match(store.phaseIntentLine({ ...phase, fusion: FUSION }), /先把导出补齐/)
  assert.doesNotMatch(store.phaseIntentLine({ ...phase, fusion: FUSION }), /未融合/)
})

test('R-10b buildSeed：影响后续阶段用融合后的目标与范围，不再只拿原文', async () => {
  // buildSeed 是 index.js 内部函数，从源码里抽出来跑（client/index 都不是 ESM 可 import 的纯函数集合）。
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const start = source.indexOf('  function buildSeed(project, phase) {')
  const end = source.indexOf('  async function createBranch(', start)
  assert.ok(start > 0 && end > start, '定位不到 buildSeed')
  const body = source.slice(start, end)
  const buildSeed = new Function('phaseImpact', 'phaseIntent', `${body}; return buildSeed`)(store.phaseImpact, store.phaseIntent)

  const project = { title: '融合项目', path: '/tmp/pj-fusion-p1' }
  const base = { seq: 1, title: '人写的意图', summary: '用户随手写的原文，很短', artifacts: [], nextSteps: [], problems: [] }

  const unfused = buildSeed(project, { ...base, manual: true, impact: 'affect_future' })
  assert.ok(unfused.includes('用户随手写的原文'), unfused)
  assert.ok(unfused.includes('融合状态：模型还没有归纳这条意图'), unfused)

  const fused = buildSeed(project, { ...base, manual: true, impact: 'affect_future', fusion: FUSION })
  // 「用户写的意图」保留原文，融合摘要单独成行——两者不能互相顶替。
  assert.ok(fused.includes('用户写的意图：用户随手写的原文，很短'), fused)
  assert.ok(fused.includes('模型融合后的目标：先把导出补齐，再统一错误提示'), fused)
  assert.ok(fused.includes('影响范围：导出 / 错误处理'), fused)
  assert.ok(fused.includes('待确认：是否需要兼容旧格式'), fused)

  // 自动阶段（非手动）完全不受影响，仍旧是「当时的目标：原文」。
  const auto = buildSeed(project, { ...base, manual: false })
  assert.ok(auto.includes('当时的目标：用户随手写的原文，很短'), auto)
})

test('R-10b steerTextFor：发给会话的指令用融合摘要，未融合时明说按字面理解', async () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const start = source.indexOf('  function steerTextFor(phase) {')
  const end = source.indexOf('  async function steerPhase(', start)
  assert.ok(start > 0 && end > start, '定位不到 steerTextFor')
  const body = source.slice(start, end)
  const steerTextFor = new Function('phaseIntent', `${body}; return steerTextFor`)(store.phaseIntent)

  const base = { title: '人写的意图', summary: '用户随手写的原文，很短', manual: true, impact: 'affect_future' }

  const unfused = steerTextFor(base)
  assert.ok(unfused.includes('用户随手写的原文'), unfused)
  assert.ok(unfused.includes('模型还没融合这条意图'), unfused)

  const fused = steerTextFor({ ...base, fusion: FUSION })
  assert.ok(fused.includes('先把导出补齐，再统一错误提示'), fused)
  assert.ok(fused.includes('影响范围：导出 / 错误处理'), fused)
  assert.ok(fused.includes('模型已融合'), fused)
  assert.ok(!fused.includes('用户随手写的原文，很短'), `已融合时不该回落到原文：${fused}`)
})
