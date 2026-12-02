/**
 * R17 面板侧时间显示回归测试。
 *
 * 与 routes 测试同一手法：**从 client.js 抽源码来跑**，而不是另抄一份实现——
 * 抄一份只能证明测试自洽，抽源码才能在函数被删/改跑偏时真的失败。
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

const region = sliceFrom('// 0.6.0 R17：历史阶段的 startedAt 大多是 number', 'function currentPhase(')
const { timeText, phaseTimeParts, timeSourceText } = new Function(
  `${region}\nreturn { timeText, phaseTimeParts, timeSourceText }`,
)()

test('timeText：number 型历史时间不再渲染成空串（0.6.0 之前的真实故障）', () => {
  const text = timeText(1760000000000)
  assert.notEqual(text, '', 'number 型 startedAt 必须能显示')
  assert.match(text, /\d{2}:\d{2}/)
})

test('timeText：ISO 字符串 / Date / 非法 / 空 四种输入', () => {
  assert.notEqual(timeText('2026-01-02T03:04:05.000Z'), '')
  assert.notEqual(timeText(new Date(1760000000000)), '')
  assert.equal(timeText('不是时间'), '')
  assert.equal(timeText(''), '')
  assert.equal(timeText(null), '')
  assert.equal(timeText(undefined), '')
})

test('phaseTimeParts：缺失时间写「时间未知 / 未结束」，绝不留空', () => {
  const missing = phaseTimeParts({ timeMeta: { startedAt: null, endedAt: null, startedSource: 'missing', endedSource: 'missing' } })
  assert.equal(missing.startText, '时间未知')
  assert.equal(missing.endText, '未结束')
  assert.equal(missing.startMissing, true)
  assert.equal(missing.endMissing, true)
  assert.equal(missing.startSource, '缺失')
})

test('phaseTimeParts：真实时间同时给出可读时间与来源标签', () => {
  const parts = phaseTimeParts({
    timeMeta: { startedAt: 1760000000000, endedAt: 1760003600000, startedSource: 'stored', endedSource: 'event' },
  })
  assert.match(parts.startText, /\d{2}:\d{2}/)
  assert.equal(parts.startSource, '已存')
  assert.equal(parts.endSource, '会话事件')
  assert.equal(parts.startMissing, false)
})

test('phaseTimeParts：老数据没有 timeMeta 也不崩，且不谎报有时间', () => {
  const parts = phaseTimeParts({ startedAt: 1760000000000 })
  assert.equal(parts.startText, '时间未知', '没有 timeMeta 就别猜，明确说未知')
  assert.equal(parts.endText, '未结束')
  assert.equal(phaseTimeParts(null).startText, '时间未知')
})

test('timeSourceText：五种来源都有中文文案，未知来源回落「缺失」', () => {
  assert.equal(timeSourceText('event'), '会话事件')
  assert.equal(timeSourceText('stored'), '已存')
  assert.equal(timeSourceText('inferred'), '推断')
  assert.equal(timeSourceText('missing'), '缺失')
  assert.equal(timeSourceText('session-lastSummarized'), '末次归纳')
  assert.equal(timeSourceText('随便什么'), '缺失')
})

test('时间线节点确实用了 phaseTimeParts（不是留着一份死代码）', () => {
  assert.match(source, /const time = phaseTimeParts\(item\)/, '时间线节点必须调用 phaseTimeParts')
  assert.match(source, /开始 \$\{time\.startText\}/, '节点上要显示开始时间')
  assert.match(source, /结束 \$\{time\.endText\}/, '节点上要显示结束时间')
})

test('summaryMetaText 用 timeText 格式化，number 型 at 不再显示「时间未知」', () => {
  const metaRegion = sliceFrom('const AUTHOR_TEXT = { model:', '// B1/B2：每张阶段卡')
  const { summaryMetaText } = new Function(`${region}\n${metaRegion}\nreturn { summaryMetaText }`)()
  const numeric = summaryMetaText({ by: 'model', at: 1760000000000, model: 'm' })
  assert.doesNotMatch(numeric, /时间未知/)
  const empty = summaryMetaText({ by: 'unknown', at: null })
  assert.match(empty, /时间未知/)
})
