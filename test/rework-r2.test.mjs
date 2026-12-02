/**
 * 0.6.0 第三轮返工（R-11～R-15）与队长追加的 R-8c / R-9d / R-10d 回归。
 *
 * 这一轮全部来自 verifier 在真实宿主上抓到的「说得比做得好」：
 *   R-11 告知会话不校验分支，能把一条分支的意图推进另一条分支的会话里；
 *   R-12 撤销可能性时无条件按 before 覆盖，会把迁回之后的手改一起抹掉；
 *   R-13 显式传了不存在的 branchId 会静默落到主线；
 *   R-14 回填时间拿整个会话的最早/最晚事件，多阶段共用一个会话时会串时间；
 *   R-15 /api/artifact/open 会真的拉起系统程序，却不过同源门、也不挡可执行文件；
 *   R-8c  ask 流只写 no-store，被宿主 gzip 压到流结束才 flush；
 *   R-9d  CHANGELOG 还写着「不进账本」；
 *   R-10d steer 确认框的预览文本与真正下发的不一致。
 *
 * 写法沿用 impact.test.mjs：真起插件（apply + 假 ctx），走真实路由。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pj-rework-r2-'))
process.env.DSH_PROJECT_JOURNAL_NO_OPEN = '1'

const now = '2026-07-01T00:00:00.000Z'
const projectPath = join(process.env.HOME, 'work', 'p1')
mkdirSync(projectPath, { recursive: true })
writeFileSync(join(projectPath, 'note.md'), '# 普通产物\n')
writeFileSync(join(projectPath, 'run.sh'), '#!/bin/sh\necho hi\n')

const branch = (id, title, fromPhaseId = null, fromSeq = null) => ({ id, title, fromPhaseId, fromSeq, status: 'active', createdAt: now, note: '', seedSessionId: null })
const phase = (id, seq, branchId, extra = {}) => ({
  id,
  seq,
  branchId,
  redoOf: null,
  title: id,
  summary: '',
  status: 'done',
  startedAt: null,
  endedAt: null,
  sessions: [],
  artifacts: [],
  manual: false,
  nextSteps: [],
  problems: [],
  ...extra,
})

const journal = {
  version: 3,
  updatedAt: now,
  config: { provider: '', model: '', auto: false, idleDelayMs: 25000, minNewEvents: 3, maxInputChars: 60000, maxPhaseContext: 12, throttleMs: 1500 },
  projects: {
    // p1：告知会话（R-11）、可能性撤销（R-12）、新建阶段（R-13）、产物打开（R-15）
    p1: {
      id: 'p1',
      title: '第三轮返工',
      path: projectPath,
      order: 0,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [branch('main', '主线'), branch('b1', '岔路一', 'ph-s', 1)],
      phases: [
        phase('ph-s', 1, 'main', {
          title: '手动影响后续',
          summary: '以后别用 X 库',
          status: 'active',
          startedAt: '2026-06-01T00:00:00.000Z',
          sessions: ['s1'],
          manual: true,
          impact: 'affect_future',
          fusion: null,
        }),
        phase('ph-a', 2, 'main', {
          title: '可能性宿主',
          summary: '原来的总结',
          startedAt: '2026-06-02T00:00:00.000Z',
          nextSteps: ['收尾二'],
          possibilities: [
            {
              id: 'po1',
              text: '候选：补一句审计',
              source: 'user',
              sourceSessionId: '',
              createdAt: '2026-06-02T01:00:00.000Z',
              status: 'candidate',
              branchId: 'main',
            },
          ],
        }),
      ],
    },
    // p2：同一会话里的两个阶段，一个时间已知、一个待回填（R-14 正向）
    p2: {
      id: 'p2',
      title: '回填隔离',
      path: join(projectPath, 'p2'),
      order: 1,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [branch('main', '主线')],
      phases: [
        phase('phA', 1, 'main', {
          title: '早先那段',
          status: 'done',
          startedAt: '2026-04-01T10:00:00.000Z',
          endedAt: '2026-04-01T11:00:00.000Z',
          sessions: ['s3'],
          sourceSessionId: 's3',
        }),
        phase('phB', 2, 'main', { title: '后来那段', status: 'done', sessions: ['s3'], sourceSessionId: 's3' }),
      ],
    },
    // p3：同一会话里的两个阶段都没有时间 → 谁是谁分不清，必须不猜（R-14 反向）
    p3: {
      id: 'p3',
      title: '回填歧义',
      path: join(projectPath, 'p3'),
      order: 2,
      createdAt: now,
      updatedAt: now,
      locked: false,
      activeBranchId: 'main',
      branches: [branch('main', '主线')],
      phases: [
        phase('phC', 1, 'main', { title: '分不清一', status: 'done', sessions: ['s4'], sourceSessionId: 's4' }),
        phase('phD', 2, 'main', { title: '分不清二', status: 'done', sessions: ['s4'], sourceSessionId: 's4' }),
      ],
    },
  },
  sessions: {
    s1: { sessionId: 's1', projectId: 'p1', branchId: 'main', cursorSeq: 0, state: 'done', createdAt: now, updatedAt: now },
    s2: { sessionId: 's2', projectId: 'p1', branchId: 'b1', cursorSeq: 0, state: 'done', createdAt: now, updatedAt: now },
    s3: { sessionId: 's3', projectId: 'p2', branchId: 'main', cursorSeq: 0, state: 'done', createdAt: now, updatedAt: now, lastSummarizedAt: '2026-04-01T11:30:00.000Z' },
    s4: { sessionId: 's4', projectId: 'p3', branchId: 'main', cursorSeq: 0, state: 'done', createdAt: now, updatedAt: now },
  },
}

const DIR = join(process.env.HOME, '.dsh', 'project-journal')
mkdirSync(DIR, { recursive: true })
mkdirSync(join(DIR, 'backups'), { recursive: true })
writeFileSync(join(DIR, 'journal.json'), JSON.stringify(journal, null, 2))

const { apply } = await import('../index.js')

let promptCount = 0
let promptText = ''
let promptSession = ''
let route = null

const rows = new Map([
  ['p1', { id: 'p1', path: projectPath, title: '第三轮返工', sessionIds: ['s1', 's2'] }],
  ['p2', { id: 'p2', path: journal.projects.p2.path, title: '回填隔离', sessionIds: [] }],
  ['p3', { id: 'p3', path: journal.projects.p3.path, title: '回填歧义', sessionIds: [] }],
])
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
  global: { get: () => ({ workspaceIds: [...rows.keys()], archivedSessionIds: [] }) },
}

// 每个会话的事件时间（R-14 要用真实时间戳）。
const eventsBySession = {
  s3: [
    Date.parse('2026-04-01T10:00:00.000Z'),
    Date.parse('2026-04-01T10:30:00.000Z'),
    Date.parse('2026-04-01T11:00:00.000Z'),
    Date.parse('2026-04-01T11:05:00.000Z'),
    Date.parse('2026-04-01T11:30:00.000Z'),
  ],
  s4: [Date.parse('2026-05-01T09:00:00.000Z'), Date.parse('2026-05-01T09:30:00.000Z')],
}

apply({
  webServer: { register(options) { route = options.resource; return () => {} } },
  effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
  on() { return () => {} },
  get(name) {
    if (name === 'storageDomain') return storageDomain
    if (name === 'sessionController') {
      return {
        async create() { return { sessionId: 's-never' } },
        async prompt(options) {
          promptCount += 1
          promptSession = options.sessionId
          promptText = options.content?.[0]?.text ?? ''
          return { ok: true }
        },
      }
    }
    return undefined
  },
  sessionQuery: {
    async listSessions() { return [{ header: { id: 's1' } }, { header: { id: 's2' } }, { header: { id: 's3' } }, { header: { id: 's4' } }] },
    async readTitle() { return null },
    async readSession(sessionId) {
      const times = eventsBySession[sessionId] ?? []
      return { events: times.map((time, index) => ({ type: 'user/message', seq: index, time, data: {} })) }
    },
  },
  llm: {
    async listProviders() { return [{ id: 'deepseek', name: 'DeepSeek' }] },
    async listModels() { return [{ id: 'deepseek-chat', name: 'deepseek-chat' }] },
    async *stream(options) {
      if (options?.purpose === 'project-journal-ask') {
        yield { type: 'text-delta', text: '第一段。' }
        yield { type: 'text-delta', text: '第二段。' }
        yield { type: 'finish' }
        return
      }
      yield { type: 'finish' }
    },
  },
})

assert.ok(typeof route === 'function')

const call = async (path, headers = null) => {
  const response = await route(new Request(`http://127.0.0.1:1/x-journal${path}`, headers === null ? undefined : { headers }))
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, text, json, headers: response.headers }
}
const readJournal = () => JSON.parse(readFileSync(join(DIR, 'journal.json'), 'utf8'))

// ---------------------------------------------------------------- R-11 分支归属
test('R-11：会话被挪到别的分支后，告知会话必须 409 且一条都没发', async () => {
  promptCount = 0
  const res = await call('/api/session-steer?projectId=p1&phaseId=ph-s&sessionId=s2&confirm=1')
  assert.equal(res.status, 409, res.text)
  assert.equal(res.json.error, 'branch-mismatch')
  assert.equal(res.json.sessionBranchId, 'b1')
  assert.equal(res.json.phaseBranchId, 'main')
  assert.ok(res.json.detail.includes('岔路一'), res.json.detail)
  assert.ok(res.json.detail.includes('主线'), res.json.detail)
  assert.equal(promptCount, 0, '分支不一致时一条消息都不能发')
})

test('R-11：同一分支的会话照常可以告知（没有误伤正常路径）', async () => {
  promptCount = 0
  const res = await call('/api/session-steer?projectId=p1&phaseId=ph-s&sessionId=s1&confirm=1')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.ok, true)
  assert.equal(promptCount, 1)
  assert.equal(promptSession, 's1')
})

// ---------------------------------------------------------------- R-12 撤销不丢编辑
test('R-12：迁回之后又改过，撤销默认 409 且内容一个字节都不动', async () => {
  const accepted = await call('/api/possibility/accept?projectId=p1&phaseId=ph-a&possibilityId=po1&target=summary&confirm=1')
  assert.equal(accepted.status, 200, accepted.text)
  assert.equal(accepted.json.ok, true)
  assert.equal(accepted.json.audit.after.summary, '候选：补一句审计')

  const edited = await call(`/api/phase?projectId=p1&phaseId=ph-a&summary=${encodeURIComponent('手改后的总结')}`)
  assert.equal(edited.status, 200, edited.text)

  const live = readJournal().projects.p1.phases.find((item) => item.id === 'ph-a')
  assert.equal(live.summary, '手改后的总结')

  const blocked = await call('/api/possibility/undo?projectId=p1&phaseId=ph-a&possibilityId=po1')
  assert.equal(blocked.status, 409, blocked.text)
  assert.equal(blocked.json.error, 'edited-since-accept')
  assert.ok(blocked.json.detail.includes('改过'), blocked.json.detail)
  assert.equal(blocked.json.current.summary, '手改后的总结')
  assert.equal(blocked.json.accepted.summary, '候选：补一句审计')
  // 被拒时不能有任何副作用。
  const after = readJournal().projects.p1.phases.find((item) => item.id === 'ph-a')
  assert.equal(after.summary, '手改后的总结')
  assert.equal((after.possibilities ?? []).find((row) => row.id === 'po1').status, 'accepted')
})

test('R-12：confirm=1 才强制回滚，并回传「被丢掉的是什么」', async () => {
  const forced = await call('/api/possibility/undo?projectId=p1&phaseId=ph-a&possibilityId=po1&confirm=1')
  assert.equal(forced.status, 200, forced.text)
  assert.equal(forced.json.ok, true)
  assert.equal(forced.json.forced, true)
  assert.equal(forced.json.rollback.summary, '手改后的总结', '回滚前的现场必须回传给用户看')
  assert.equal(forced.json.rollback.acceptedSummary, '候选：补一句审计')
  const live = readJournal().projects.p1.phases.find((item) => item.id === 'ph-a')
  assert.equal(live.summary, '原来的总结')
  assert.equal(live.possibilities.find((row) => row.id === 'po1').status, 'candidate')
})

test('R-12：没改过的时候撤销仍然是一次点击就过（不误报 409）', async () => {
  const accepted = await call('/api/possibility/accept?projectId=p1&phaseId=ph-a&possibilityId=po1&target=nextStep&confirm=1')
  assert.equal(accepted.status, 200, accepted.text)
  const undo = await call('/api/possibility/undo?projectId=p1&phaseId=ph-a&possibilityId=po1')
  assert.equal(undo.status, 200, undo.text)
  assert.equal(undo.json.forced, false)
  // rollback 记的是「回滚前的现场」（含迁回时写进去的那条），恢复结果要去 journal 里看。
  assert.deepEqual(undo.json.rollback.nextSteps, ['收尾二', '候选：补一句审计'])
  const live = readJournal().projects.p1.phases.find((item) => item.id === 'ph-a')
  assert.deepEqual(live.nextSteps, ['收尾二'], '撤销必须把下一步恢复成迁回之前的样子')
})

// ---------------------------------------------------------------- R-13 未知分支
test('R-13：显式传不存在的 branchId 一律 404，不静默落到主线', async () => {
  const before = readJournal().projects.p1.phases.length
  const res = await call(`/api/phase/create?projectId=p1&title=${encodeURIComponent('写错分支')}&branchId=nope`)
  assert.equal(res.status, 404, res.text)
  assert.equal(res.json.error, 'branch-missing')
  assert.ok(res.json.message.includes('nope'), res.json.message)
  assert.equal(readJournal().projects.p1.phases.length, before, '被拒时不能凭空多出一个阶段')
})

test('R-13：不传 branchId 仍按当前分支走（旧客户端不受影响）', async () => {
  const res = await call(`/api/phase/create?projectId=p1&title=${encodeURIComponent('默认分支')}`)
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.branchId, 'main')
})

// ---------------------------------------------------------------- R-14 回填不串阶段
test('R-14：同一会话里的两个阶段，回填不能抢走前一个阶段的时间', async () => {
  const dry = await call('/api/phase/backfill-time?projectId=p2&phaseId=phB')
  assert.equal(dry.status, 200, dry.text)
  assert.equal(dry.json.dry, true)
  const started = dry.json.candidates.find((item) => item.field === 'startedAt')
  const ended = dry.json.candidates.find((item) => item.field === 'endedAt')
  assert.ok(started !== undefined, 'phB 只有 11:05 之后的事件可用，应该能拿到开始时间')
  // 10:00 / 10:30 / 11:00 属于 phA 的区间，绝不能被 phB 抢走。
  assert.equal(started.value, '2026-04-01T11:05:00.000Z', dry.json.reason)
  assert.equal(ended.value, '2026-04-01T11:30:00.000Z', dry.json.reason)
  const startMs = Date.parse(started.value)
  const endMs = Date.parse(ended.value)
  assert.ok(endMs >= startMs, '绝不能写出「结束早于开始」')
})

test('R-14：同一会话两个阶段都没有时间时分不清归属，宁可给原因也不猜', async () => {
  const dry = await call('/api/phase/backfill-time?projectId=p3&phaseId=phC')
  assert.equal(dry.status, 200, dry.text)
  assert.equal(dry.json.dry, true)
  assert.deepEqual(dry.json.candidates, [])
  assert.ok(dry.json.reason.includes('不猜'), dry.json.reason)

  const write = await call('/api/phase/backfill-time?projectId=p3&phaseId=phC&confirm=1')
  assert.equal(write.status, 200, write.text)
  assert.equal(write.json.written, 0)
  const live = readJournal().projects.p3.phases.find((item) => item.id === 'phC')
  assert.equal(live.startedAt ?? null, null)
  assert.equal(live.endedAt ?? null, null)
})

// ---------------------------------------------------------------- R-15 产物打开
test('R-15：跨站请求打开文件必须先被同源门挡住', async () => {
  const res = await call('/api/artifact/open?projectId=p1&name=note.md', { 'sec-fetch-site': 'cross-site' })
  assert.equal(res.status, 403, res.text)
  assert.equal(res.json.error, 'cross_origin_rejected')
})

test('R-15：可执行 / 脚本类文件一律 400，并说明是哪种后缀', async () => {
  const res = await call('/api/artifact/open?projectId=p1&name=run.sh')
  assert.equal(res.status, 400, res.text)
  assert.equal(res.json.error, 'blocked-type')
  assert.equal(res.json.ext, '.sh')
  assert.ok(res.json.detail.includes('.sh'), res.json.detail)
})

test('R-15：普通文件照常可打开；NO_OPEN 下只校验不真的拉程序', async () => {
  const res = await call('/api/artifact/open?projectId=p1&name=note.md')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.opened, false, '测试环境必须不真的执行 open')
})

// ---------------------------------------------------------------- R-8c 流式不被 gzip 拖住
test('R-8c：ask 流式响应头必须带 no-transform，否则会被宿主压成一次性返回', async () => {
  const res = await call('/api/ask?projectId=p1&branchId=main&q=hi&stream=1')
  assert.equal(res.status, 200, res.text)
  const cacheControl = String(res.headers.get('cache-control') ?? '')
  assert.ok(cacheControl.includes('no-transform'), `实际是「${cacheControl}」`)
  assert.equal(res.headers.get('content-encoding'), null)
  assert.equal(res.text, '第一段。第二段。')
})

// ---------------------------------------------------------------- R-9d 文档一致性
test('R-9d：CHANGELOG 不再声称「不进账本」，并写明会计入用量', () => {
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  assert.equal(changelog.includes('不进账本'), false, 'CHANGELOG 还留着「不进账本」')
  assert.ok(changelog.includes('会计入 DSH 用量总计'), '必须写明会计入用量')
})

// ---------------------------------------------------------------- R-10d 预览与实发一致
test('R-10d：steer 确认框的预览取服务端文本，而不是客户端自己拼', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = source.indexOf("act('phase-steer-ask'")
  assert.ok(start >= 0, '找不到 phase-steer-ask 处理器')
  const end = source.indexOf("'删除阶段'", start)
  assert.ok(end > start)
  const region = source.slice(start, end)
  const previewCall = region.indexOf("api('/api/session-steer', { projectId: project.id, phaseId: phase.id })")
  const confirmAt = region.indexOf('askConfirm(')
  assert.ok(previewCall >= 0, '必须先向服务端要一次待发文本')
  assert.ok(confirmAt > previewCall, '取预览必须在确认框之前')
  // 预览那一次调用不能带 confirm，否则等于「点开就发」。
  const previewLine = region.slice(previewCall, region.indexOf('\n', previewCall))
  assert.equal(previewLine.includes('confirm'), false, `预览调用不能带 confirm：${previewLine}`)
  assert.ok(region.includes('${preview}'), '确认框里必须用服务端给的文本')
  assert.equal(/【项目进展】阶段「\$\{phase\.title\}/.test(region), false, '客户端不能再自己拼 steer 文本')
})
