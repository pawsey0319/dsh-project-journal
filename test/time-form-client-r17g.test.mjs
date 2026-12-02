/**
 * R17g 客户端纯函数测试：手填时间的输入解析与倒挂拦截。
 *
 * 服务端已经有 `bad-time` / `inverted-time` 两道门（见 time-manual-r17g.test.mjs），
 * 但用户是在输入框里打字的：如果客户端把 `2026-12-02 20:30` 解析失败、或者把倒挂放过去，
 * 用户会看到一次「保存成功」式的闪动然后什么也没改，反而更难排查。
 * 所以两面都要锁：能解析的打字格式、解析不了的明确报错、倒挂不提交。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const source = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8')

function sliceFrom(marker, stopMarker) {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `client.js 里找不到标记：${marker}`)
  const end = stopMarker === null ? source.length : source.indexOf(stopMarker, start)
  assert.ok(end > start, `client.js 里找不到结束标记：${stopMarker}`)
  return source.slice(start, end)
}

const region = sliceFrom('    function toEpoch(text) {', '    function TimeForm(')
const { toEpoch, toInputText } = new Function(`${region}\nreturn { toEpoch, toInputText }`)()

test('留空 = 明确清成未知（ok:true + value:null，不是报错）', () => {
  assert.deepEqual(toEpoch(''), { ok: true, value: null })
  assert.deepEqual(toEpoch('   '), { ok: true, value: null })
})

test('`YYYY-MM-DD HH:mm` 这种常用写法必须能解析（空格版本，Safari 上 Date.parse 会拒）', () => {
  const parsed = toEpoch('2026-12-02 20:30')
  assert.equal(parsed.ok, true)
  assert.equal(typeof parsed.value, 'string')
  assert.match(parsed.value, /^2026-12-02T/)
})

test('`YYYY-MM-DD` 与 ISO 串同样接受', () => {
  assert.equal(toEpoch('2026-12-02').ok, true)
  assert.equal(toEpoch('2026-12-02T20:30:00.000Z').ok, true)
})

test('解析不了就明确报错，并且把用户输入原样回显（不静默当成空）', () => {
  const parsed = toEpoch('昨天下午')
  assert.equal(parsed.ok, false)
  assert.match(String(parsed.error), /看不懂这个时间/)
  assert.match(String(parsed.error), /昨天下午/)
})

test('回显格式与输入格式一致：toInputText 产出 `YYYY-MM-DD HH:mm`，能被 toEpoch 再解析回来', () => {
  const text = toInputText(Date.parse('2026-12-02T12:30:00.000Z'))
  assert.match(text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  const again = toEpoch(text)
  assert.equal(again.ok, true)
  assert.equal(again.value, '2026-12-02T12:30:00.000Z')
})

test('null/undefined 渲染成空串（空 = 未知，不是 1970）', () => {
  assert.equal(toInputText(null), '')
  assert.equal(toInputText(undefined), '')
  assert.equal(toInputText(Number.NaN), '')
})

test('TimeForm 提交前先自查倒挂，且失败时不发请求', () => {
  const body = sliceFrom('    function TimeForm(', '    function ProblemForm(')
  // 顺序断言：先比对两端时间，再 setBusy(true) / api(...)。反过来的话，用户会看到
  // 「保存中」闪一下然后错误提示，像是网络问题而不是自己填错了。
  const compareAt = body.indexOf('Date.parse(endParsed.value) < Date.parse(startParsed.value)')
  const busyAt = body.indexOf('setBusy(true)')
  const apiAt = body.indexOf("api('/api/phase'")
  assert.ok(compareAt > 0, 'TimeForm 里应有倒挂比较')
  assert.ok(busyAt > compareAt, '倒挂比较必须发生在进入提交态之前')
  assert.ok(apiAt > busyAt, '只有通过自查才允许发请求')
  assert.match(body, /没有保存/, '倒挂时的提示要说明「没有保存」')
})

test('TimeForm 的留空说明明确写「不是不改」，避免用户误以为清空等于跳过', () => {
  const body = sliceFrom('    function TimeForm(', '    function ProblemForm(')
  assert.match(body, /留空表示明确清成未知/)
})
