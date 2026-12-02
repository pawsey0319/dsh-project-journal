/**
 * R20-1 回归测试：归档桶超限时不能静默丢。
 *
 * 0.6.0：`bucket.slice(-20)` 直接截断，界面只写「归档每阶段只保留最近 20 条」，
 * 用户看不到自己到底丢了几条（docs/research/journal-0.6-verify-final.md §12 R20-1）。
 * 0.6.1：被丢弃的条数累计进 `phase.possibilityArchiveDropped`，`phaseBrief` 透出，
 * 界面据此显示「早先有 N 条归档原文被丢弃（不可恢复）」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addPossibilities, emptyJournal, emptyProject, phaseBrief, prunePossibilities } from '../journal-store.js'

const NOW = '2026-06-07T08:09:10.000Z'

function setup() {
  const state = emptyJournal()
  const project = emptyProject('p1', 'P1', '/tmp/pj-r20-1', 0)
  state.projects.p1 = project
  const phase = { id: 'ph1', seq: 1, title: '阶段一', summary: '', status: 'active', branchId: 'main', sessions: [], problems: [], nextSteps: [], artifacts: [] }
  project.phases.push(phase)
  return { state, project, phase }
}

test('候选超过 20 条时，最旧的进归档，归档条数可读', () => {
  const { state, project, phase } = setup()
  for (let i = 0; i < 25; i += 1) {
    addPossibilities(state, project, phase, [{ text: `候选 ${i}`, createdAt: `2026-06-01T00:00:${String(i).padStart(2, '0')}.000Z` }], { source: 'user' })
  }
  assert.equal(phase.possibilities.length, 20, '每阶段最多留 20 条活跃候选')
  assert.ok(Array.isArray(phase.possibilityArchive), '超出的必须进归档')
  assert.equal(phasePossibilityArchiveTexts(phase).length, 5, '25 条里应有 5 条被归档')
  const brief = phaseBrief(phase, project.path)
  assert.equal(brief.possibilityArchiveCount, 5)
  assert.equal(brief.possibilityArchiveDropped, 0, '还没有超出归档桶上限，不该有丢弃计数')
})

test('归档桶再超 20 条时，丢弃条数被如实累计（不再静默）', () => {
  const { state, project, phase } = setup()
  // 造 70 条：活跃留 20、归档桶留 20、其余 30 条必须被记为「丢弃」而不是无声消失。
  for (let i = 0; i < 70; i += 1) {
    addPossibilities(state, project, phase, [{ text: `候选 ${i}`, createdAt: `2026-06-01T00:${String(i).padStart(2, '0')}:00.000Z` }], { source: 'user' })
  }
  assert.equal(phase.possibilities.length, 20)
  assert.equal(phase.possibilityArchive.length, 20, '归档桶自身也有 20 条上限')
  const dropped = Number(phase.possibilityArchiveDropped ?? 0)
  assert.ok(dropped > 0, '超出归档桶上限的条目必须被计数，不能静默丢弃')
  assert.equal(20 + phase.possibilityArchive.length + dropped, 70, '活跃 + 归档 + 丢弃 必须等于写入总数（一条都不能凭空消失）')
  const brief = phaseBrief(phase, project.path)
  assert.equal(brief.possibilityArchiveDropped, dropped, 'phaseBrief 必须把这个计数透给界面')
})

test('重复写入同一批归档不会重复计数（幂等再跑一次 prune）', () => {
  const { state, project, phase } = setup()
  for (let i = 0; i < 45; i += 1) {
    addPossibilities(state, project, phase, [{ text: `候选 ${i}`, createdAt: `2026-06-02T00:${String(i).padStart(2, '0')}:00.000Z` }], { source: 'user' })
  }
  const first = Number(phase.possibilityArchiveDropped ?? 0)
  assert.ok(first > 0)
  prunePossibilities(project, NOW)
  assert.equal(Number(phase.possibilityArchiveDropped ?? 0), first, '归档桶已在上限内，再 prune 不应增加丢弃计数')
})

test('accepted 的候选不被归档、也不计入丢弃', () => {
  const { state, project, phase } = setup()
  addPossibilities(state, project, phase, [{ text: '重要的候选' }], { source: 'user' })
  phase.possibilities[0].status = 'accepted'
  for (let i = 0; i < 60; i += 1) {
    addPossibilities(state, project, phase, [{ text: `填充 ${i}`, createdAt: `2026-06-03T00:${String(i).padStart(2, '0')}:00.000Z` }], { source: 'user' })
  }
  assert.ok(phase.possibilities.some((item) => item.text === '重要的候选' && item.status === 'accepted'), '已迁回的候选必须一直保留')
})

function phasePossibilityArchiveTexts(phase) {
  return (Array.isArray(phase.possibilityArchive) ? phase.possibilityArchive : []).map((item) => item.text)
}
