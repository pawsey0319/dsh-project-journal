/**
 * R-22b 回归测试：流式问答复用「一次模型调用」。
 *
 * 0.6.0 的真实故障（docs/research/journal-0.6-verify-final.md §12 R-22b）：
 * 首字节闸门让 `stream=1` 返回 504 后，面板把它当成「流式没跑起来」，于是**又发一次**
 * 不带 stream 的请求 —— 同一个问题被模型答两次、按宿主口径计费两次，用户还要多等一倍
 * （实测 statusMs=8068，stub 记录 2 次 /v1/chat/completions）。
 *
 * 做法与 time-client 一样：从 client.js 抽 `runAsk` 真实源码来跑，桩掉 fetch/setState/beacon，
 * 断言「发出去几次请求」和「模型被调几次」。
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

// 只抽 runAsk 本身（它内部自包含 askFailure），不碰组件与 store。
const region = sliceFrom('    async function runAsk(project, branchId) {', '\n    function useStore(')

/**
 * 搭一个最小运行环境：把 runAsk 需要的 store / setState / beacon / ensureBase /
 * abortAsk / askQueryTooLong / askQueryLength / ASK_QUERY_LIMIT / uslice 全部注入。
 * fetch 由调用方提供，并记录每一次请求的 URL。
 */
function makeHarness(fetchImpl) {
  const calls = []
  const states = []
  const beacons = []
  const store = { askQuestion: '现在卡在哪', askBusy: false, askTimer: null, askAnswer: '', askError: null }
  const helpers = {
    store,
    setState: (patch) => {
      Object.assign(store, patch)
      states.push(patch)
    },
    beacon: (name) => beacons.push(name),
    ensureBase: async () => 'http://127.0.0.1:1/x-journal',
    abortAsk: () => {},
    askQueryLength: (question) => encodeURIComponent(String(question ?? '')).length,
    askQueryTooLong: (question) => encodeURIComponent(String(question ?? '')).length > 14000,
    ASK_QUERY_LIMIT: 14000,
    uslice: (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text),
    fetch: (url, init) => {
      calls.push(String(url))
      return fetchImpl(String(url), init, calls.length)
    },
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
  }
  const factory = new Function(
    ...Object.keys(helpers),
    `${region}\nreturn runAsk`,
  )
  const runAsk = factory(...Object.values(helpers))
  return { runAsk, calls, states, beacons, store }
}

function project() {
  return { id: 'p1', path: '/tmp/p1' }
}

test('R-22b：流式 504 只发一次请求，不再退化重发（不双计费）', async () => {
  const harness = makeHarness(async () => {
    // 首字节闸门触发时服务端的真实形态：504 + JSON 错误体。
    return new Response(JSON.stringify({ ok: false, error: 'ask-timeout', detail: '首字节超过 3 秒，本次问答未完成，未记录' }), {
      status: 504,
      headers: { 'content-type': 'application/json' },
    })
  })
  await harness.runAsk(project(), 'main')
  assert.equal(harness.calls.length, 1, `只应发 1 次请求，实际发了 ${harness.calls.length} 次：${harness.calls.join(' , ')}`)
  assert.match(harness.calls[0], /stream=1/, '第一次必须是流式请求')
  assert.equal(harness.store.askBusy, false)
  assert.match(String(harness.store.askError), /首字节超过 3 秒/, '应当原样显示服务端的 detail')
  assert.ok(harness.beacons.some((name) => name.startsWith('ask-failed:ask-timeout')), `beacon 应记录失败码，实际：${harness.beacons.join(',')}`)
})

test('R-22b：503 model-unavailable 也只发一次', async () => {
  const harness = makeHarness(async () => new Response(JSON.stringify({ ok: false, error: 'model-unavailable', detail: '模型不可用' }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  }))
  await harness.runAsk(project(), 'main')
  assert.equal(harness.calls.length, 1)
  assert.equal(harness.store.askBusy, false)
  assert.match(String(harness.store.askError), /模型不可用/)
})

test('R-22b：404 且无 JSON 错误体（老版本插件没有这条路由）才允许退回一次', async () => {
  let seen = 0
  const harness = makeHarness(async (url) => {
    seen += 1
    if (seen === 1) return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
    return new Response(JSON.stringify({ ok: true, answer: '回退成功', recorded: false, billed: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  await harness.runAsk(project(), 'main')
  assert.equal(harness.calls.length, 2, '老路由缺失时应退回一次非流式请求')
  assert.equal(harness.calls[1].includes('stream=1'), false, '回退请求不带 stream')
  assert.equal(harness.store.askAnswer, '回退成功')
})

test('R-22b：fetch 抛错（请求没发出去）可以安全退回一次', async () => {
  let seen = 0
  const harness = makeHarness(async () => {
    seen += 1
    if (seen === 1) throw new TypeError('fetch failed')
    return new Response(JSON.stringify({ ok: true, answer: '网络恢复后成功', recorded: false, billed: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  await harness.runAsk(project(), 'main')
  assert.equal(harness.calls.length, 2)
  assert.equal(harness.store.askAnswer, '网络恢复后成功')
})

test('R-22b：真正的流式回答仍然是逐块渲染（不回归 R-8a）', async () => {
  const pieces = ['第一块', '第二块', '第三块']
  const harness = makeHarness(async () => {
    const body = new ReadableStream({
      start(controller) {
        for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece))
        controller.close()
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  })
  await harness.runAsk(project(), 'main')
  assert.equal(harness.calls.length, 1)
  assert.equal(harness.store.askAnswer, pieces.join(''))
  // 每个非空块都要触发一次 setState，界面才会跟着长。
  const growing = harness.states.filter((patch) => typeof patch.askAnswer === 'string' && patch.askAnswer !== '')
  assert.ok(growing.length >= pieces.length, `流式期间应至少 ${pieces.length} 次增量更新，实际 ${growing.length} 次`)
})
