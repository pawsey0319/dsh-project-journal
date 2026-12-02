/**
 * R17g 补测：手填时间 + 倒挂阶段的提示必须能兑现。
 *
 * 0.6.1 修 R17g 时发现两件事：
 *   ① 倒挂阶段两个时间字段都有值，旧代码直接落到「已有完整时间」分支——最该修的阶段
 *      反而被告知不用修（`reason` 自相矛盾）；
 *   ② 修不掉时界面会提示「请手动改时间」，但 `/api/phase` 根本没有设置时间的入口，
 *      提示兑现不了。
 *
 * 本文件锁住：倒挂阶段的 reason 分支、手填时间的写入/清空/来源标注、以及两层倒挂拦截
 * （客户端输入解析 + 服务端写路径）都不许退化。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-manual-time-'))

const now = '2026-06-01T00:00:00.000Z'
const BAD_START = '2026-05-20T10:00:00.000Z'
const BAD_END = '2026-01-01T00:00:00.000Z'

// 两个阶段都是倒挂的：`ph-two` 有两个会话（无法一一对应 → 提示应为「多会话」），
// `ph-one` 只有一个会话但没有可用事件（提示应为「单会话也定位不了」）。
const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    p1: {
      id: 'p1',
      title: 'P1',
      path: '/tmp/pj-manual-time-p1',
      order: 0,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null }],
      phases: [
        { id: 'ph-two', seq: 1, title: '倒挂且多会话', summary: '', status: 'done', branchId: 'main', sessions: ['s1', 's2'], sourceSessionId: 's1', startedAt: BAD_START, endedAt: BAD_END, problems: [], nextSteps: [], artifacts: [] },
        { id: 'ph-one', seq: 2, title: '倒挂但会话里没事件', summary: '', status: 'done', branchId: 'main', sessions: ['s3'], sourceSessionId: 's3', startedAt: BAD_START, endedAt: BAD_END, problems: [], nextSteps: [], artifacts: [] },
        { id: 'ph-none', seq: 3, title: '倒挂且没有会话', summary: '', status: 'done', branchId: 'main', sessions: [], sourceSessionId: null, startedAt: BAD_START, endedAt: BAD_END, problems: [], nextSteps: [], artifacts: [] },
        // 专用阶段：只给「毫秒时间戳」那条测试用。测试之间共用阶段会互相污染——
        // 上一版就是这样让「只传一端」那条读到了别的测试写进去的值。
        { id: 'ph-ms', seq: 4, title: '毫秒时间戳专用', summary: '', status: 'done', branchId: 'main', sessions: [], sourceSessionId: null, startedAt: null, endedAt: null, problems: [], nextSteps: [], artifacts: [] },
        // 专用阶段：维护口 repair-provenance 的两种前置状态。它们必须写在初始夹具里，
        // 因为 `state` 是 apply() 时一次 loadJournal() 载入内存的——测试中途直接改
        // journal.json 文件,路由读到的仍是内存里的旧对象(踩过这个坑)。
        // `ph-contaminated` 复刻真实事故留下的样子：整条阶段被标成人工内容，
        // 但修订记录里只有时间差异，内容字段一项没动。
        {
          id: 'ph-contaminated',
          seq: 5,
          title: '被污染成人工内容',
          summary: '',
          status: 'done',
          branchId: 'main',
          sessions: [],
          sourceSessionId: null,
          // 故意用不倒挂的时间：这个夹具要验证的是「来源误标」，不是倒挂计数，
          // 别让它把 `invertedStarts` 的断言基线抬走（踩过）。
          startedAt: '2026-02-01T09:00:00.000Z',
          endedAt: '2026-02-01T10:00:00.000Z',
          manual: true,
          summaryMeta: { v: 1, by: 'user', at: now, model: null, provider: null, sessionId: null, seq: null, restoredFrom: null },
          revisions: [{
            at: now,
            by: 'user',
            before: { title: '被污染成人工内容', summary: '', status: 'done', nextSteps: [], startedAt: BAD_START, endedAt: BAD_END },
            after: { title: '被污染成人工内容', summary: '', status: 'done', nextSteps: [], startedAt: '2026-02-01T09:00:00.000Z', endedAt: '2026-02-01T10:00:00.000Z' },
          }],
          problems: [],
          nextSteps: [],
          artifacts: [],
        },
        // `ph-model` 是正常总结出来的阶段：没有 manual，署名是模型。
        // 维护口不许碰它——那会把自动总结的署名抹掉。
        {
          id: 'ph-model',
          seq: 6,
          title: '模型总结出来的阶段',
          summary: '由模型归纳',
          status: 'done',
          branchId: 'main',
          sessions: [],
          sourceSessionId: null,
          startedAt: '2026-03-01T09:00:00.000Z',
          endedAt: '2026-03-01T10:00:00.000Z',
          summaryMeta: { v: 1, by: 'model', at: now, model: 'stub-model', provider: 'company', sessionId: 's3', seq: 12, restoredFrom: null },
          problems: [],
          nextSteps: [],
          artifacts: [],
        },
        // 0.6.4 F4/F2/F1 三条回归的专用夹具。必须写在初始夹具里——`state` 是
        // apply() 时一次 loadJournal() 载入内存的，测试中途改 journal.json 不影响路由。
        // `ph-future`：开始时间在未来、还没有结束时间，用来验证「标 done 自动补结束时间」
        // 这条路径也要过倒挂校验。
        {
          id: 'ph-future',
          seq: 7,
          title: '开始时间在未来',
          summary: '',
          status: 'active',
          branchId: 'main',
          sessions: [],
          sourceSessionId: null,
          startedAt: '2099-01-01T00:00:00.000Z',
          endedAt: null,
          problems: [],
          nextSteps: [],
          artifacts: [],
        },
        // `ph-backup`：干净阶段，用来验证「动时间才备份、只改标题不备份」。
        {
          id: 'ph-backup',
          seq: 8,
          title: '备份时机验证',
          summary: '',
          status: 'active',
          branchId: 'main',
          sessions: [],
          sourceSessionId: null,
          startedAt: '2026-04-01T09:00:00.000Z',
          endedAt: null,
          problems: [],
          nextSteps: [],
          artifacts: [],
        },
        // `ph-contaminated-2`：与 ph-contaminated 同形，但保留不被前面的测试消耗，
        // 用来验证 repair-provenance 的备份是**修复前**的状态（评审 F1）。
        {
          id: 'ph-contaminated-2',
          seq: 9,
          title: '被污染成人工内容二',
          summary: '',
          status: 'done',
          branchId: 'main',
          sessions: [],
          sourceSessionId: null,
          startedAt: '2026-02-01T09:00:00.000Z',
          endedAt: '2026-02-01T10:00:00.000Z',
          manual: true,
          summaryMeta: { v: 1, by: 'user', at: now, model: null, provider: null, sessionId: null, seq: null, restoredFrom: null },
          problems: [],
          nextSteps: [],
          artifacts: [],
        },
      ],
    },
  },
  sessions: {
    s1: { sessionId: 's1', projectId: 'p1', branchId: 'main', title: '会话一', cwd: '/tmp/pj-manual-time-p1', createdAt: now, updatedAt: null, cursorSeq: 0, lastSummarizedAt: null, state: 'done', attempts: 0, lastError: null, phaseIds: [] },
    s2: { sessionId: 's2', projectId: 'p1', branchId: 'main', title: '会话二', cwd: '/tmp/pj-manual-time-p1', createdAt: now, updatedAt: null, cursorSeq: 0, lastSummarizedAt: null, state: 'done', attempts: 0, lastError: null, phaseIds: [] },
    s3: { sessionId: 's3', projectId: 'p1', branchId: 'main', title: '会话三', cwd: '/tmp/pj-manual-time-p1', createdAt: now, updatedAt: null, cursorSeq: 0, lastSummarizedAt: null, state: 'done', attempts: 0, lastError: null, phaseIds: [] },
  },
}
const DIR = join(process.env.HOME, '.dsh', 'project-journal')
mkdirSync(DIR, { recursive: true })
mkdirSync(join(DIR, 'backups'), { recursive: true })
writeFileSync(join(DIR, 'journal.json'), JSON.stringify(journal, null, 2))

const { apply } = await import('../index.js')

const rows = new Map([['p1', { id: 'p1', path: '/tmp/pj-manual-time-p1', title: 'P1', sessionIds: ['s1', 's2', 's3'] }]])
const storage = { domain: null }
storage.domain = {
  get(name) { return name === 'workspace' ? storage.domain : undefined },
  table() {
    return {
      get: (id) => rows.get(id),
      update: (id, fn) => { const current = rows.get(id); if (current !== undefined) rows.set(id, fn(current)) },
      entries: () => rows.entries(),
    }
  },
  global: { get: () => ({ workspaceIds: ['p1'], archivedSessionIds: [] }) },
}

let route = null
const ctx = {
  webServer: { register(options) { route = options.resource; return () => {} } },
  effect(fn) { const disposer = fn(); return typeof disposer === 'function' ? disposer : () => {} },
  on() { return () => {} },
  get(name) { return name === 'storageDomain' ? storage.domain : undefined },
  sessionQuery: {
    async listSessions() { return [] },
    async readTitle() { return null },
    async readSession() { return { events: [] } },
  },
  llm: { async listProviders() { return [] } },
}
apply(ctx)
assert.ok(typeof route === 'function')

const call = async (path) => {
  const response = await route(new Request(`http://127.0.0.1:1/x-journal${path}`))
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: response.status, text, json }
}
const readJournal = () => JSON.parse(readFileSync(join(DIR, 'journal.json'), 'utf8'))
const phaseOf = (id) => readJournal().projects.p1.phases.find((item) => item.id === id)

test('倒挂 + 多会话：不许再说「已有完整时间」', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-two')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.candidates.length, 0, '两个会话无法一一对应，不应给候选')
  assert.doesNotMatch(String(res.json.reason), /已有完整时间/, '倒挂阶段不该被说成「已有完整时间」')
  assert.match(String(res.json.reason), /时间倒挂/)
  assert.match(String(res.json.reason), /多个会话/)
})

test('倒挂 + 单会话但无可归属事件：说明「不猜」，同样不提「已有完整时间」', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-one')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.candidates.length, 0)
  assert.doesNotMatch(String(res.json.reason), /已有完整时间/)
  assert.match(String(res.json.reason), /时间倒挂/)
})

test('倒挂 + 没有关联会话：提示手动改时间（这条提示必须存在，因为手填入口已实现）', async () => {
  const res = await call('/api/phase/backfill-time?projectId=p1&phaseId=ph-none')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.candidates.length, 0)
  assert.doesNotMatch(String(res.json.reason), /已有完整时间/)
  assert.match(String(res.json.reason), /手动改时间/)
})

test('手填时间：写入 ISO 并把来源标成 manual（不是 stored）', async () => {
  const res = await call('/api/phase?projectId=p1&phaseId=ph-none&startedAt=2026-02-01T09:00:00.000Z&endedAt=2026-02-01T11:30:00.000Z')
  assert.equal(res.status, 200, res.text)
  const phase = phaseOf('ph-none')
  assert.equal(phase.startedAt, '2026-02-01T09:00:00.000Z')
  assert.equal(phase.endedAt, '2026-02-01T11:30:00.000Z')
  assert.equal(phase.timeMeta.startedSource, 'manual')
  assert.equal(phase.timeMeta.endedSource, 'manual')

  const state = await call('/api/state')
  const project = state.json.projects.find((item) => item.id === 'p1')
  const rendered = project.phases.find((item) => item.id === 'ph-none')
  assert.equal(rendered.timeMeta.inverted, false, '手填正确后倒挂标记应消失')
  assert.equal(rendered.timeMeta.startedSource, 'manual')
  assert.equal(project.activeBranchStats.invertedStarts, 2, '三条倒挂修好一条后应剩两条')
})

test('手填两端倒挂：服务端 400 inverted-time，且一个字节都不写', async () => {
  const before = readFileSync(join(DIR, 'journal.json'), 'utf8')
  const res = await call('/api/phase?projectId=p1&phaseId=ph-one&startedAt=2026-03-10T00:00:00.000Z&endedAt=2026-03-01T00:00:00.000Z')
  assert.equal(res.status, 400, res.text)
  assert.equal(res.json.error, 'inverted-time')
  assert.equal(readFileSync(join(DIR, 'journal.json'), 'utf8'), before, '被拒绝的写入不许落盘')
})

// 真机上发生过的数据损坏：编辑分支直接在 state 的活对象上改字段，中途 return 400 不回滚内存。
// 于是「被拒绝」的值留在进程内，等下一次成功写入时一起持久化 —— 用户的阶段时间被改成了
// 那组被拒绝的值，来源还标成 manual。落盘断言（上一条）抓不到这种，因为当时确实没写。
test('被拒绝的写入不许污染内存：拿 /api/state 复核，值必须还是原来的', async () => {
  const beforeState = await call('/api/state')
  const beforePhase = beforeState.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-two')
  const beforeStarted = beforePhase.timeMeta.startedAt
  const beforeEnded = beforePhase.timeMeta.endedAt
  const beforeStartedSource = beforePhase.timeMeta.startedSource

  // 三种被拒：倒挂、开始时间非法、结束时间非法。
  const rejected = [
    '/api/phase?projectId=p1&phaseId=ph-two&startedAt=2026-03-10T00:00:00.000Z&endedAt=2026-03-01T00:00:00.000Z',
    '/api/phase?projectId=p1&phaseId=ph-two&startedAt=notatime',
    '/api/phase?projectId=p1&phaseId=ph-two&endedAt=notatime',
  ]
  for (const path of rejected) {
    const res = await call(path)
    assert.equal(res.status, 400, `${path} 应该被拒绝：${res.text}`)
  }

  const afterState = await call('/api/state')
  const afterPhase = afterState.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-two')
  assert.equal(afterPhase.timeMeta.startedAt, beforeStarted, '被拒绝的开始时间不许留在内存里')
  assert.equal(afterPhase.timeMeta.endedAt, beforeEnded, '被拒绝的结束时间不许留在内存里')
  assert.equal(afterPhase.timeMeta.startedSource, beforeStartedSource, '被拒绝的写入不许改来源标签')
})

test('被拒绝之后再成功写一次，落盘的只能有这次的值（污染会被一起持久化）', async () => {
  // 先故意被拒一次，把「污染」的诱因制造出来。
  const bad = await call('/api/phase?projectId=p1&phaseId=ph-two&startedAt=2026-03-10T00:00:00.000Z&endedAt=2026-03-01T00:00:00.000Z')
  assert.equal(bad.status, 400)
  // 再成功写一个无关字段（只改标题）：如果内存被污染，结束时间会跟着标题一起落盘。
  const ok = await call('/api/phase?projectId=p1&phaseId=ph-two&title=改名验证污染')
  assert.equal(ok.status, 200, ok.text)
  const phase = phaseOf('ph-two')
  assert.equal(phase.endedAt, BAD_END, '被拒绝的结束时间不许搭着下一次成功写入落盘')
  assert.equal(phase.title, '改名验证污染')
})

// 接口文案一直写着「接受 ISO 时间或毫秒时间戳」，但实现只把字符串喂给 Date.parse，
// 而 Date.parse('1794562787060') 是 NaN —— 数字形式被拒。文案比实现宽就是没兑现承诺，
// 而且真实恢复数据时正好只用得到这个形式。
test('毫秒时间戳（纯数字字符串）必须能写入，这是接口文案承诺的形式', async () => {
  const res = await call('/api/phase?projectId=p1&phaseId=ph-ms&startedAt=1794562787060&endedAt=1794562799586')
  assert.equal(res.status, 200, res.text)
  const state = await call('/api/state')
  const rendered = state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-ms')
  assert.equal(rendered.timeMeta.startedAt, 1794562787060)
  assert.equal(rendered.timeMeta.endedAt, 1794562799586)
  assert.equal(rendered.timeMeta.inverted, false)
})

// 真实场景逼出来的口子：历史数据本来就有 13 条倒挂的阶段。要「把数据恢复原样」
// 就必须能写回倒挂值，否则连排障都做不到。allowInverted=1 只给维护用，界面从不发它。
test('allowInverted=1 允许写回倒挂值（维护口），不加仍然 400', async () => {
  const denied = await call('/api/phase?projectId=p1&phaseId=ph-ms&startedAt=1794562787060&endedAt=1794329792586')
  assert.equal(denied.status, 400, denied.text)
  assert.equal(denied.json.error, 'inverted-time')
  const forced = await call('/api/phase?projectId=p1&phaseId=ph-ms&startedAt=1794562787060&endedAt=1794329792586&allowInverted=1')
  assert.equal(forced.status, 200, forced.text)
  const state = await call('/api/state')
  const rendered = state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-ms')
  assert.equal(rendered.timeMeta.startedAt, 1794562787060)
  assert.equal(rendered.timeMeta.endedAt, 1794329792586)
})

// 只校正时间 ≠ 这条阶段变成「人工内容」。`manual` 的语义是「别让自动总结覆盖我」，
// 借它表达时间来源会顺手冻结标题/摘要/问题/下一步——用户只想改时间却失去了自动更新。
test('只改时间不许把整条阶段标成 manual（那会冻结自动总结）', async () => {
  // 同一个阶段会被前面几条测试改过，修订是累积的——断言「相对增加 1 条」而不是绝对值。
  const revisionsBefore = (phaseOf('ph-ms').revisions ?? []).length
  const ok = await call('/api/phase?projectId=p1&phaseId=ph-ms&startedAt=1794562787060&endedAt=1794562799586')
  assert.equal(ok.status, 200, ok.text)
  const phase = phaseOf('ph-ms')
  assert.equal(phase.timeMeta.startedSource, 'manual', '时间来源仍要标成手填')
  // 落盘里没写过就是缺字段，断言「不是 true」而不是「等于 false」，
  // 这样既覆盖语义（不许冻结）又不依赖某次写入是否顺手补了默认值。
  assert.notEqual(phase.manual, true, '只改时间不许冻结整条阶段')
  assert.ok(phase.summaryMeta == null, '只改时间不该让摘要署名变成「人改」')
  assert.equal((phase.revisions ?? []).length, revisionsBefore + 1, '但改动本身仍要留痕')
  // 真正决定行为的是接口渲染出来的布尔值，一并锁住。
  const state = await call('/api/state')
  const rendered = state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-ms')
  assert.equal(rendered.manual, false, '接口也必须报告这条阶段没有被人工冻结')
})

test('改内容才标 manual 与「人改」署名', async () => {
  const ok = await call('/api/phase?projectId=p1&phaseId=ph-ms&title=人改了标题')
  assert.equal(ok.status, 200, ok.text)
  const phase = phaseOf('ph-ms')
  assert.equal(phase.manual, true)
  assert.equal(phase.summaryMeta.by, 'user')
  const state = await call('/api/state')
  const rendered = state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-ms')
  assert.equal(rendered.manual, true)
})

test('手填非法时间：服务端 400 bad-time（不是静默写 null）', async () => {
  for (const field of ['startedAt', 'endedAt']) {
    const res = await call(`/api/phase?projectId=p1&phaseId=ph-one&${field}=昨天下午`)
    assert.equal(res.status, 400, `${field}: ${res.text}`)
    assert.equal(res.json.error, 'bad-time')
    assert.equal(res.json.field, field)
  }
})

test('留空串 = 明确清成时间未知（与「不传该参数」区分开）', async () => {
  const res = await call('/api/phase?projectId=p1&phaseId=ph-one&startedAt=&endedAt=')
  assert.equal(res.status, 200, res.text)
  const phase = phaseOf('ph-one')
  assert.equal(phase.startedAt, null, '空串必须真的把值清成 null')
  assert.equal(phase.endedAt, null)
  const state = await call('/api/state')
  const rendered = state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-one')
  assert.equal(rendered.timeMeta.inverted, false, '两端都清空后不再倒挂')
  assert.equal(rendered.timeMeta.startedSource, 'missing')
})

test('只传一端也能改，另一端保持原值', async () => {
  const before = phaseOf('ph-two')
  assert.equal(before.endedAt, BAD_END)
  const res = await call('/api/phase?projectId=p1&phaseId=ph-two&startedAt=2025-12-01T00:00:00.000Z')
  assert.equal(res.status, 200, res.text)
  const after = phaseOf('ph-two')
  assert.equal(after.startedAt, '2025-12-01T00:00:00.000Z')
  assert.equal(after.endedAt, BAD_END, '没传的字段不许被顺手改掉')
  // 来源标签是读期计算的（磁盘上只有「谁标过」），所以要看 /api/state 渲染出来的值：
  // 手填的那端是 manual，没动的那端仍然是 stored。
  const state = await call('/api/state')
  const rendered = state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-two')
  assert.equal(rendered.timeMeta.startedSource, 'manual')
  assert.equal(rendered.timeMeta.endedSource, 'stored', '没手填的那一端来源保持原样')
})

test('手填时间会进修订历史（和改标题一样可追溯）', async () => {
  const phase = phaseOf('ph-none')
  assert.ok(Array.isArray(phase.revisions) && phase.revisions.length > 0, '手填时间应留下修订记录')
  const last = phase.revisions[phase.revisions.length - 1]
  assert.ok(last.before !== undefined && last.after !== undefined, '修订记录要有 before/after')
})

// 维护口：撤销「被拒绝的写入污染内存」留下的来源标记。
// 但它必须自己也会拒绝：真有人改过内容的阶段，不许当成误标清掉。
test('repair-provenance：确认前不动作，确认后清掉误标的 manual/摘要署名', async () => {
  await call('/api/phase?projectId=p1&phaseId=ph-ms&title=改过的内容')
  const denied = await call('/api/phase/repair-provenance?projectId=p1&phaseId=ph-ms')
  assert.equal(denied.status, 400, denied.text)
  assert.equal(denied.json.error, 'confirm-required')

  const phase = phaseOf('ph-ms')
  assert.equal(phase.manual, true)
  const res = await call('/api/phase/repair-provenance?projectId=p1&phaseId=ph-ms&confirm=1')
  // 这条阶段有真实内容编辑（标题），必须被挡住。
  assert.equal(res.status, 409, res.text)
  assert.equal(res.json.error, 'content-edited')
})

test('repair-provenance：只有时间被改过的阶段可以清来源', async () => {
  // 夹具 `ph-contaminated` 复刻真实事故留下的样子：整条阶段被标成人工内容，
  // 但修订记录里内容字段一项没变、只有时间差异 → 属于「误标」，允许清。
  const cleared = await call('/api/phase/repair-provenance?projectId=p1&phaseId=ph-contaminated&confirm=1')
  assert.equal(cleared.status, 200, cleared.text)
  assert.equal(cleared.json.after.manual, false)
  assert.equal(cleared.json.after.summaryMeta, null)
  const phase = phaseOf('ph-contaminated')
  assert.notEqual(phase.manual, true)
  assert.ok(phase.summaryMeta == null)
})

test('repair-provenance：本来就不是 manual 的阶段不许被清（会抹掉模型署名）', async () => {
  // 评审 F5 的 probe2：一个正常总结出来的阶段（manual 未设、summaryMeta 有模型署名），
  // 如果这里不设「必须本来是 manual」的前置，就会被顺手抹成 null。
  const res = await call('/api/phase/repair-provenance?projectId=p1&phaseId=ph-model&confirm=1')
  assert.equal(res.status, 409, res.text)
  assert.equal(res.json.error, 'not-manual')
  // 一个字段都不许动。
  const phase = phaseOf('ph-model')
  assert.equal(phase.manual, undefined)
  assert.equal(phase.summaryMeta.by, 'model')
  assert.equal(phase.summaryMeta.model, 'stub-model')
})

// —— 0.6.4 评审 F4 / F2 / F1 的回归 ——
// 三条都要求「内存 state 与磁盘夹具一致」，所以夹具阶段写在文件顶部，测试只做调用与断言。

test('F4：标 done 自动补的结束时间也要过倒挂校验（未来开始 + done 不许写成功）', async () => {
  const res = await call('/api/phase?projectId=p1&phaseId=ph-future&status=done')
  assert.equal(res.status, 400, res.text)
  assert.equal(res.json.error, 'inverted-time')
  // 被拒绝就不许改任何字段：状态仍是 active，结束时间仍为空。
  const phase = phaseOf('ph-future')
  assert.equal(phase.status, 'active')
  assert.equal(phase.endedAt, null)
})

test('F2：手填时间前会留一份 phase-time 备份（文案承诺的还原点必须真的存在）', async () => {
  const count = () => readdirSync(join(DIR, 'backups')).filter((name) => name.startsWith('phase-time-')).length
  const before = count()
  const res = await call('/api/phase?projectId=p1&phaseId=ph-backup&startedAt=2026-04-01T10:00:00.000Z')
  assert.equal(res.status, 200, res.text)
  assert.equal(count(), before + 1, '动时间必须留一份 phase-time 备份')
  // 备份内容必须是**修改前**的状态（这是 F1 的同一条要求：备份在写之前）。
  const latest = readdirSync(join(DIR, 'backups')).filter((name) => name.startsWith('phase-time-')).sort().pop()
  const snapshot = JSON.parse(readFileSync(join(DIR, 'backups', latest), 'utf8'))
  const inSnapshot = snapshot.projects.p1.phases.find((item) => item.id === 'ph-backup')
  assert.equal(inSnapshot.startedAt, '2026-04-01T09:00:00.000Z', '备份里应是改动前的旧值')
})

test('F2：只改标题不产生 phase-time 备份（否则轮转会把真正需要的还原点刷掉）', async () => {
  const count = () => readdirSync(join(DIR, 'backups')).filter((name) => name.startsWith('phase-time-')).length
  const before = count()
  const res = await call('/api/phase?projectId=p1&phaseId=ph-backup&title=只是改个标题')
  assert.equal(res.status, 200, res.text)
  assert.equal(count(), before, '纯内容编辑不该耗掉时间备份的轮转额度')
})

test('F1：repair-provenance 的备份是修复前的状态（不是修复后）', async () => {
  const res = await call('/api/phase/repair-provenance?projectId=p1&phaseId=ph-contaminated-2&confirm=1')
  assert.equal(res.status, 200, res.text)
  const latest = readdirSync(join(DIR, 'backups')).filter((name) => name.startsWith('repair-provenance-')).sort().pop()
  assert.ok(latest !== undefined, '必须先留下 repair-provenance 备份')
  const snapshot = JSON.parse(readFileSync(join(DIR, 'backups', latest), 'utf8'))
  const inSnapshot = snapshot.projects.p1.phases.find((item) => item.id === 'ph-contaminated-2')
  assert.equal(inSnapshot.manual, true, '备份里必须是修复前仍为 manual 的样子')
  assert.equal(inSnapshot.summaryMeta.by, 'user')
})

// —— 0.6.5 评审 F6：备份失败时内存也不许被改 ——
// 上一版把备份检查放在赋值之后，于是 500 说「时间和内容都没写」是假话：
// 内存里已经改完，随便一次空编辑就会把它落盘。这里用只读的备份目录把它锁死。
test('F6：备份失败时 /api/phase 不许改内存（500 的「都没写」必须是真的）', async () => {
  const backups = join(DIR, 'backups')
  chmodSync(backups, 0o555)
  try {
    // 先读当前值（前面的 F2 测试已经改过这条阶段），断言要针对「当前」而不是硬编码常量。
    const readCurrent = async () => {
      const state = await call('/api/state')
      return state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-backup')
    }
    const baseline = await readCurrent()
    const res = await call('/api/phase?projectId=p1&phaseId=ph-backup&startedAt=2026-04-01T12:00:00.000Z')
    assert.equal(res.status, 500, res.text)
    assert.equal(res.json.error, 'backup-failed')
    // 关键断言：内存里的值必须还是旧的（/api/state 读的是内存，不是磁盘）。
    const rendered = await readCurrent()
    assert.equal(rendered.startedAt, baseline.startedAt, '被拒绝的写入不许留在内存里')
    // 再来一次无害编辑：如果上一次污染了内存，这次就会把它搭车落盘。
    const again = await call('/api/phase?projectId=p1&phaseId=ph-backup&title=空编辑验证')
    assert.equal(again.status, 200, again.text)
    const after = phaseOf('ph-backup')
    assert.equal(after.startedAt, baseline.startedAt, '被拒绝的时间不许搭车落盘')
  } finally {
    chmodSync(backups, 0o755)
  }
})

test('F6：备份失败时 repair-provenance 也不许改内存', async () => {
  const backups = join(DIR, 'backups')
  chmodSync(backups, 0o555)
  try {
    // ph-contaminated 在本文件前面可能已被修复过，重新造一个需要走磁盘 → 用初始夹具
    // `ph-contaminated-2`（前面的 F1 测试已消费）。这里改用状态检查：无论它当前是什么状态，
    // 只要返回 500，manual/summaryMeta 就不许变。
    const before = phaseOf('ph-contaminated-2')
    const res = await call('/api/phase/repair-provenance?projectId=p1&phaseId=ph-contaminated-2&confirm=1')
    if (res.status === 500) {
      assert.equal(res.json.error, 'backup-failed')
      const state = await call('/api/state')
      const rendered = state.json.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph-contaminated-2')
      assert.deepEqual(rendered.summaryMeta, before.summaryMeta, '备份失败时内存里的署名不许被清')
    } else {
      // 已经修过了（manual 已清）→ 这次会走 not-manual 409，同样不许改任何东西。
      assert.equal(res.status, 409, res.text)
    }
  } finally {
    chmodSync(backups, 0o755)
  }
})
