/**
 * Project Journal — durable store + deterministic merge rules.
 *
 * Everything in this file is free of Cordis dependencies so it can be exercised
 * directly with `node -e` while iterating on merge behaviour.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const DIR = join(homedir(), '.dsh', 'project-journal')
export const FILE = join(DIR, 'journal.json')
export const BACKUP_DIR = join(DIR, 'backups')
export const TRASH_DIR = join(DIR, 'trash')
export const UNASSIGNED = 'unassigned'
export const MAIN_BRANCH = 'main'
export const MAX_BRANCHES = 20
export const MAX_BRANCH_PHASES = 50

const MAX_BACKUPS = 8
const MAX_PHASE_TITLE = 40
const MAX_PHASE_SUMMARY = 900
const MAX_PROBLEM_TEXT = 600
// 0.6.0 R20：可能性是「模型可能漏记、但也许有用」的候选，不该无限长。
// 0.6.0 返工 R-1：这个上限现在是**硬上限**（超了拒绝），不再是「静默砍断」的截断点。
export const MAX_POSSIBILITY_TEXT = 500
const MAX_POSSIBILITIES_PER_PHASE = 20
const MAX_PROJECT_POSSIBILITIES = 200
// 0.6.0 R23：手动新建阶段的两种模式。
// record_only   = 只记录：留在时间线/导出/分支种子里，但不进模型归纳上下文；
// affect_future = 影响后续：以「用户意图」形式进后续归纳与开分支上下文，可让模型回填 fusion。
export const PHASE_IMPACTS = ['record_only', 'affect_future']
export const DEFAULT_PHASE_IMPACT = 'record_only'

export function normalizeImpact(value) {
  return PHASE_IMPACTS.includes(value) ? value : null
}

/** 旧数据没有 impact 字段：按设计 §7 一律读成「只记录」，不猜成「影响后续」。 */
export function phaseImpact(phase) {
  return phase?.impact === 'affect_future' ? 'affect_future' : DEFAULT_PHASE_IMPACT
}

/**
 * 0.6.0 返工 R-10：一条手动「影响后续」阶段对下游到底意味着什么。
 *
 * 模型回填过 fusion 时，用融合后的摘要 + 影响范围 + 待确认项——那才是模型自己
 * 归纳出来的意图，也正是「影响后续」这个名字承诺的东西。
 * 没有 fusion 时只能回落到用户原文，并且**必须**标成未融合：否则下游（归纳上下文、
 * 开分支种子、告知会话的指令）会把用户随手写的一行字当成已经过模型理解的目标。
 *
 * @returns {{fused: boolean, summary: string, scope: string[], pending: string[]}}
 */
export function phaseIntent(phase) {
  const fusion = phase?.fusion !== null && typeof phase?.fusion === 'object' ? phase.fusion : null
  const fused = typeof fusion?.summary === 'string' ? fusion.summary.trim() : ''
  if (fused !== '') {
    return {
      fused: true,
      summary: fused,
      scope: Array.isArray(fusion.scope) ? fusion.scope.filter((item) => typeof item === 'string' && item !== '') : [],
      pending: Array.isArray(fusion.pending) ? fusion.pending.filter((item) => typeof item === 'string' && item !== '') : [],
    }
  }
  return { fused: false, summary: typeof phase?.summary === 'string' ? phase.summary.trim() : '', scope: [], pending: [] }
}

/** 把 phaseIntent() 渲染成一行，供带「未融合」标记的场景复用。 */
export function phaseIntentLine(phase) {
  const intent = phaseIntent(phase)
  const body = intent.summary === '' ? '（用户没写具体内容）' : intent.summary
  return intent.fused ? body : `${body}（未融合：模型还没有归纳这条意图）`
}

const STATUSES = new Set(['done', 'active', 'planned'])

/** Last loadJournal() failure (corrupt file), or null when loading was fine. */
let loadError = null

/**
 * 时间归一（0.6.0 R17）：所有阶段时间统一成「毫秒数字或 null」。
 * 磁盘上历史数据混着 number 与 ISO 字符串，比较器一律走这里，
 * 绝不再用 String(...).localeCompare() 排序——那会把 ISO 排到 number 之后。
 *
 * 0.6.4：给**用户输入**加量级与格式两道闸。上一版为了兑现「接受毫秒时间戳」的文案，
 * 把任何纯数字串都当毫秒塞进 Number()，于是：
 *   - `1.5` 走 Date.parse 被解释成「1.5 日」→ 2001-01-04；
 *   - `2026` 被数字分支当成「2026 毫秒」→ 1970-01-01 00:00:02；
 *   - `0` 直接是 epoch。
 * 用户手滑敲个年份就把阶段时间设到 1970 年，比拒绝更糟。现在字符串只认
 * 「10–13 位整数字符串」或「YYYY-MM-DD 开头的 ISO 形态」，且结果必须落在 2000–2100。
 *
 * 注意：**磁盘上读到的 number 保持宽松**（只判 NaN/Infinity）。历史数据里的数值是既成事实，
 * 读期该原样展示（倒挂另有 `inverted` 提示），不该因为量级可疑就悄悄变成 null——
 * 那会把「时间未知」和「时间可疑」混为一谈，而且抹掉证据。
 */
const MIN_PLAUSIBLE_MS = Date.UTC(2000, 0, 1)
const MAX_PLAUSIBLE_MS = Date.UTC(2100, 0, 1)
const ISO_LIKE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

export function normalizeTimestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim()
    // 纯数字字符串 = 毫秒时间戳（`Date.parse('1794562787060')` 是 NaN）。
    // 接口文案一直写着「接受 ISO 时间或毫秒时间戳」，但实现只喂了 Date.parse，
    // 于是数字形式被拒——文案比实现宽，属于我们自己没兑现的承诺。
    // 反过来也不能宽到「什么都收」：位数和量级都要合理，否则 `2026` 会变成 1970 年。
    if (/^-?\d+$/.test(text)) {
      const digits = text.replace(/^-/, '').length
      if (digits < 10 || digits > 13) return null
      const numeric = Number(text)
      if (!Number.isFinite(numeric)) return null
      return numeric >= MIN_PLAUSIBLE_MS && numeric <= MAX_PLAUSIBLE_MS ? numeric : null
    }
    // ISO 形态白名单：只接受 `YYYY-MM-DD` 开头的日期，别再让 Date.parse
    // 把「1.5」「March」这类东西自由发挥成年份。
    if (!ISO_LIKE.test(text)) return null
    const parsed = Date.parse(text.replace(' ', 'T'))
    if (Number.isNaN(parsed)) return null
    return parsed >= MIN_PLAUSIBLE_MS && parsed <= MAX_PLAUSIBLE_MS ? parsed : null
  }
  return null
}

/**
 * 时间线排序键（读期计算，不落盘）：最早已知时间优先。
 * startedAt（含会话事件时间） → endedAt → createdAt；全缺则 null（排末尾）。
 */
export function phaseTimelineTime(phase) {
  const started = normalizeTimestamp(phase?.startedAt)
  if (started !== null) return started
  const ended = normalizeTimestamp(phase?.endedAt)
  if (ended !== null) return ended
  return normalizeTimestamp(phase?.createdAt)
}

/**
 * 面板/导出用的时间元信息（读期计算，不落盘）。
 * startedSource / endedSource 取值见设计 §4.1；timelineAt 只用于排序。
 */
export function phaseTimeMeta(phase) {
  const startedAt = normalizeTimestamp(phase?.startedAt)
  const endedAt = normalizeTimestamp(phase?.endedAt)
  const createdAt = normalizeTimestamp(phase?.createdAt)
  const meta = phase?.timeMeta !== null && typeof phase?.timeMeta === 'object' ? phase.timeMeta : null
  // 0.6.1：'manual' 表示用户在面板里手填/手改过的时间。它必须和 'stored'（历史批量写入、
  // 来源其实不明）分开，否则界面会把人工核对过的时间说成「已存」，等于抹掉了那次核对。
  // 但「清空」也是一种手动作业：值没了就该报 missing，不能因为曾经手填过而继续说它有来源。
  const startedSource = startedAt === null
    ? 'missing'
    : (meta !== null && meta.startedSource === 'event'
      ? 'event'
      : (meta !== null && meta.startedSource === 'manual' ? 'manual' : 'stored'))
  const endedSource = endedAt === null
    ? 'missing'
    : (meta !== null && (meta.endedSource === 'event' || meta.endedSource === 'session-lastSummarized')
      ? meta.endedSource
      : (meta !== null && meta.endedSource === 'manual' ? 'manual' : 'stored'))
  // 0.6.1 R17g：结束早于开始的数据是历史批量写入留下的（真实库里 13 条，全在 default-workspace）。
  // 写路径已经挡了新数据（index.js 的 edit 分支），但**老数据不会自己变好**，所以要在这里
  // 标出来让界面提示「时间倒挂」，而不是照原样渲染成「开始 11/13 … 结束 11/11」。
  const inverted = startedAt !== null && endedAt !== null && endedAt < startedAt
  return {
    startedAt,
    endedAt,
    createdAt,
    startedSource,
    endedSource,
    inverted,
    timelineAt: phaseTimelineTime(phase),
  }
}

/** 一组阶段里最常见的开始时间重复了几次（面板据此提示「同一批时间戳」）。 */
export function duplicateStartCount(phases) {
  const counts = new Map()
  for (const phase of Array.isArray(phases) ? phases : []) {
    const at = normalizeTimestamp(phase?.startedAt)
    if (at === null) continue
    counts.set(at, (counts.get(at) ?? 0) + 1)
  }
  let worst = 0
  for (const value of counts.values()) if (value > worst) worst = value
  return worst
}

const CORRUPT_PREFIX = 'journal.json.corrupt-'

/** Timestamp of the last successful backup restore (ms), recorded on disk. */
export const RESTORE_RECORD = join(DIR, 'journal.last-restore.json')

export function journalLoadError() {
  return loadError
}

/**
 * Corrupt journal files kept next to journal.json (newest first). Only the
 * file name, size and mtime are read — never the payload.
 */
export function corruptBackups() {
  let names = []
  try {
    names = readdirSync(DIR)
  } catch {
    return []
  }
  const list = []
  for (const name of names) {
    if (!name.startsWith(CORRUPT_PREFIX)) continue
    const path = join(DIR, name)
    try {
      const stats = statSync(path)
      if (!stats.isFile()) continue
      list.push({ path, bytes: stats.size, at: new Date(stats.mtimeMs).toISOString(), mtimeMs: stats.mtimeMs })
    } catch {}
  }
  return list.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

function lastRestoreAt() {
  try {
    const raw = JSON.parse(readFileSync(RESTORE_RECORD, 'utf8'))
    const ms = Date.parse(raw?.at)
    return Number.isFinite(ms) ? ms : null
  } catch {
    return null
  }
}

/** Remember that a backup restore superseded every corrupt copy older than now. */
export function recordRestore() {
  try {
    mkdirSync(DIR, { recursive: true })
    writeFileSync(RESTORE_RECORD, JSON.stringify({ at: new Date().toISOString() }, null, 2))
  } catch {}
}

/**
 * Corrupt copies that still need to be surfaced. `.corrupt-*` files are written
 * before the boot path persists its empty recovery journal, so their mtime is
 * OLDER than journal.json on the next boot — comparing against journal.json
 * would hide them. A restore record instead marks "everything up to here was
 * resolved"; anything newer is a fresh corruption and re-arms the warning.
 */
function pendingCorruptBackups() {
  const restoredAt = lastRestoreAt()
  const list = corruptBackups()
  return restoredAt === null ? list : list.filter((entry) => Math.floor(entry.mtimeMs) > restoredAt)
}

/**
 * Clear the remembered load failure after the journal has been written back in
 * a known-good shape (a successful restore), so the panel banner disappears.
 */
export function clearJournalLoadError() {
  loadError = null
}

/** Total bytes / file count below a directory tree (missing dirs count as zero). */
export function dirBytes(root) {
  let total = 0
  let files = 0
  const walk = (dir, depth) => {
    if (depth > 6) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      try {
        total += statSync(full).size
        files += 1
      } catch {}
    }
  }
  walk(root, 0)
  return { bytes: total, files }
}

/**
 * Delete the on-disk trash of one project (or every project when projectId is
 * null). Returns what was removed and which project dirs were touched, so the
 * caller never has to touch the filesystem itself (and tests can call it).
 */
export function purgeTrash(projectId = null) {
  let targets = []
  try {
    targets = readdirSync(TRASH_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return { removed: { bytes: 0, files: 0 }, projects: [] }
  }
  const chosen = projectId === null || projectId === undefined ? targets : targets.filter((id) => id === String(projectId))
  let bytes = 0
  let files = 0
  for (const id of chosen) {
    const stats = dirBytes(join(TRASH_DIR, id))
    bytes += stats.bytes
    files += stats.files
    rmSync(join(TRASH_DIR, id), { recursive: true, force: true })
  }
  return { removed: { bytes, files }, projects: chosen }
}

export function emptyJournal() {
  return {
    version: 3,
    updatedAt: new Date().toISOString(),
    config: {
      provider: '',
      model: '',
      auto: true,
      idleDelayMs: 25000,
      minNewEvents: 3,
      maxInputChars: 60000,
      maxPhaseContext: 12,
      throttleMs: 1500,
    },
    projects: {},
    sessions: {},
    backfill: { state: 'idle', projectId: null, processed: 0, total: 0, startedAt: null },
  }
}

export function loadJournal() {
  try {
    const raw = JSON.parse(readFileSync(FILE, 'utf8'))
    if (raw === null || typeof raw !== 'object') throw new Error('journal.json 顶层不是对象')
    const state = { ...emptyJournal(), ...raw }
    state.config = { ...emptyJournal().config, ...(raw.config ?? {}) }
    state.projects = raw.projects ?? {}
    state.sessions = raw.sessions ?? {}
    state.backfill = { ...emptyJournal().backfill, ...(raw.backfill ?? {}) }
    for (const record of Object.values(state.sessions)) {
      if (record.state === 'summarizing' || record.state === 'queued') record.state = 'idle'
    }
    migrateJournal(state)
    const pending = pendingCorruptBackups()[0]
    loadError =
      pending === undefined
        ? null
        : {
            at: pending.at,
            original: FILE,
            file: pending.path,
            bytes: pending.bytes,
            reason: 'corrupt-backup-present',
          }
    return state
  } catch (error) {
    // A corrupt journal must never be silently replaced by an empty one: keep the
    // original bytes aside so the user can still recover from disk, and expose the
    // failure so the panel can tell them what happened.
    if (existsSync(FILE)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const corrupt = `${FILE}.corrupt-${stamp}`
      try {
        renameSync(FILE, corrupt)
        loadError = {
          at: new Date().toISOString(),
          original: FILE,
          file: corrupt,
          reason: String(error?.message ?? error),
        }
        console.warn('[project-journal] journal.json 无法解析，已另存为', corrupt, loadError.reason)
      } catch (renameError) {
        loadError = { at: new Date().toISOString(), file: FILE, reason: `无法解析且无法另存：${String(renameError?.message ?? renameError)}` }
      }
    } else {
      // journal.json is gone but corrupt copies may still be on disk (the user
      // deleted the empty recovery file, or a restore never happened). Surface
      // them here too, otherwise the panel would silently show an empty project
      // list while recoverable data sits next to it.
      const pending = pendingCorruptBackups()[0]
      loadError =
        pending === undefined
          ? null
          : {
              at: pending.at,
              original: FILE,
              file: pending.path,
              bytes: pending.bytes,
              reason: 'corrupt-backup-present',
            }
    }
    return emptyJournal()
  }
}

export function saveJournal(state) {
  mkdirSync(DIR, { recursive: true })
  state.updatedAt = new Date().toISOString()
  const tmp = `${FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2))
  renameSync(tmp, FILE)
  // A successful write alone does not clear the corrupt-file banner: the boot
  // path persists an empty recovery state right after a bad load, and clearing
  // there would hide the warning before the user sees it. Only an explicit
  // clearJournalLoadError() (e.g. after restoring a backup) resets it.
}

/** One file copy per call, keeping the newest MAX_BACKUPS snapshots. */
export function backupJournal(tag = 'journal') {
  try {
    if (!existsSync(FILE)) return null
    mkdirSync(BACKUP_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = join(BACKUP_DIR, `${tag}-${stamp}.json`)
    writeFileSync(target, readFileSync(FILE))
    pruneBackups(tag)
    return target
  } catch {
    return null
  }
}

function pruneBackups(tag) {
  try {
    const files = readdirSync(BACKUP_DIR)
      .filter((name) => name.startsWith(`${tag}-`) && name.endsWith('.json'))
      .sort()
    for (const name of files.slice(0, Math.max(0, files.length - MAX_BACKUPS))) {
      unlinkSync(join(BACKUP_DIR, name))
    }
  } catch {}
}

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}


export function mainBranch() {
  return {
    id: MAIN_BRANCH,
    title: '主线',
    fromPhaseId: null,
    fromSeq: null,
    status: 'active',
    createdAt: new Date().toISOString(),
    note: '',
    seedSessionId: null,
  }
}

/**
 * Bring an older journal (v1/v2, single-line phases) up to the branch model.
 * Idempotent: every project ends up with a `main` branch and every phase and
 * session carries a branchId.
 */
export function migrateJournal(state) {
  const now = new Date().toISOString()
  for (const project of Object.values(state.projects ?? {})) {
    if (!Array.isArray(project.branches) || project.branches.length === 0) {
      project.branches = [mainBranch()]
    }
    const known = new Set(project.branches.map((branch) => branch.id))
    if (!known.has(MAIN_BRANCH)) project.branches.unshift(mainBranch())
    for (const branch of project.branches) {
      if (typeof branch.status !== 'string') branch.status = 'active'
      if (!Array.isArray(branch.sessions)) branch.sessions = []
    }
    project.phases = (project.phases ?? []).filter((phase) => {
      if (typeof phase.branchId !== 'string' || phase.branchId === '') phase.branchId = MAIN_BRANCH
      if (phase.redoOf === undefined) phase.redoOf = null
      // 软删收口（t26 ⑤）：早期版本只写 deletedAt，raw.status 仍是 active/planned/done。
      // 读时归一成 status:'deleted'，并把原状态存进 statusBeforeDelete 供恢复使用。
      if (phase.deletedAt !== undefined && phase.deletedAt !== null) {
        if (typeof phase.statusBeforeDelete !== 'string' || phase.statusBeforeDelete === 'deleted') {
          phase.statusBeforeDelete = typeof phase.status === 'string' && phase.status !== 'deleted' ? phase.status : 'active'
        }
        phase.status = 'deleted'
      } else if (phase.status === 'deleted') {
        // 没有 deletedAt 却标 deleted 的脏数据：就当没删过，别让阶段凭空消失。
        phase.status = typeof phase.statusBeforeDelete === 'string' && phase.statusBeforeDelete !== 'deleted' ? phase.statusBeforeDelete : 'active'
        delete phase.statusBeforeDelete
      }
      // 问题档案的置信度：读时补齐（只加字段，不改写 statement/quote 历史）。
      for (const problem of Array.isArray(phase.problems) ? phase.problems : []) {
        if (problem === null || typeof problem !== 'object') continue
        if (problem.confidence !== 'evidenced' && problem.confidence !== 'inferred') {
          problem.confidence = typeof problem.quote === 'string' && problem.quote.trim() !== '' ? 'evidenced' : 'inferred'
        }
      }
      // 作者元信息（v0.4.0）：迁移阶段**不补** summaryMeta。旧阶段缺失时由
      // phaseSummaryMeta() 在读期推断（inferred:true），绝不把推断值写进磁盘——
      // 一旦落盘，「作者：未知 · 旧数据推断」就变成了假的历史记录。
      return known.has(phase.branchId)
    })
    const active = project.branches.find((branch) => branch.id === project.activeBranchId)
    if (active === undefined || active.status !== 'active') project.activeBranchId = MAIN_BRANCH
    if (project.updatedAt === undefined) project.updatedAt = now
  }
  for (const record of Object.values(state.sessions ?? {})) {
    if (typeof record.branchId !== 'string' || record.branchId === '') record.branchId = MAIN_BRANCH
  }
  state.version = 3
  return state
}

export function branchOf(project, branchId) {
  return (project.branches ?? []).find((branch) => branch.id === branchId)
}

/** Phases of one branch, in branch-local seq order. */
export function branchPhases(project, branchId) {
  return (project.phases ?? [])
    .filter((phase) => (phase.branchId ?? MAIN_BRANCH) === branchId)
    .filter((phase) => phase.deletedAt === undefined || phase.deletedAt === null)
}

/**
 * 0.6.0 R20：可能性（possibility）——模型归纳时「没写进主线、但可能有用」的候选。
 *
 * 设计取舍：
 *   - 它**不是问题**，不进未解决计数，也不参与 open 统计（验收 E20-3）。
 *   - 只有 candidate 卡在「可能性」里；用户点「迁回」先落 draft，二次确认才真的写进
 *     摘要/问题/下一步；写成功才置 accepted 并留审计字段（谁在什么时候迁到哪）。
 *   - 来源只认 `model`（模型在 JSON 里给的候选）与 `user`（面板手填），
 *     两者都必须带来源会话或明确是用户输入，否则整条丢弃（设计 §4.2）。
 */
/**
 * 候选文本归一：只折叠空白、去首尾，**不截断**。
 *
 * 0.6.0 返工 R-1：上一版直接 clampText(…, 500)，面板里贴 501 字会被悄悄砍成 500 字收下，
 * 用户却以为整段都保存了——这是数据静默丢失，和 0.6 系列「消除静默丢失」的目标冲突。
 * 现在超长一律由调用方明确拒绝（路由 400），模型来源的超长候选则整条丢弃，不做半截兜底。
 */
export function normalizePossibilityText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

/** 候选文本长度（按码点算，和 UI 的「≤500 字」口径一致；代理对算一个字）。 */
export function possibilityTextLength(value) {
  return [...normalizePossibilityText(typeof value === 'string' ? value : '')].length
}

export function normalizePossibility(raw, { source, sessionId, branchId, at } = {}) {
  // 模型按 schema 给的是字符串数组（`possibilities: ["..."]`），面板手填给的是对象。
  const value = typeof raw === 'string' ? { text: raw } : raw
  if (value === null || typeof value !== 'object') return null
  const text = normalizePossibilityText(value.text ?? value.statement ?? '')
  if (text === '') return null
  // R-1：超长不截断、不兜底，整条不收（路由层会先给出 400 和明确长度）。
  if ([...text].length > MAX_POSSIBILITY_TEXT) return null
  const kind = source === 'user' ? 'user' : source === 'model' ? 'model' : null
  if (kind === null) return null
  const fromSession = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
  if (fromSession === '' && kind === 'model') return null
  const status = value.status === 'accepted' || value.status === 'dismissed' ? value.status : 'candidate'
  // createdAt：用户/导入可以指定（测试与迁移需要），模型不指定就用当前时间。
  const createdAt = typeof value.createdAt === 'string' && value.createdAt !== '' ? value.createdAt : (at ?? new Date().toISOString())
  return {
    id: typeof value.id === 'string' && value.id !== '' ? value.id : newId('po'),
    text,
    source: kind,
    sourceSessionId: fromSession === '' ? null : fromSession,
    createdAt,
    status,
    branchId: typeof branchId === 'string' && branchId !== '' ? branchId : MAIN_BRANCH,
  }
}

/** 阶段上的候选列表（读时兜底成空数组，旧数据不用迁移）。 */
export function phasePossibilities(phase) {
  return Array.isArray(phase?.possibilities) ? phase.possibilities : []
}

/** 项目内所有候选（按 branch 过滤），用于上限与归档。 */
export function projectPossibilities(project, branchId) {
  const wanted = typeof branchId === 'string' && branchId !== '' ? branchId : null
  const rows = []
  for (const phase of project?.phases ?? []) {
    for (const item of phasePossibilities(phase)) {
      const itemBranch = typeof item.branchId === 'string' && item.branchId !== '' ? item.branchId : (phase.branchId ?? MAIN_BRANCH)
      if (wanted !== null && itemBranch !== wanted) continue
      rows.push({ phase, item })
    }
  }
  return rows
}

/**
 * 归档：每阶段最多 20 条、每项目最多 200 条，超出的**只归档最旧的**，
 * 并把原文、来源、归档时间记进 `phase.possibilityArchive`，不悄悄丢内容。
 *
 * 0.6.1 R20-1：归档桶自己也有上限（20），超了就只能丢掉最早的几条。0.6.0 是直接
 * `bucket.slice(-20)`，丢了多少不留痕迹——界面写「归档」但用户以为内容还在。
 * 现在把丢掉的条数累计到 `phase.possibilityArchiveDropped`，界面据此如实提示。
 */
export function prunePossibilities(project, now) {
  const at = now ?? new Date().toISOString()
  const archived = []
  const archiveOf = (phase) => {
    if (!Array.isArray(phase.possibilityArchive)) phase.possibilityArchive = []
    return phase.possibilityArchive
  }
  // 归档桶超限时只保留最近 20 条，并把丢掉的条数累计下来（不是静默）。
  const trimArchive = (phase) => {
    const bucket = phase.possibilityArchive
    if (!Array.isArray(bucket) || bucket.length <= MAX_POSSIBILITIES_PER_PHASE) return 0
    const dropped = bucket.length - MAX_POSSIBILITIES_PER_PHASE
    phase.possibilityArchive = bucket.slice(-MAX_POSSIBILITIES_PER_PHASE)
    phase.possibilityArchiveDropped = (Number(phase.possibilityArchiveDropped ?? 0) || 0) + dropped
    return dropped
  }
  // 1) 每阶段上限：保留 accepted + 最新的候选，归档最旧的 candidate。
  for (const phase of project?.phases ?? []) {
    const list = phasePossibilities(phase)
    if (list.length <= MAX_POSSIBILITIES_PER_PHASE) continue
    const keep = []
    const drop = []
    // accepted 一律保留；其余按 createdAt 从新到旧取，凑够上限。
    const candidates = list.filter((item) => item.status !== 'accepted')
    const accepted = list.filter((item) => item.status === 'accepted')
    const sorted = [...candidates].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    const room = Math.max(0, MAX_POSSIBILITIES_PER_PHASE - accepted.length)
    const keptCandidates = sorted.slice(0, room)
    const keptIds = new Set([...accepted, ...keptCandidates].map((item) => item.id))
    for (const item of list) {
      if (keptIds.has(item.id)) keep.push(item)
      else drop.push(item)
    }
    phase.possibilities = keep
    const bucket = archiveOf(phase)
    for (const item of drop) {
      bucket.push({ ...item, archivedAt: at, archivedReason: 'phase-limit' })
      archived.push(item)
    }
    if (bucket.length > MAX_POSSIBILITIES_PER_PHASE) trimArchive(phase)
  }
  // 2) 项目上限：只归档 candidate，accepted 不动。
  const rows = projectPossibilities(project)
  const candidates = rows.filter((row) => row.item.status !== 'accepted')
  if (candidates.length > MAX_PROJECT_POSSIBILITIES) {
    const sorted = [...candidates].sort((a, b) => String(b.item.createdAt ?? '').localeCompare(String(a.item.createdAt ?? '')))
    const keepIds = new Set(sorted.slice(0, MAX_PROJECT_POSSIBILITIES).map((row) => row.item.id))
    for (const row of candidates) {
      if (keepIds.has(row.item.id)) continue
      row.phase.possibilities = phasePossibilities(row.phase).filter((item) => item.id !== row.item.id)
      const bucket = archiveOf(row.phase)
      bucket.push({ ...row.item, archivedAt: at, archivedReason: 'project-limit' })
      if (bucket.length > MAX_POSSIBILITIES_PER_PHASE) trimArchive(row.phase)
      archived.push(row.item)
    }
  }
  return archived
}

/** 往一个阶段里加候选（来源校验 + 上限裁剪都在这里收口）。 */
export function addPossibilities(state, project, phase, list, { source, sessionId, branchId } = {}) {
  // 0.6.1 R-1b：调用方要能分辨「为什么没写进去」。0.6.0 把「重复」和「校验不过」混成同一个
  // 布尔（added === 0），于是手工入口对「缺 sessionId 的 model 候选」报成 duplicate-or-invalid，
  // 用户会以为是自己填重复了，实际是调用方式不对。这里把跳过原因分开计数。
  const skipped = { duplicate: 0, invalid: 0, missingSession: 0 }
  if (!Array.isArray(list) || list.length === 0) return { added: 0, archived: 0, skipped }
  const now = new Date().toISOString()
  let added = 0
  for (const raw of list) {
    const item = normalizePossibility(raw, { source, sessionId, branchId: branchId ?? phase?.branchId, at: now })
    if (item === null) {
      // normalizePossibility 返回 null 的两种成因：文本/长度/来源非法，或 model 来源没有会话出处。
      const text = normalizePossibilityText(typeof raw === 'string' ? raw : (raw?.text ?? raw?.statement ?? ''))
      const kind = source === 'user' ? 'user' : source === 'model' ? 'model' : null
      const fromSession = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
      const missingSession = kind === 'model' && fromSession === '' && text !== '' && [...text].length <= MAX_POSSIBILITY_TEXT
      if (missingSession) skipped.missingSession += 1
      else skipped.invalid += 1
      continue
    }
    const existing = phasePossibilities(phase).find((row) => row.text === item.text && row.status === 'candidate')
    if (existing !== undefined) {
      skipped.duplicate += 1
      continue
    }
    if (!Array.isArray(phase.possibilities)) phase.possibilities = []
    phase.possibilities.push(item)
    added += 1
  }
  const archived = added > 0 ? prunePossibilities(project, now).length : 0
  if (added > 0 && state !== null && typeof state === 'object') {
    project.updatedAt = now
  }
  return { added, archived, skipped }
}

export function emptyProject(id, title, path, order) {
  return { id, title, path, order, updatedAt: null, phases: [], branches: [mainBranch()], activeBranchId: MAIN_BRANCH }
}

export function ensureProject(state, { id, title, path }, order) {
  let project = state.projects[id]
  if (project === undefined) {
    project = emptyProject(id, title, path, order)
    state.projects[id] = project
  } else {
    project.title = title
    project.path = path
    project.order = order
  }
  if (!Array.isArray(project.phases)) project.phases = []
  if (!Array.isArray(project.branches) || project.branches.length === 0) project.branches = [mainBranch()]
  if (typeof project.activeBranchId !== 'string' || project.activeBranchId === '') project.activeBranchId = MAIN_BRANCH
  project.phases.forEach((phase) => {
    if (typeof phase.branchId !== 'string' || phase.branchId === '') phase.branchId = MAIN_BRANCH
  })
  return project
}

/** Keep each branch's phases ordered by start time; seq is branch-local. */
/**
 * 时间线排序（0.6.0 R17）：按归一化 epoch 升序，缺失时间的阶段排末尾，
 * 同值一律按进入本次排序前的原数组索引做稳定 tie-break——不伪造先后。
 */
function orderByTimeline(phases) {
  const decorated = phases.map((phase, index) => ({ phase, index, at: phaseTimelineTime(phase) }))
  decorated.sort((a, b) => {
    if (a.at === null && b.at === null) return a.index - b.index
    if (a.at === null) return 1
    if (b.at === null) return -1
    if (a.at !== b.at) return a.at - b.at
    return a.index - b.index
  })
  return decorated.map((item) => item.phase)
}

export function resequence(project) {
  const groups = new Map()
  for (const phase of project.phases) {
    if (phase.deletedAt !== undefined && phase.deletedAt !== null) continue
    const branchId = phase.branchId ?? MAIN_BRANCH
    if (!groups.has(branchId)) groups.set(branchId, [])
    groups.get(branchId).push(phase)
  }
  const ordered = []
  const append = (phases) => {
    orderByTimeline(phases).forEach((phase, index) => {
      phase.seq = index + 1
      ordered.push(phase)
    })
  }
  for (const branch of project.branches ?? [mainBranch()]) {
    append(groups.get(branch.id) ?? [])
  }
  for (const [branchId, phases] of groups) {
    if ((project.branches ?? []).some((branch) => branch.id === branchId)) continue
    append(phases)
  }
  const kept = project.phases.filter((phase) => phase.deletedAt !== undefined && phase.deletedAt !== null)
  project.phases = [...ordered, ...kept]
}

function clampText(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function normalizeKey(value) {
  return String(value ?? '')
    .replace(/[\s，。、；：！？,.;:!?（）()「」“”"'`~·\-—]/g, '')
    .toLowerCase()
}

export function phaseContext(project, maxPhases) {
  const phases = project.phases
    .filter((phase) => phase.deletedAt === undefined || phase.deletedAt === null)
    .slice(-Math.max(1, maxPhases))
  if (phases.length === 0) return '（还没有阶段：这是该项目的第一个阶段）'
  return phases
    .map((phase) => {
      const problems = phase.problems.length === 0 ? '' : `；问题：${phase.problems.map((p) => p.statement).join(' / ')}`
      const next = Array.isArray(phase.nextSteps) && phase.nextSteps.length > 0 ? `；下一步：${phase.nextSteps.slice(0, 3).join(' / ')}` : ''
      return `${phase.seq}. [${phase.id}] ${phase.title}（${phase.status}）— ${clampText(phase.summary, 120)}${problems}${next}`
    })
    .join('\n')
}

export function branchContext(project, branchId, maxPhases) {
  // 0.6.0 R23：「只记录」的阶段不进模型归纳上下文（用户明确说过这条不该被当成项目进展）。
  // 「影响后续」的阶段进，但明确标成「用户意图」，让模型把它当约束而不是既成事实。
  // 0.6.0 返工 R-10：影响后续的阶段优先用 fusion（模型自己归纳过的意图）而不是用户原文，
  // 融合内容缺失时才回落原文并标「未融合」。
  const phases = branchPhases(project, branchId)
  const visible = phases.filter((phase) => phase.manual !== true || phaseImpact(phase) === 'affect_future')
  if (visible.length === 0) return '（这条分支还没有阶段：这是它的第一个阶段）'
  return visible
    .slice(-Math.max(1, maxPhases))
    .map((phase) => {
      const problems = phase.problems.length === 0 ? '' : `；问题：${phase.problems.map((p) => p.statement).join(' / ')}`
      const next = Array.isArray(phase.nextSteps) && phase.nextSteps.length > 0 ? `；下一步：${phase.nextSteps.slice(0, 3).join(' / ')}` : ''
      const manual = phase.manual === true && phaseImpact(phase) === 'affect_future'
      if (manual) {
        const intent = phaseIntent(phase)
        const scope = intent.scope.length === 0 ? '' : `；影响范围：${intent.scope.join(' / ')}`
        const pending = intent.pending.length === 0 ? '' : `；待确认：${intent.pending.join(' / ')}`
        const label = intent.fused ? '（用户意图·已融合，影响后续）' : '（用户意图·未融合，影响后续）'
        return `${phase.seq}. [${phase.id}] ${phase.title}${label}（${phase.status}）— ${clampText(phaseIntentLine(phase), 200)}${scope}${pending}${problems}${next}`
      }
      return `${phase.seq}. [${phase.id}] ${phase.title}（${phase.status}）— ${clampText(phase.summary, 120)}${problems}${next}`
    })
    .join('\n')
}

export function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/**
 * Turn the raw session log into a compact digest for the summarizer.
 * Only the delta after `cursorSeq` is considered, and the digest keeps the
 * newest lines when it exceeds `maxChars`.
 */
export function buildDigest(events, cursorSeq, options) {
  const maxChars = Math.max(4000, Number(options?.maxChars ?? 60000))
  const cursor = Number.isFinite(Number(cursorSeq)) ? Number(cursorSeq) : -1
  const userTexts = []
  const lines = []
  let maxSeq = cursor
  let userEvents = 0
  let newCount = 0
  for (const event of Array.isArray(events) ? events : []) {
    const seq = Number(event?.seq ?? 0)
    if (!Number.isFinite(seq) || seq <= cursor) continue
    maxSeq = Math.max(maxSeq, seq)
    const data = event.data ?? {}
    if (event.type === 'user/message') {
      const text = contentText(data.content)
      if (text === '') continue
      userEvents += 1
      userTexts.push(text)
      lines.push(`U: ${clampText(text, 1200)}`)
      newCount += 1
    } else if (event.type === 'assistant/message') {
      const message = data.message ?? {}
      if (data.stream === true) continue
      const text = contentText(message.content)
      if (text === '') continue
      lines.push(`A: ${clampText(text, 1500)}`)
      newCount += 1
    } else if (event.type === 'tool/result') {
      const error = data.error
      if (error === undefined || error === null) continue
      const name = clampText(data.name ?? data.message?.toolName ?? 'tool', 40)
      const reason = clampText(error.reason ?? error.message ?? error.code ?? '', 160)
      lines.push(`E: ${name} 失败 ${reason}`)
      newCount += 1
    }
  }
  const header = []
  if (options?.session) {
    header.push(`[会话] ${options.session.title ?? ''}`)
  }
  if (options?.phaseContext) header.push(`[已有阶段链]\n${options.phaseContext}`)
  header.push('[本次新增]')
  const head = header.join('\n')
  let body = lines.join('\n')
  if (head.length + body.length > maxChars) {
    const room = Math.max(1000, maxChars - head.length)
    body = body.slice(Math.max(0, body.length - room))
    body = body.slice(Math.max(0, body.indexOf('\n', 0) + 1))
  }
  return {
    text: `${head}\n${body}`,
    maxSeq,
    newCount,
    userEvents,
    userText: userTexts.join('\n'),
  }
}

function problemVocabulary(phase) {
  const keys = new Set()
  for (const problem of phase.problems) keys.add(normalizeKey(problem.statement))
  return keys
}

/**
 * Apply one model answer. All model output is treated as untrusted: unknown
 * ids create phases, manual fields stay untouched, and a problem quote is only
 * kept when it actually appears in the user text we sent.
 */
export function applySummary(state, input) {
  const { project, sessionId, sessionStart, parsed, userText } = input
  const source = input.source === undefined || input.source === null ? null : input.source
  const branchId = typeof input.branchId === 'string' && input.branchId !== '' ? input.branchId : MAIN_BRANCH
  const local = branchPhases(project, branchId)
  const now = new Date().toISOString()
  const created = []
  const touched = new Set()
  const phases = Array.isArray(parsed?.phases) ? parsed.phases : []
  for (const candidate of phases) {
    if (candidate === null || typeof candidate !== 'object') continue
    const title = clampText(candidate.title, MAX_PHASE_TITLE)
    if (title === '') continue
    let phase
    if (typeof candidate.id === 'string' && candidate.id !== '') {
      phase = local.find((item) => item.id === candidate.id)
    }
    if (phase === undefined) {
      phase = local.find((item) => normalizeKey(item.title) === normalizeKey(title))
    }
    if (phase === undefined) {
      phase = {
        id: newId('ph'),
        seq: local.length + 1,
        branchId,
        redoOf: null,
        title,
        summary: '',
        status: 'active',
        startedAt: candidate.startedAt ?? sessionStart ?? now,
        endedAt: null,
        sessions: [],
        artifacts: [],
        manual: false,
        nextSteps: [],
        problems: [],
        sourceSessionId: source?.sessionId ?? null,
        sourceSeq: Number.isFinite(Number(source?.seq)) ? Number(source.seq) : null,
      }
      const previousActive = [...local].reverse().find((item) => item.status === 'active')
      if (previousActive !== undefined && previousActive.id !== phase.id) {
        previousActive.status = 'done'
        previousActive.endedAt = phase.startedAt
      }
      project.phases.push(phase)
      local.push(phase)
      created.push(phase.id)
    }
    touched.add(phase.id)
    if ((phase.sourceSessionId === undefined || phase.sourceSessionId === null) && typeof source?.sessionId === 'string') {
      phase.sourceSessionId = source.sessionId
      phase.sourceSeq = Number.isFinite(Number(source?.seq)) ? Number(source.seq) : null
    }
    if (phase.manual !== true) {
      if (phase.redoOf === null || phase.redoOf === undefined) phase.title = title
      if (typeof candidate.summary === 'string' && candidate.summary.trim() !== '') {
        phase.summary = clampText(candidate.summary, MAX_PHASE_SUMMARY)
      }
      if (STATUSES.has(candidate.status)) {
        phase.status = candidate.status
        if (candidate.status === 'done' && phase.endedAt === null) phase.endedAt = now
      }
      // 作者元信息（v0.4.0）：只有模型真的改写了这条阶段内容才记一笔。
      // manual 阶段内容没动，作者仍应显示上次手改的人（§14 Q3）。
      // F5：没有真实作者信息（连模型名都没有）时干脆不写字段——让 phaseBrief 读时给
      // `inferred: true` 的兜底，而不是往磁盘里塞一条 `by:'model', model:null` 的假记录。
      const meta = input.meta === null || typeof input.meta !== 'object' ? {} : input.meta
      const author = typeof meta.model === 'string' ? meta.model.trim() : ''
      if (author !== '') {
        phase.summaryMeta = {
          v: 1,
          by: 'model',
          at: now,
          model: author,
          provider: typeof meta.provider === 'string' && meta.provider !== '' ? meta.provider : null,
          sessionId: sessionId === undefined || sessionId === null ? null : String(sessionId),
          seq: Number.isFinite(Number(source?.seq)) ? Number(source.seq) : null,
          restoredFrom: null,
        }
      }
    }
    // 0.6.0 R23：「影响后续」的手动阶段可以被模型融合——但只写 fusion 审计字段，
    // 不覆盖人写的标题/总结/状态。作者标记为 user（内容是人的意图，模型只做了归纳）。
    if (phase.manual === true && phaseImpact(phase) === 'affect_future' && candidate.fusion !== null && typeof candidate.fusion === 'object') {
      const meta = input.meta === null || typeof input.meta !== 'object' ? {} : input.meta
      const fusionSummary = clampText(candidate.fusion.summary, MAX_PHASE_SUMMARY)
      const fusionScope = Array.isArray(candidate.fusion.scope) ? candidate.fusion.scope.map((item) => clampText(item, 200)).filter((item) => item !== '').slice(0, 8) : []
      const fusionPending = Array.isArray(candidate.fusion.pending) ? candidate.fusion.pending.map((item) => clampText(item, 200)).filter((item) => item !== '').slice(0, 8) : []
      phase.fusion = {
        at: now,
        by: 'model',
        model: typeof meta.model === 'string' && meta.model !== '' ? meta.model : null,
        provider: typeof meta.provider === 'string' && meta.provider !== '' ? meta.provider : null,
        sessionId: sessionId === undefined || sessionId === null ? null : String(sessionId),
        summary: fusionSummary,
        scope: fusionScope,
        pending: fusionPending,
      }
      phase.summaryMeta = {
        v: 1,
        by: 'user',
        at: now,
        model: typeof meta.model === 'string' && meta.model !== '' ? meta.model : null,
        provider: typeof meta.provider === 'string' && meta.provider !== '' ? meta.provider : null,
        sessionId: sessionId === undefined || sessionId === null ? null : String(sessionId),
        seq: Number.isFinite(Number(source?.seq)) ? Number(source.seq) : null,
        restoredFrom: null,
        fused: true,
      }
    }
    if (Array.isArray(candidate.nextSteps) && phase.manual !== true) {
      const steps = candidate.nextSteps
        .map((step) => clampText(step, 120))
        .filter((step) => step !== '')
        .slice(0, 6)
      if (steps.length > 0) phase.nextSteps = steps
    }
    // 0.6.0 R23：手动阶段（「只记录」/「影响后续」）的产物记录是人写的，模型不能往里塞。
    if (phase.manual !== true && Array.isArray(candidate.artifacts)) {
      for (const artifact of candidate.artifacts) {
        const value = clampText(artifact, 160)
        if (value !== '' && !phase.artifacts.includes(value)) phase.artifacts.push(value)
      }
      phase.artifacts = phase.artifacts.slice(0, 12)
    }
    if (sessionId !== undefined && sessionId !== null && !phase.sessions.includes(String(sessionId))) {
      phase.sessions.push(String(sessionId))
    }
    const known = problemVocabulary(phase)
    for (const candidateProblem of Array.isArray(candidate.problems) ? candidate.problems : []) {
      if (candidateProblem === null || typeof candidateProblem !== 'object') continue
      const statement = clampText(candidateProblem.statement, MAX_PROBLEM_TEXT)
      if (statement === '') continue
      const quote = typeof candidateProblem.quote === 'string' && userText.includes(candidateProblem.quote.trim())
        ? clampText(candidateProblem.quote, MAX_PROBLEM_TEXT)
        : ''
      const confidence = quote === '' ? 'inferred' : 'evidenced'
      const resolution = clampText(candidateProblem.resolution, MAX_PROBLEM_TEXT)
      const status = candidateProblem.status === 'open' ? 'open' : 'solved'
      const key = normalizeKey(statement)
      const existing = phase.problems.find((problem) => normalizeKey(problem.statement) === key)
      if (existing !== undefined) {
        if (existing.manual !== true) {
          existing.statement = statement
          existing.resolution = resolution
          existing.status = status
          if (quote !== '') existing.quote = quote
          // 有原话就是有证据；没有就显式降级为推测（t26 ②）。
          existing.confidence = quote === '' ? problemConfidence(existing) : 'evidenced'
        }
      } else {
        phase.problems.push({
          id: newId('pb'),
          statement,
          quote,
          confidence,
          resolution,
          status,
          at: now,
          sessionId: String(sessionId ?? ''),
          manual: false,
        })
        known.add(key)
      }
    }
    // 0.6.0 R20：模型在同一个 JSON 里可以给 possibilities（它觉得可能漏记、但也许有用的东西）。
    // 这些只进候选，不动摘要/问题/下一步——迁回是用户的一次明确动作。
    if (Array.isArray(candidate.possibilities) && candidate.possibilities.length > 0) {
      addPossibilities(state, project, phase, candidate.possibilities, {
        source: 'model',
        sessionId: String(sessionId ?? ''),
        branchId: phase.branchId ?? branchId,
      })
    }
    // active 阶段没有 nextSteps 时，用未解决的问题兜底，保证「接下来做什么」不为空。
    if (phase.manual !== true && phase.status === 'active' && (!Array.isArray(phase.nextSteps) || phase.nextSteps.length === 0)) {
      const open = (Array.isArray(phase.problems) ? phase.problems : [])
        .filter((problem) => problem.status === 'open')
        .map((problem) => `处理：${String(problem.statement || '').slice(0, 110)}`)
        .filter((step) => step.trim() !== '处理：')
        .slice(0, 3)
      if (open.length > 0) phase.nextSteps = open
    }
  }
  if (created.length > 0) resequence(project)
  project.updatedAt = now
  return { created, touched: [...touched] }
}

/**
 * 问题档案的可信度（t26 ②）：有原话（quote）才算「有证据」，否则降级为推测。
 * 旧数据没有 confidence 字段，读时按 quote 是否存在推导——不重写历史记录。
 */
export function problemConfidence(problem) {
  if (problem === null || typeof problem !== 'object') return 'inferred'
  if (problem.confidence === 'evidenced' || problem.confidence === 'inferred') return problem.confidence
  return typeof problem.quote === 'string' && problem.quote.trim() !== '' ? 'evidenced' : 'inferred'
}

/**
 * 0.6.0 R21：分支派生统计。设计 §3.6 要求「所有派生统计、问题计数、推断计数、
 * possibilities、artifact 清理和上下文均调用 branchPhases(project, branchId)」。
 * 这里把口径收在一处，避免各处各自遍历 project.phases 造成跨分支串味。
 */
export function branchStats(project, branchId) {
  const phases = branchPhases(project, branchId)
  let open = 0
  let openInferred = 0
  let nextSteps = 0
  let candidates = 0
  let artifacts = 0
  for (const phase of phases) {
    for (const problem of Array.isArray(phase.problems) ? phase.problems : []) {
      if (problem.status !== 'open') continue
      open += 1
      if (problemConfidence(problem) === 'inferred') openInferred += 1
    }
    if (Array.isArray(phase.nextSteps)) nextSteps += phase.nextSteps.length
    candidates += phasePossibilities(phase).filter((item) => item.status === 'candidate').length
    if (Array.isArray(phase.artifacts)) artifacts += phase.artifacts.length
  }
  const last = phases.slice(-1)[0] ?? null
  // 0.6.1 R17g：本分支里「结束早于开始」的阶段数，界面据此给一条可点的提示。
  let inverted = 0
  for (const phase of phases) {
    if (phaseTimeMeta(phase).inverted === true) inverted += 1
  }
  return {
    branchId,
    // 同一批共用时间戳的阶段数（>1 时界面提示「同一批时间戳」，不假装有先后）。
    duplicateStarts: duplicateStartCount(phases),
    // 时间倒挂（结束早于开始）的阶段数，历史数据遗留，只提示不修改。
    invertedStarts: inverted,
    phaseCount: phases.length,
    currentPhaseId: last === null ? null : last.id,
    // open = 有原话（evidenced）口径，openAll = 含推测；与 evidenceReport 的字段名保持一致。
    open: open - openInferred,
    openAll: open,
    openInferred,
    nextSteps,
    candidates,
    artifacts,
  }
}

/** 项目下每条分支的一组计数（UI 角标与 /api/state 共用）。 */
export function projectBranchStats(project) {
  const branches = Array.isArray(project?.branches) && project.branches.length > 0 ? project.branches : [mainBranch()]
  const stats = {}
  for (const branch of branches) stats[branch.id] = branchStats(project, branch.id)
  return stats
}

/** 一条 artifacts 记录的磁盘存在性（t26 ③）：面板据此置灰并提供清理。 */
export function artifactEntries(projectPath, phase) {
  const list = Array.isArray(phase?.artifacts) ? phase.artifacts : []
  const root = typeof projectPath === 'string' ? projectPath : ''
  return list.map((name) => {
    const label = String(name ?? '')
    const path = label === '' ? '' : isAbsolute(label) ? label : join(root, label)
    let exists = false
    if (path !== '') {
      try {
        exists = existsSync(path)
      } catch {
        exists = false
      }
    }
    return { name: label, path, exists }
  })
}

/**
 * 归纳/手改/回退的作者四态（v0.4.0，设计 §5.2）。
 * `model` 由摘要模型写入，`user` 是面板手改，`restore` 是回退一版，`unknown` 是旧数据推断。
 */
export const SUMMARY_AUTHORS = ['model', 'user', 'restore', 'unknown']

/**
 * 面板/导出看到的作者元信息：永远返回一个对象。
 * 旧数据缺失或非法时给兜底并标 `inferred:true`——兜底只在内存里，不回写磁盘。
 */
/**
 * 把任意历史时间值转成可展示的字符串：ISO 原样保留，数字转 ISO，非法/缺失给 null。
 * 0.6.0 之前 122/123 个阶段的 startedAt 是 number，旧代码只认 string → 面板必然显示「时间未知」。
 */
export function timestampText(value) {
  const at = normalizeTimestamp(value)
  if (at === null) return null
  if (typeof value === 'string' && value.trim() !== '') return value
  return new Date(at).toISOString()
}

export function phaseSummaryMeta(phase) {
  const meta = phase?.summaryMeta
  if (meta !== null && typeof meta === 'object' && timestampText(meta.at) !== null) {
    return {
      v: 1,
      by: SUMMARY_AUTHORS.includes(meta.by) ? meta.by : 'unknown',
      at: timestampText(meta.at),
      model: typeof meta.model === 'string' && meta.model !== '' ? meta.model : null,
      provider: typeof meta.provider === 'string' && meta.provider !== '' ? meta.provider : null,
      sessionId: typeof meta.sessionId === 'string' && meta.sessionId !== '' ? meta.sessionId : null,
      seq: Number.isFinite(Number(meta.seq)) ? Number(meta.seq) : null,
      restoredFrom: typeof meta.restoredFrom === 'string' && meta.restoredFrom !== '' ? meta.restoredFrom : null,
      inferred: false,
    }
  }
  const at = timestampText(phase?.updatedAt) ?? timestampText(phase?.startedAt)
  return {
    v: 1,
    by: phase?.manual === true ? 'user' : 'unknown',
    at,
    model: null,
    provider: null,
    sessionId: null,
    seq: null,
    restoredFrom: null,
    inferred: true,
  }
}

export function phaseBrief(phase, projectPath) {
  return {
    id: phase.id,
    seq: phase.seq,
    branchId: phase.branchId ?? MAIN_BRANCH,
    redoOf: phase.redoOf ?? null,
    title: phase.title,
    summary: phase.summary,
    status: phase.status,
    startedAt: phase.startedAt,
    endedAt: phase.endedAt,
    timeMeta: phaseTimeMeta(phase),
    sessions: phase.sessions,
    artifacts: phase.artifacts,
    artifactStatus: artifactEntries(projectPath, phase),
    manual: phase.manual === true,
    impact: phaseImpact(phase),
    fusion: phase.fusion ?? null,
    steer: phase.steer ?? null,
    summaryMeta: phaseSummaryMeta(phase),
    nextSteps: Array.isArray(phase.nextSteps) ? phase.nextSteps : [],
    possibilities: phasePossibilities(phase),
    possibilityArchiveCount: Array.isArray(phase.possibilityArchive) ? phase.possibilityArchive.length : 0,
    // 0.6.1 R20-1：归档桶自己也有 20 条上限，超出被丢掉的条数记在这里，界面要如实提示。
    possibilityArchiveDropped: Number(phase.possibilityArchiveDropped ?? 0) || 0,
    problems: (Array.isArray(phase.problems) ? phase.problems : []).map((problem) => ({
      ...problem,
      confidence: problemConfidence(problem),
    })),
    revisions: Array.isArray(phase.revisions) ? phase.revisions.slice(-5) : [],
    revisionCount: Array.isArray(phase.revisions) ? phase.revisions.length : 0,
  }
}
