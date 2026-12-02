/**
 * R20 可能性：上限/归档/来源校验/迁回幂等/撤销。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'pj-pos-'))
process.env.HOME = home
process.env.DSH_PROJECT_JOURNAL_NO_OPEN = '1'

const store = await import('../journal-store.js')

function makeProject() {
  const state = store.emptyJournal()
  const project = store.ensureProject(state, { id: 'p1', title: '可能性测试', path: '/tmp/pj-pos-project' }, 0)
  project.phases.push({
    id: 'ph1',
    seq: 1,
    branchId: 'main',
    redoOf: null,
    title: '阶段一',
    summary: '原本的总结',
    status: 'active',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    sessions: [],
    artifacts: [],
    manual: false,
    nextSteps: [],
    problems: [],
  })
  return { state, project, phase: project.phases[0] }
}

test('R20 候选默认是 candidate，且不计入问题', () => {
  const { state, project, phase } = makeProject()
  const result = store.addPossibilities(state, project, phase, [{ text: '用户提过想用 SQLite 存' }], { source: 'model', sessionId: 's1', branchId: 'main' })
  assert.equal(result.added, 1)
  assert.equal(store.phasePossibilities(phase)[0].status, 'candidate')
  assert.equal(store.phasePossibilities(phase)[0].source, 'model')
  assert.equal((phase.problems ?? []).length, 0)
})

test('R20 缺来源/缺会话的模型候选被丢弃', () => {
  const { state, project, phase } = makeProject()
  const drop = store.normalizePossibility({ text: '没有来源' }, { source: 'model', sessionId: '' })
  assert.equal(drop, null)
  const kept = store.normalizePossibility({ text: '有会话' }, { source: 'model', sessionId: 's1' })
  assert.notEqual(kept, null)
  const user = store.normalizePossibility({ text: '用户手填' }, { source: 'user', sessionId: '' })
  assert.notEqual(user, null)
  // 模型按 schema 给字符串数组：null 丢弃、字符串照收（这条是「能收」而不是「全丢」）。
  assert.equal(store.addPossibilities(state, project, phase, [null], { source: 'model', sessionId: 's1' }).added, 0)
  assert.equal(store.addPossibilities(state, project, phase, ['字符串形式的候选'], { source: 'model', sessionId: 's1' }).added, 1)
})

test('R20 单阶段第 21 条会把最旧的归档，原文留在 archive', () => {
  const { state, project, phase } = makeProject()
  for (let index = 0; index < 20; index += 1) {
    store.addPossibilities(state, project, phase, [{ text: `候选 ${index}`, createdAt: new Date(2026, 0, index + 1).toISOString() }], { source: 'user', sessionId: '' })
  }
  assert.equal(store.phasePossibilities(phase).length, 20)
  store.addPossibilities(state, project, phase, [{ text: '第二十一条' }], { source: 'user', sessionId: '' })
  const list = store.phasePossibilities(phase)
  assert.equal(list.length, 20)
  assert.ok(!list.some((item) => item.text === '候选 0'), '最旧的那条应该被归档')
  assert.ok(phase.possibilityArchive.some((item) => item.text === '候选 0'))
  assert.equal(phase.possibilityArchive.find((item) => item.text === '候选 0').archivedReason, 'phase-limit')
})

test('R20 项目上限 200 条，超出的也归档而不是消失', () => {
  const { state, project } = makeProject()
  // 造 11 个阶段，每阶段塞 20 条 → 220 条，超过项目上限。
  for (let index = 2; index <= 11; index += 1) {
    project.phases.push({ id: `ph${index}`, seq: index, branchId: 'main', title: `阶段${index}`, summary: '', status: 'done', startedAt: `2026-02-${String(index).padStart(2, '0')}T00:00:00.000Z`, endedAt: null, sessions: [], artifacts: [], manual: false, nextSteps: [], problems: [] })
  }
  for (const phase of project.phases) {
    for (let index = 0; index < 20; index += 1) {
      store.addPossibilities(state, project, phase, [{ text: `${phase.id}-候选${index}` }], { source: 'user', sessionId: '' })
    }
  }
  const all = store.projectPossibilities(project)
  assert.ok(all.length <= 200, `项目内候选应 ≤200，实际 ${all.length}`)
})

test('R20 迁移：旧阶段没有 possibilities 字段也能读', () => {
  const { phase } = makeProject()
  delete phase.possibilities
  assert.deepEqual(store.phasePossibilities(phase), [])
  const brief = store.phaseBrief(phase, '/tmp')
  assert.deepEqual(brief.possibilities, [])
  assert.equal(brief.possibilityArchiveCount, 0)
})

test('R20 applySummary 会把模型给的 possibilities 收进来，但仍不动 problems', () => {
  const { state, project, phase } = makeProject()
  store.applySummary(state, {
    project,
    sessionId: 's1',
    sessionStart: '2026-01-01T00:00:00.000Z',
    userText: 'U: 我们先用 JSON 存，SQLite 以后再说',
    parsed: { phases: [{ id: 'ph1', title: '阶段一', possibilities: ['以后可能换 SQLite'] }] },
    branchId: 'main',
    meta: { model: 'm', provider: 'p' },
    source: { sessionId: 's1', seq: 9 },
  })
  const list = store.phasePossibilities(phase)
  assert.equal(list.length, 1)
  assert.equal(list[0].text, '以后可能换 SQLite')
  assert.equal(list[0].source, 'model')
  assert.equal(list[0].sourceSessionId, 's1')
  assert.equal(phase.problems.length, 0)
})

// ---- 路由层 ----

mkdirSync(join(home, '.dsh', 'project-journal', 'backups'), { recursive: true })
writeFileSync(
  join(home, '.dsh', 'project-journal', 'journal.json'),
  JSON.stringify({
    version: 3,
    updatedAt: '2026-01-01T00:00:00.000Z',
    config: {},
    sessions: {},
    projects: {
      p1: {
        id: 'p1',
        title: '项目一',
        path: '/tmp/pj-pos-project',
        order: 0,
        branchId: 'main',
        activeBranchId: 'main',
        createdAt: '2026-01-01T00:00:00.000Z',
        branches: [{ id: 'main', title: '主线', fromPhaseId: null, fromSeq: 0, status: 'active' }],
        phases: [{
          id: 'ph1',
          seq: 1,
          branchId: 'main',
          title: '阶段一',
          summary: '原本的总结',
          status: 'active',
          startedAt: '2026-01-01T00:00:00.000Z',
          endedAt: null,
          sessions: [],
          artifacts: [],
          manual: false,
          nextSteps: [],
          problems: [],
          possibilities: [
            { id: 'po1', text: '候选一', source: 'model', sourceSessionId: 's1', createdAt: '2026-01-02T00:00:00.000Z', status: 'candidate', branchId: 'main' },
          ],
        }],
      },
    },
  }),
)

const { apply } = await import('../index.js')
let routes = []
// workspace 域夹具：p1 必须出现在可见项目列表里，/api/state 才带它。
const rows = new Map([['p1', { id: 'p1', path: '/tmp/pj-pos-project', title: '项目一', sessionIds: [] }]])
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
  global: { get: () => ({ workspaceIds: ['p1'], archivedSessionIds: [] }) },
}
apply({
  webServer: { register: (options) => { routes.push(options.resource); return () => {} } },
  effect: (run) => { const dispose = run(); return typeof dispose === 'function' ? dispose : () => {} },
  on: () => () => {},
  get: (name) => {
    if (name === 'storageDomain') return storageDomain
    return undefined
  },
  sessionQuery: {
    async listSessions() { return [] },
    async readTitle() { return null },
    async readSession() { return { events: [] } },
  },
  llm: { async listProviders() { return [] } },
})
const call = (path) => routes[0](new Request(`http://127.0.0.1:1/x-journal${path}`))
const journalBytes = () => readFileSync(join(home, '.dsh', 'project-journal', 'journal.json'), 'utf8')

test('R20 路由：列表只读，不改 journal', async () => {
  const before = journalBytes()
  const res = await call('/api/possibility/list?projectId=p1&branchId=main')
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.possibilities.length, 1)
  assert.equal(journalBytes(), before)
})

test('R20 路由：target=draft 只给预览，不写库', async () => {
  const before = journalBytes()
  const res = await call('/api/possibility/accept?projectId=p1&phaseId=ph1&possibilityId=po1&target=draft')
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.dry, true)
  assert.equal(body.preview.summary, '候选一')
  assert.equal(journalBytes(), before)
})

test('R20 路由：没有 confirm=1 不写库', async () => {
  const before = journalBytes()
  const res = await call('/api/possibility/accept?projectId=p1&phaseId=ph1&possibilityId=po1&target=summary')
  const body = await res.json()
  assert.equal(res.status, 400)
  assert.equal(body.error, 'confirm-required')
  assert.equal(journalBytes(), before)
})

test('R20 路由：非法 target 被拒', async () => {
  const res = await call('/api/possibility/accept?projectId=p1&phaseId=ph1&possibilityId=po1&target=everything&confirm=1')
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error, 'bad-target')
})

test('R20 路由：confirm 后真的改阶段，审计字段齐全，重复点幂等', async () => {
  const res = await call('/api/possibility/accept?projectId=p1&phaseId=ph1&possibilityId=po1&target=summary&confirm=1')
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.possibility.status, 'accepted')
  assert.equal(body.audit.target, 'summary')
  assert.equal(body.audit.sourceCandidate, '候选一')
  assert.equal(typeof body.audit.at, 'string')
  const stateRes = await call('/api/state')
  const data = await stateRes.json()
  const phase = data.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph1')
  assert.equal(phase.summary, '候选一')
  const again = await call('/api/possibility/accept?projectId=p1&phaseId=ph1&possibilityId=po1&target=summary&confirm=1')
  const againBody = await again.json()
  assert.equal(againBody.noop, true)
})

test('R20 路由：撤销后阶段内容回退，候选回到 candidate', async () => {
  const res = await call('/api/possibility/undo?projectId=p1&phaseId=ph1&possibilityId=po1')
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.possibility.status, 'candidate')
  const stateRes = await call('/api/state')
  const data = await stateRes.json()
  const phase = data.projects.find((item) => item.id === 'p1').phases.find((item) => item.id === 'ph1')
  assert.equal(phase.summary, '原本的总结')
})

test('R20 路由：未迁回的候选不能撤销', async () => {
  const res = await call('/api/possibility/undo?projectId=p1&phaseId=ph1&possibilityId=po1')
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error, 'not-accepted')
})

test('R20 路由：手工补候选，空文本 400', async () => {
  const bad = await call('/api/possibility/add?projectId=p1&phaseId=ph1&text=')
  assert.equal(bad.status, 400)
  const good = await call(`/api/possibility/add?projectId=p1&phaseId=ph1&text=${encodeURIComponent('手工补的候选')}`)
  const body = await good.json()
  assert.equal(body.ok, true)
  const again = await call(`/api/possibility/add?projectId=p1&phaseId=ph1&text=${encodeURIComponent('手工补的候选')}`)
  assert.equal(again.status, 400, '重复添加应被拒')
})

// ---- 0.6.0 返工 R-1：手工入口不再静默截断，source 也不再被静默改写 ----

test('R-1 存储层：normalizePossibility 对超长输入整条丢弃，不再截断成 500 字收下', () => {
  const long = '字'.repeat(501)
  assert.equal(store.normalizePossibility({ text: long }, { source: 'user', sessionId: '' }), null)
  // 正好 500 字仍然照收（边界不该被顺手砍掉）。
  const exact = store.normalizePossibility({ text: '字'.repeat(500) }, { source: 'user', sessionId: '' })
  assert.notEqual(exact, null)
  assert.equal([...exact.text].length, 500)
  // 空白折叠后再判长度：501 个字符里有换行也不该被「折叠」成能收下的样子。
  assert.equal(store.possibilityTextLength('字'.repeat(501)), 501)
  // 空白先折叠成单个空格再去首尾：'短 文本' = 4 个字符。
  assert.equal(store.possibilityTextLength('  短  文本  '), 4)
})

test('R-1 路由：超过 500 字返回 400 text-too-long，且 journal 一个字节都不动', async () => {
  const before = journalBytes()
  const res = await call(`/api/possibility/add?projectId=p1&phaseId=ph1&text=${encodeURIComponent('超'.repeat(501))}`)
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.ok, false)
  assert.equal(body.error, 'text-too-long')
  assert.equal(body.max, 500)
  assert.equal(body.length, 501)
  assert.equal(journalBytes(), before, '被拒的写入不能落盘')
  // 落盘内容里也不能出现被砍成 500 字的那条（防止「拒了但已经写进去」）。
  assert.equal(journalBytes().includes('超'.repeat(500)), false)
})

test('R-1 路由：source 只认 user / model，其它一律 400 bad-source', async () => {
  const evil = await call(`/api/possibility/add?projectId=p1&phaseId=ph1&text=${encodeURIComponent('来源可疑的候选')}&source=evil`)
  assert.equal(evil.status, 400)
  assert.equal((await evil.json()).error, 'bad-source')
  const modelNoSession = await call(`/api/possibility/add?projectId=p1&phaseId=ph1&text=${encodeURIComponent('模型来源但没给会话')}&source=model`)
  assert.equal(modelNoSession.status, 400, '模型来源必须带 sourceSessionId，缺了整条不收')
  // 0.6.1 R-1b：这里是「缺 sessionId」，不是「重复」——错误码必须能分辨，否则用户会以为填重了。
  assert.equal((await modelNoSession.json()).error, 'missing-session')
  const modelOk = await call(`/api/possibility/add?projectId=p1&phaseId=ph1&text=${encodeURIComponent('模型来源带会话')}&source=model&sessionId=s9`)
  const body = await modelOk.json()
  assert.equal(body.ok, true)
  assert.equal(body.source, 'model')
  const listRes = await call('/api/possibility/list?projectId=p1&branchId=main')
  const rows = (await listRes.json()).possibilities
  const mine = rows.find((item) => item.text === '模型来源带会话')
  assert.equal(mine.source, 'model', 'source=model 必须原样保存，不能被改写成 user')
  assert.equal(mine.sourceSessionId, 's9')
})
