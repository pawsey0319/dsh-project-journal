import assert from 'node:assert/strict'
import test from 'node:test'
import { parseModelJson } from '../index.js'

// 2026-12-02：两条长会话的首轮输出有 1642 / 2088 字，却被判「不是合法 JSON」。
// 实测是输出撞到 2400 token 上限被硬截断，残片里前面的阶段对象是完整的。
// 直接判失败等于把算出来的结果扔掉、再花一次钱重来。
test('完整 JSON 正常解析，不带 salvaged 标记', () => {
  const parsed = parseModelJson('{"phases":[{"title":"A"}]}')
  assert.equal(parsed.phases.length, 1)
  assert.equal(parsed.salvaged, undefined)
})

test('代码块围栏与前置解释都能剥掉', () => {
  assert.equal(parseModelJson('```json\n{"phases":[{"title":"A"}]}\n```').phases.length, 1)
  assert.equal(parseModelJson('好的，结果如下：{"phases":[{"title":"A"}]}').phases.length, 1)
})

test('截断在字符串中间：保留完整阶段，标记 salvaged', () => {
  const parsed = parseModelJson('{"phases":[{"title":"A"},{"title":"B","summary":"还没写完')
  assert.equal(parsed.phases.length, 1)
  assert.equal(parsed.phases[0].title, 'A')
  assert.equal(parsed.salvaged, true)
})

test('截断在键名或冒号后：同样保住前面的阶段', () => {
  for (const raw of ['{"phases":[{"title":"A"},{"title":', '{"phases":[{"title":"A"},']) {
    const parsed = parseModelJson(raw)
    assert.equal(parsed.phases.length, 1, raw)
    assert.equal(parsed.salvaged, true, raw)
  }
})

test('完全没有 JSON 结构与空阶段列表的边界', () => {
  assert.equal(parseModelJson('抱歉，我无法完成。'), null)
  assert.equal(parseModelJson(''), null)
  // 空 phases 是合法答案（模型认为这个会话没有阶段），不算解析失败
  assert.deepEqual(parseModelJson('{"phases":[]}').phases, [])
})

test('抢救出来的对象必须能通过 applySummary 的字段校验（phases 是数组）', () => {
  const parsed = parseModelJson('{"phases":[{"title":"A","problems":[]},{"title":"B","pro')
  assert.ok(Array.isArray(parsed.phases))
  assert.equal(typeof parsed.phases[0].title, 'string')
})

// 线上另一条失败：输出是**合法** JSON，但顶层用了 topic/correction 而不是 phases。
// 笼统的「不是合法 JSON」纠正不了它，得点名「缺 phases 数组」。
test('hasJsonObjectWithoutPhases 认出「合法但键名不对」', async () => {
  const { hasJsonObjectWithoutPhases } = await import('../index.js')
  assert.equal(hasJsonObjectWithoutPhases('{"topic":"SSD","correction":{"a":1}}'), true)
  assert.equal(hasJsonObjectWithoutPhases('```json\n{"phases":[{"title":"A"}]}\n```'), false)
  assert.equal(hasJsonObjectWithoutPhases('{"phases":[]}'), false)
  assert.equal(hasJsonObjectWithoutPhases('不是 JSON'), false)
  assert.equal(hasJsonObjectWithoutPhases('被截断了 {"topic":"SSD","corr'), false)
})
