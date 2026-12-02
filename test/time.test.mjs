import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// journal-store 在 import 时用 homedir() 定目录，所以先改 HOME 再动态 import。
process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-time-'))
const store = await import('../journal-store.js')

/** 造一组「number / ISO / null」混排的阶段，专测排序口径（R17 验收 B①）。 */
function mixedPhases() {
  const base = 1760000000000
  return [
    // ISO 但比所有 number 都更早：旧实现会把 ISO 排到最后，这里必须排最前。
    { id: 'iso-early', seq: 9, title: 'ISO 最早', status: 'done', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: '2025-01-02T03:04:05.000Z', endedAt: '2025-01-02T04:04:05.000Z' },
    { id: 'num-mid', seq: 8, title: '数字中段', status: 'done', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: base + 5000, endedAt: base + 9000 },
    { id: 'iso-late', seq: 7, title: 'ISO 最晚', status: 'active', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: '2026-06-07T08:09:10.000Z', endedAt: null },
    { id: 'num-early', seq: 6, title: '数字最早', status: 'done', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: base, endedAt: base + 1000 },
    { id: 'none-a', seq: 5, title: '没有时间 A', status: 'planned', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: null, endedAt: null },
    { id: 'none-b', seq: 4, title: '没有时间 B', status: 'planned', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [] },
  ]
}

function withProject() {
  const state = store.emptyJournal()
  const item = store.ensureProject(state, { id: 'p1', title: '时间测试', path: '/tmp/pj-time-project' }, 0)
  return { state, project: item }
}

test('normalizeTimestamp：number / ISO / 非法 / 缺失 四种输入', () => {
  assert.equal(store.normalizeTimestamp(1760000000000), 1760000000000)
  assert.equal(store.normalizeTimestamp('2025-01-02T03:04:05.000Z'), Date.parse('2025-01-02T03:04:05.000Z'))
  assert.equal(store.normalizeTimestamp(''), null)
  assert.equal(store.normalizeTimestamp('不是时间'), null)
  assert.equal(store.normalizeTimestamp(null), null)
  assert.equal(store.normalizeTimestamp(undefined), null)
  assert.equal(store.normalizeTimestamp(Number.NaN), null)
})

test('resequence 按归一化时间排序：ISO 与 number 混排不乱序，也不再走字典序', () => {
  const { project } = withProject()
  project.phases = mixedPhases()
  store.resequence(project)
  const live = project.phases.filter((phase) => phase.deletedAt === undefined || phase.deletedAt === null)
  assert.deepEqual(live.map((phase) => phase.id), ['iso-early', 'num-early', 'num-mid', 'iso-late', 'none-a', 'none-b'])
  assert.deepEqual(live.map((phase) => phase.seq), [1, 2, 3, 4, 5, 6])
})

test('resequence 不伪造先后：同一时间戳的阶段保持原数组顺序（稳定 tie-break）', () => {
  const { project } = withProject()
  const same = 1760000000000
  project.phases = [
    { id: 'a', seq: 1, title: 'A', status: 'done', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: same },
    { id: 'b', seq: 2, title: 'B', status: 'done', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: same },
    { id: 'c', seq: 3, title: 'C', status: 'done', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: same },
  ]
  store.resequence(project)
  assert.deepEqual(project.phases.map((phase) => phase.id), ['a', 'b', 'c'])
  // 反过来的输入也必须保持输入顺序，不能反转。
  project.phases = [...project.phases].reverse()
  store.resequence(project)
  const after = project.phases.map((phase) => phase.id)
  assert.ok(after.indexOf('c') < after.indexOf('b'), `同值阶段应保持进入排序前的相对顺序：${after.join(',')}`)
  assert.ok(after.indexOf('b') < after.indexOf('a'), `同值阶段应保持进入排序前的相对顺序：${after.join(',')}`)
})

test('resequence 排序不看 startedAt 的字符串形态（回归：旧 localeCompare 会把 ISO 排到最后）', () => {
  const { project } = withProject()
  project.phases = [
    { id: 'num', seq: 1, title: '数字', status: 'done', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: 1760000000000 },
    { id: 'iso', seq: 2, title: 'ISO', status: 'done', branchId: 'main', problems: [], nextSteps: [], artifacts: [], sessions: [], startedAt: '2020-01-01T00:00:00.000Z' },
  ]
  store.resequence(project)
  assert.deepEqual(project.phases.map((phase) => phase.id), ['iso', 'num'])
  // 同一份数据用字符串比较就是相反结论：确认生产实现没有偷偷用回 localeCompare。
  const byString = ['num', 'iso'].sort((left, right) => String(left === 'num' ? 1760000000000 : '2020-01-01T00:00:00.000Z').localeCompare(String(right === 'num' ? 1760000000000 : '2020-01-01T00:00:00.000Z')))
  assert.deepEqual(byString, ['num', 'iso'])
})

test('phaseTimelineTime：startedAt 优先，缺失退到 endedAt/createdAt，全缺为 null', () => {
  assert.equal(store.phaseTimelineTime({ startedAt: 1000, endedAt: 2000 }), 1000)
  assert.equal(store.phaseTimelineTime({ startedAt: null, endedAt: 2000 }), 2000)
  assert.equal(store.phaseTimelineTime({ startedAt: null, endedAt: null, createdAt: 3000 }), 3000)
  assert.equal(store.phaseTimelineTime({}), null)
})

test('phaseTimeMeta：来源标出 stored / missing，不动原始字段', () => {
  const phase = { id: 'ph', startedAt: 1760000000000, endedAt: '2026-02-03T04:05:06.000Z' }
  const meta = store.phaseTimeMeta(phase)
  assert.equal(meta.startedSource, 'stored')
  assert.equal(meta.endedSource, 'stored')
  assert.equal(meta.startedAt, 1760000000000)
  assert.equal(meta.timelineAt, 1760000000000)
  const empty = store.phaseTimeMeta({ id: 'ph2' })
  assert.equal(empty.startedSource, 'missing')
  assert.equal(empty.endedSource, 'missing')
  assert.equal(empty.timelineAt, null)
})

test('phaseTimeMeta：回填写入的 timeMeta 来源被读出来', () => {
  const phase = { id: 'ph', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T01:00:00.000Z', timeMeta: { v: 1, startedSource: 'event', endedSource: 'session-lastSummarized' } }
  const meta = store.phaseTimeMeta(phase)
  assert.equal(meta.startedSource, 'event')
  assert.equal(meta.endedSource, 'session-lastSummarized')
})

test('phaseSummaryMeta：number 型历史时间也能读出来，不再一律落成时间未知', () => {
  const numberStart = { id: 'ph', startedAt: 1760000000000, manual: false }
  const meta = store.phaseSummaryMeta(numberStart)
  assert.equal(meta.inferred, true)
  assert.equal(meta.at, new Date(1760000000000).toISOString())

  const isoStart = { id: 'ph2', startedAt: '2026-01-02T03:04:05.000Z', updatedAt: '2026-01-02T03:04:05.000Z' }
  assert.equal(store.phaseSummaryMeta(isoStart).at, '2026-01-02T03:04:05.000Z')

  // 阶段完全没有任何时间：才是真的「时间未知」。
  assert.equal(store.phaseSummaryMeta({ id: 'ph3' }).at, null)

  // 写了 summaryMeta 且 at 是数字：也要能读。
  const numericMeta = store.phaseSummaryMeta({ id: 'ph4', summaryMeta: { v: 1, by: 'model', at: 1760000000000, model: 'm' } })
  assert.equal(numericMeta.inferred, false)
  assert.equal(numericMeta.at, new Date(1760000000000).toISOString())
})

test('phaseBrief 带 timeMeta，同时保留旧的 startedAt/endedAt 原样', () => {
  const phase = { id: 'ph', seq: 1, title: 't', summary: 's', status: 'done', startedAt: 1760000000000, endedAt: null, sessions: [], artifacts: [], problems: [], nextSteps: [] }
  const brief = store.phaseBrief(phase, '/tmp/pj-time-project')
  assert.equal(brief.startedAt, 1760000000000, '旧字段必须原样保留，供老客户端读取')
  assert.equal(brief.endedAt, null)
  assert.equal(brief.timeMeta.startedAt, 1760000000000)
  assert.equal(brief.timeMeta.startedSource, 'stored')
  assert.equal(brief.timeMeta.endedSource, 'missing')
})

test('duplicateStartCount：识别「一批阶段共用同一个开始时间」', () => {
  const phases = [
    { startedAt: 1760000000000 },
    { startedAt: 1760000000000 },
    { startedAt: 1760000000000 },
    { startedAt: 1760000001000 },
    { startedAt: null },
  ]
  assert.equal(store.duplicateStartCount(phases), 3)
  assert.equal(store.duplicateStartCount([]), 0)
})

test('branchStats 暴露 duplicateStarts，供界面提示「同一批时间戳」', () => {
  const state = store.emptyJournal()
  const project = store.ensureProject(state, { id: 'p1', title: '同批时间', path: '/tmp/pj-time-batch' }, 0)
  const same = 1794329792586
  for (const id of ['a', 'b', 'c']) {
    project.phases.push({ id, seq: project.phases.length + 1, branchId: 'main', title: id, summary: '', status: 'done', startedAt: same, endedAt: null, sessions: [], artifacts: [], manual: false, nextSteps: [], problems: [] })
  }
  project.phases.push({ id: 'd', seq: 4, branchId: 'main', title: 'd', summary: '', status: 'done', startedAt: 1794329800000, endedAt: null, sessions: [], artifacts: [], manual: false, nextSteps: [], problems: [] })
  assert.equal(store.branchStats(project, 'main').duplicateStarts, 3)

  const empty = store.emptyJournal()
  const solo = store.ensureProject(empty, { id: 'p2', title: '单条', path: '/tmp/pj-time-solo' }, 0)
  assert.equal(store.branchStats(solo, 'main').duplicateStarts, 0)
})
