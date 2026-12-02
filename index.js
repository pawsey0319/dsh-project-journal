/**
 * Project Journal (Host half).
 *
 * Responsibilities:
 *   - reconcile DSH workspaces (projects) into a durable journal;
 *   - summarize finished sessions into project phases + problem records;
 *   - backfill history, one session at a time;
 *   - move a session between projects by rewriting the live workspace domain;
 *   - expose everything over one HTTP prefix for the client half.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import {

  BACKUP_DIR,
  TRASH_DIR,
  FILE,
  MAIN_BRANCH,
  MAX_BRANCHES,
  UNASSIGNED,
  addPossibilities,
  applySummary,
  artifactEntries,
  branchContext,
  branchOf,
  branchPhases,
  branchStats,
  projectBranchStats,
  backupJournal,
  buildDigest,
  clearJournalLoadError,
  contentText,
  corruptBackups,
  dirBytes,
  ensureProject,
  journalLoadError,
  loadJournal,
  migrateJournal,
  newId,
  phaseBrief,
  phaseSummaryMeta,
  phaseTimeMeta,
  phaseTimelineTime,
  phaseContext,
  phaseImpact,
  phaseIntent,
  phaseIntentLine,
  normalizeImpact,
  DEFAULT_PHASE_IMPACT,
  problemConfidence,
  purgeTrash,
  recordRestore,
  resequence,
  saveJournal,
  normalizeTimestamp,
  normalizePossibility,
  possibilityTextLength,
  MAX_POSSIBILITY_TEXT,
  phasePossibilities,
  prunePossibilities,
} from './journal-store.js'

/** 按「码点」截断，绝不在代理对中间砍断（emoji 安全）。
 *  数组原样按元素切；其它值转字符串后按 Array.from 切。
 *  审计项 E-02/F-03：`str.slice(0,N)` 可能产生孤立代理 → JSON/UTF-8 往返出现 U+FFFD。 */
function uslice(value, count) {
  if (Array.isArray(value)) return value.slice(0, count)
  const text = value === null || value === undefined ? '' : String(value)
  const chars = Array.from(text)
  return chars.length > count ? chars.slice(0, count).join('') : text
}

export const name = 'dsh-project-journal'
export const inject = ['webServer', 'storageDomain', 'sessionQuery', 'llm']

const PREFERRED = ['/x-journal', '/x-journal-b', '/x-journal-c', '/x-journal-d']
const WORKSPACE_FILE = join(homedir(), '.dsh', 'storages', 'workspace.json')
const ARTIFACT_EXT = new Set(['.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.pdf', '.pages', '.numbers', '.key'])
const ARTIFACT_SKIP = new Set(['node_modules', '.git', '.cache', 'dist', 'build', 'out', '.next', 'Library', '.Trash', '.npm'])

function findFileByName(root, name, limit = 1) {
  const target = String(name ?? '')
  if (target === '') return []
  const found = []
  const walk = (dir, depth) => {
    if (depth > 5 || found.length >= limit) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= limit) return
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') continue
      const full = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (entry.isFile() && entry.name === target) found.push(full)
    }
  }
  walk(root, 0)
  return found
}

/**
 * 0.6.0 R19：把 `name`（绝对路径 / 项目相对路径 / 只有文件名）解析成**项目根内**的真实路径。
 *
 * 规则（缺一不可，全在服务端判定，不信客户端）：
 *   1) 名字里不许有空字节、不许是空串；
 *   2) 绝对路径与 `..` 一律先按项目根解析成绝对路径，再做**字面前缀**判定（防 `/a/b` 撞 `/a/bc`）；
 *   3) 命中后必须 `realpathSync` 再判一次——软链接可以把项目内的名字指到项目外；
 *   4) 递归按文件名兜底那次也要走同一套判定（0.5.x 这里是裸命中，直接 open）。
 * 返回 `{ok:true,path}` 或 `{ok:false,status,error,detail}`。
 */
function resolveArtifactTarget(projectPath, name) {
  const raw = typeof name === 'string' ? name : ''
  if (raw === '' || raw.trim() === '') return { ok: false, status: 404, error: 'name-missing', detail: '没有给文件名' }
  if (raw.includes('\u0000')) return { ok: false, status: 400, error: 'name-invalid', detail: '文件名里不能有空字节' }
  if (typeof projectPath !== 'string' || projectPath === '') return { ok: false, status: 404, error: 'project-missing', detail: '项目没有目录' }
  const root = realpathOr(projectPath, projectPath)
  const insideRoot = (candidate) => {
    const real = realpathOr(candidate, null)
    if (real === null) return null
    if (real === root) return real
    return real.startsWith(`${root}/`) ? real : null
  }
  const attempts = []
  if (raw.startsWith('/')) attempts.push(raw)
  else attempts.push(join(projectPath, raw))
  for (const candidate of attempts) {
    const real = insideRoot(candidate)
    if (real !== null) return { ok: true, path: real }
  }
  // 只有裸文件名才递归找；带目录的名字必须能按上面那几条直接解析出来。
  if (!raw.includes('/')) {
    const [hit] = findFileByName(root, raw, 1)
    if (hit !== undefined) {
      const real = insideRoot(hit)
      if (real !== null) return { ok: true, path: real }
    }
  }
  // 路径存在但在项目外：这是越界，和「没找到」分开报，方便排查。
  for (const candidate of attempts) {
    if (existsSync(candidate)) return { ok: false, status: 403, error: 'outside-project', detail: '这个路径不在当前项目目录里' }
  }
  return { ok: false, status: 404, error: 'not-found', detail: `项目目录里没有找到「${raw}」` }
}

/**
 * 0.6.0 第三轮返工 R-15：`open` 会把文件交给系统默认程序，`.app` 是启动应用、
 * `.command`/`.sh` 是执行脚本、`.dmg`/`.pkg` 是安装包——这些都不该由一个「查看产物」的按钮代劳。
 * 命中就拒绝，不是静默忽略：用户需要知道为什么打不开。
 */
const BLOCKED_OPEN_EXT = new Set(['.sh', '.command', '.app', '.pkg', '.mpkg', '.dmg', '.exe', '.bat', '.cmd', '.ps1', '.scr', '.jar', '.workflow', '.action', '.terminal', '.tool'])

function blockedOpenType(path) {
  const name = String(path ?? '').toLowerCase()
  const dot = name.lastIndexOf('.')
  if (dot < 0) return null
  const ext = name.slice(dot)
  // `.app` 可能是目录（macOS 应用包），`/x.app/Contents/...` 这种内部文件不拦——
  // 只拦「打开的就是这个包/脚本本身」。
  return BLOCKED_OPEN_EXT.has(ext) ? ext : null
}

function realpathOr(path, fallback) {
  try {
    return realpathSync(path)
  } catch {
    return fallback
  }
}

function scanArtifacts(root, sinceMs, limit = 24) {
  const found = []
  const walk = (dir, depth) => {
    if (depth > 3 || found.length >= limit) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= limit) return
      if (entry.name.startsWith('.')) continue
      const full = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (ARTIFACT_SKIP.has(entry.name)) continue
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || entry.name.startsWith('~$')) continue
      const dot = entry.name.lastIndexOf('.')
      if (dot < 0) continue
      const ext = entry.name.slice(dot).toLowerCase()
      if (!ARTIFACT_EXT.has(ext)) continue
      try {
        const info = statSync(full)
        if (info.mtimeMs < sinceMs) continue
        found.push({ name: entry.name, path: full, at: Math.round(info.mtimeMs), kind: ext })
      } catch {}
    }
  }
  walk(root, 0)
  return found
}

const MAX_ATTEMPTS = 3

// 数值配置的合法区间：越界或非数字一律忽略（保留旧值），绝不把 NaN 写进 journal。
const NUMERIC_BOUNDS = {
  idleDelayMs: [1000, 600000],
  minNewEvents: [1, 100],
  maxInputChars: [1000, 400000],
  maxPhaseContext: [1, 50],
  throttleMs: [0, 60000],
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function json(value, status = 200, extra = null) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(extra ?? {}) },
  })
}

/**
 * /api/state 的弱内容指纹（v0.4.0）：把每次都会变的 generatedAt / beacons 剔掉再算，
 * 这样「内容没变」时能回 304，客户端不用重拉 390 KiB。（设计 §6.2）
 */
function stateEtag(value) {
  // 不 structuredClone：400 KiB 的对象图深拷贝本身就要 2 ms 上下，而指纹只需要
  // 「按顶层 key 顺序增量喂字节」。同一个 key 序列 + 同一份内容 ⇒ 同一个 ETag。
  const hash = createHash('sha1')
  if (value !== null && typeof value === 'object' && Array.isArray(value) === false) {
    for (const key of Object.keys(value)) {
      if (key === 'generatedAt' || key === 'beacons') continue
      hash.update(key)
      hash.update('\u0000')
      hash.update(JSON.stringify(value[key]) ?? 'null')
    }
  } else {
    hash.update(JSON.stringify(value) ?? 'null')
  }
  return `"${uslice(hash.digest('base64url'), 27)}"`
}

// 导出与面板同一口径的作者行（t6 F8：Markdown 导出也要能看出「这段是谁写的」）。
// 时间用 ISO，方便在导出文件里直接 grep；面板用本地化时间，两者语义一致。
const SUMMARY_AUTHOR_TEXT = { model: '模型', user: '你', restore: '回退', unknown: '未知' }
function summaryMetaLine(phase) {
  const meta = phaseSummaryMeta(phase)
  const who = SUMMARY_AUTHOR_TEXT[meta.by] ?? '未知'
  const model = meta.by === 'model' && typeof meta.model === 'string' && meta.model !== '' ? `（${meta.model}）` : ''
  // 0.6.0 R17：时间缺失时写明「时间未知」，不再留空；number 型历史时间也照样显示。
  const when = typeof meta.at === 'string' && meta.at !== '' ? ` · ${meta.at}` : ' · 时间未知'
  const restored = typeof meta.restoredFrom === 'string' && meta.restoredFrom !== '' ? ` · 回到 ${meta.restoredFrom} 那一版` : ''
  const inferred = meta.inferred === true ? ' · 旧数据推断' : ''
  return `作者：${who}${model}${when}${restored}${inferred}`
}

const TIME_SOURCE_TEXT = { event: '会话事件', stored: '已存', inferred: '推断', missing: '缺失', 'session-lastSummarized': '末次归纳' }
function timeSourceText(source) {
  return TIME_SOURCE_TEXT[source] ?? '缺失'
}

// 导出用的时间行（0.6.0 R17）：开始/结束都要有结论，缺了就说缺什么。
function phaseTimeLine(phase) {
  const meta = phaseTimeMeta(phase)
  const started = typeof meta.startedAt === 'number' ? `${new Date(meta.startedAt).toISOString()}（${timeSourceText(meta.startedSource)}）` : '时间未知'
  const ended = typeof phase.endedAt !== 'undefined' && phase.endedAt !== null && phase.endedAt !== ''
    ? `${new Date(meta.endedAt).toISOString()}（${timeSourceText(meta.endedSource)}）`
    : '未结束'
  return `时间：开始 ${started} · 结束 ${ended}`
}

function etagMatches(header, etag) {
  const raw = String(header ?? '').trim()
  if (raw === '') return false
  return raw.split(',').map((item) => item.trim().replace(/^W\//, '')).includes(etag)
}

export function parseModelJson(text) {
  let value = String(text ?? '').trim()
  const fence = value.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence !== null) value = fence[1].trim()
  const start = value.indexOf('{')
  const end = value.lastIndexOf('}')
  if (start === -1) return null
  if (end > start) {
    try {
      const parsed = JSON.parse(value.slice(start, end + 1))
      if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.phases)) return parsed
    } catch {
      // 落到下面的抢救逻辑：截断的 JSON 里通常还有完整的阶段对象。
    }
  }
  // 2026-12-02：两条长会话的首轮输出是完整句子却「不是合法 JSON」，实测是输出到
  // 2400 token 上限被硬截断（结尾停在一个字符串或半个对象上）。这种残片里前面的
  // 阶段对象是完整的，直接判失败等于把已经算出来的结果扔掉、再花一次钱重来。
  const salvaged = salvageJsonObject(value.slice(start))
  if (salvaged !== null) return salvaged
  return null
}

/**
 * 输出是合法 JSON 对象，但顶层没有 phases —— 说明模型理解对了「输出 JSON」，
 * 却用错了键名（线上见过 topic/correction/analysis 这几种）。这种情况值得点名重试，
 * 而不是笼统地说「不是合法 JSON」。
 */
export function hasJsonObjectWithoutPhases(text) {
  const raw = String(text ?? '').trim()
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const value = fence !== null ? fence[1].trim() : raw
  const start = value.indexOf('{')
  const end = value.lastIndexOf('}')
  if (start === -1 || end <= start) return false
  try {
    const parsed = JSON.parse(value.slice(start, end + 1))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && !Array.isArray(parsed.phases)
  } catch {
    return false
  }
}

/**
 * 把被截断的 JSON 补成可解析的形状：按扫描到的括号栈收尾，末尾的半个键值对丢掉。
 * 只在 parseModelJson 常规解析失败后调用，宁可少一个阶段，也不要整次总结作废。
 */
export function salvageJsonObject(raw) {
  const text = String(raw ?? '')
  let inString = false
  let escaped = false
  let lastSafe = -1 // 最后一个「可以安全截断」的位置（对象/数组闭合之后）
  const stack = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') stack.push(ch)
    else if (ch === '}' || ch === ']') {
      stack.pop()
      if (stack.length >= 1) lastSafe = i
    }
  }
  if (stack.length === 0 && inString === false) return null // 没被截断，是被别的原因判废的
  // 优先退到最后一个完整的子结构，再从那里补齐容器；退不到就从头补齐。
  const candidates = []
  if (lastSafe > 0) candidates.push({ body: text.slice(0, lastSafe + 1), tail: closeWith(text.slice(0, lastSafe + 1)) })
  candidates.push({ body: text, tail: dropTrailingFragment(text) })
  for (const { body, tail } of candidates) {
    const attempt = body + tail
    try {
      const parsed = JSON.parse(attempt)
      if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.phases) && parsed.phases.length > 0) {
        parsed.salvaged = true
        return parsed
      }
    } catch {
      // 试下一种收尾方式
    }
  }
  return null
}

/** 按 text 自己未闭合的括号栈补尾巴（不动内容）。 */
function closeWith(text) {
  let inString = false
  let escaped = false
  const stack = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') stack.push(ch)
    else if (ch === '}' || ch === ']') stack.pop()
  }
  let out = ''
  if (inString) out += '"'
  for (let i = stack.length - 1; i >= 0; i -= 1) out += stack[i] === '{' ? '}' : ']'
  return out
}

/** 丢掉末尾那个写了一半的键值对，再补括号。 */
function dropTrailingFragment(text) {
  let body = text
  // 末尾是 `,` / `"key":` / `"半个字符串` 都属于写了一半，砍掉重来。
  const trimmed = body.replace(/[,\s]+$/, '')
  const colonTail = trimmed.match(/[,{]\s*"[^"]*"\s*:\s*$/)
  if (colonTail !== null) body = trimmed.slice(0, colonTail.index) + (colonTail[0].startsWith('{') ? '{' : '')
  else if (/[,{]\s*"[^"]*$/.test(trimmed)) {
    const cut = trimmed.search(/[,{]\s*"[^"]*$/)
    if (cut >= 0) body = trimmed.slice(0, cut) + (trimmed[cut] === '{' ? '{' : '')
  } else body = trimmed
  return closeWith(body)
}

export function apply(ctx) {
  const state = loadJournal()
  // Session-scoped acknowledgement for the corrupt-journal banner: the panel can
  // hide it without touching disk, while the .corrupt-* file and log stay put.
  // The flag stores WHICH error was acknowledged, so a fresh loadJournal()
  // failure (new .at) re-arms the warning instead of being silently hidden.
  let loadErrorDismissedAt = null
  const beacons = []
  const queue = []
  const queued = new Set()
  const timers = new Map()
  let workerRunning = false
  let stopping = false
  let routePath = null
  let modelCache = null
  let modelError = null

  function note(message, detail) {
    const entry = { at: new Date().toISOString(), message, detail: detail ?? null }
    beacons.push(entry)
    if (beacons.length > 40) beacons.shift()
    console.log('[project-journal]', message, detail === undefined ? '' : JSON.stringify(detail))
  }

  // 会话「现在还能不能打开」：listSessions 是唯一权威来源（归档/删除的会话不在里面）。
  // 30s 缓存，避免每次点「打开会话」都拉一遍全量列表。
  let liveIds = null
  let liveAt = 0
  async function refreshLiveIds(force = false) {
    if (force !== true && liveIds !== null && Date.now() - liveAt < 30000) return liveIds
    try {
      const list = await ctx.sessionQuery.listSessions()
      const set = new Set()
      for (const item of Array.isArray(list) ? list : []) {
        const id = item?.header?.id
        if (typeof id === 'string') set.add(id)
      }
      liveIds = set
      liveAt = Date.now()
    } catch (error) {
      note('listSessions 失败', { reason: String(error) })
    }
    return liveIds
  }

  // ---------------------------------------------------------------- workspaces

  function workspaceRows() {
    const domain = ctx.get('storageDomain')?.get('workspace')
    const rows = []
    let ids = []
    if (domain !== undefined && domain !== null) {
      try {
        for (const [id, record] of domain.table('workspaces').entries()) {
          rows.push({ id, path: record.path, title: record.title, sessionIds: [...(record.sessionIds ?? [])] })
        }
        const global = domain.global.get()
        ids = Array.isArray(global?.workspaceIds) ? global.workspaceIds : []
        return { rows, ids, migration: true, source: 'live' }
      } catch (error) {
        note('读取 workspace 域失败', { reason: String(error) })
      }
    }
    try {
      const raw = JSON.parse(readFileSync(WORKSPACE_FILE, 'utf8'))
      const table = raw?.tables?.workspaces ?? {}
      for (const [id, record] of Object.entries(table)) {
        rows.push({ id, path: record.path, title: record.title, sessionIds: [...(record.sessionIds ?? [])] })
      }
      return { rows, ids: raw?.global?.workspaceIds ?? [], migration: false, source: 'file' }
    } catch {
      return { rows, ids, migration: false, source: 'none' }
    }
  }

  function archivedSessions() {
    // 归档 ≠ 删除：会话仍能出现在 listSessions 里，但它已经不属于任何项目的可见列表，
    // 不该再被同步回「未归属」或项目里，否则删掉/归档的会话会反复复活。
    try {
      const domain = ctx.get('storageDomain')?.get('workspace')
      if (domain !== undefined && domain !== null) {
        const global = domain.global.get()
        return new Set(Array.isArray(global?.archivedSessionIds) ? global.archivedSessionIds : [])
      }
    } catch {}
    try {
      const raw = JSON.parse(readFileSync(WORKSPACE_FILE, 'utf8'))
      return new Set(Array.isArray(raw?.global?.archivedSessionIds) ? raw.global.archivedSessionIds : [])
    } catch {
      return new Set()
    }
  }

  function orderedRows() {
    const snap = workspaceRows()
    const rank = new Map(snap.ids.map((id, index) => [id, index]))
    snap.rows.sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999) || String(a.path).localeCompare(String(b.path)))
    return snap
  }

  function projectTitle(row) {
    const title = typeof row.title === 'string' && row.title.trim() !== '' ? row.title.trim() : basename(String(row.path ?? ''))
    return title === '' ? '未命名项目' : title
  }

  function reconcile() {
    const snap = orderedRows()
    snap.rows.forEach((row, index) => {
      ensureProject(state, { id: row.id, title: projectTitle(row), path: row.path }, index)
    })
    const unassigned = ensureProject(state, { id: UNASSIGNED, title: '未归属会话', path: '' }, 999)
    unassigned.locked = true
    return snap
  }

  function visibleProjects() {
    const snap = reconcile()
    const list = snap.rows.map((row) => state.projects[row.id])
    const unassigned = state.projects[UNASSIGNED]
    const hasUnassignedSessions = Object.values(state.sessions).some((record) => record.projectId === UNASSIGNED)
    if (hasUnassignedSessions) list.push(unassigned)
    return { list, snap }
  }

  async function syncSessions() {
    let named = 0
    const snap = orderedRows()
    const owner = new Map()
    for (const row of snap.rows) for (const id of row.sessionIds) owner.set(id, row.id)
    let list = []
    try {
      const result = await ctx.sessionQuery.listSessions()
      list = Array.isArray(result) ? result : []
    } catch (error) {
      note('listSessions 失败', { reason: String(error) })
    }
    if (list.length > 0) {
      liveIds = new Set(list.map((item) => item?.header?.id).filter((id) => typeof id === 'string'))
      liveAt = Date.now()
    }
    const archived = archivedSessions()
    let changed = false
    for (const item of list) {
      const header = item?.header
      if (header === undefined || header === null || typeof header.id !== 'string') continue
      const origin = String(header.origin ?? '')
      if (origin.includes('subagent')) continue
      const id = header.id
      if (archived.has(id)) continue
      const projectId = owner.get(id) ?? UNASSIGNED
      const existing = state.sessions[id]
      if (existing === undefined) {
        state.sessions[id] = {
          sessionId: id,
          projectId,
          branchId: MAIN_BRANCH,
          title: '',
          cwd: header.cwd ?? '',
          createdAt: header.createdAt ?? new Date().toISOString(),
          updatedAt: null,
          cursorSeq: -1,
          lastSummarizedAt: null,
          state: 'new',
          attempts: 0,
          lastError: null,
          phaseIds: [],
        }
        changed = true
      } else {
        if (existing.projectId !== projectId) {
          existing.projectId = projectId
          changed = true
        }
        const cwd = typeof header.cwd === 'string' ? header.cwd : ''
        if (cwd !== '' && existing.cwd !== cwd) {
          existing.cwd = cwd
          changed = true
        }
      }
    }
    for (const record of Object.values(state.sessions)) {
      if (record.title !== '' && record.title !== undefined) continue
      if (named++ >= 4) break
      try {
        const title = await ctx.sessionQuery.readTitle(record.sessionId)
        if (typeof title === 'string' && title.trim() !== '') {
          record.title = uslice(title.trim(), 60)
          changed = true
          continue
        }
        const snapshot = await ctx.sessionQuery.readSession(record.sessionId)
        for (const event of snapshot.events) {
          if (event.type !== 'user/message') continue
          const text = contentText(event.data?.content).replace(/\s+/g, ' ').trim()
          if (text !== '') {
            record.title = uslice(text, 42)
            changed = true
            break
          }
        }
      } catch {}
    }
    // 清理已不存在（被删除/归档）的会话记录：避免项目会话数虚高。
    // 仅当本轮确实拿到非空列表、且该记录没有被任何阶段引用时才删，防止误删。
    if (list.length > 0) {
      const present = new Set()
      for (const item of list) {
        const id = item?.header?.id
        if (typeof id === 'string') present.add(id)
      }
      if (present.size > 0) {
        const referenced = new Set()
        for (const project of Object.values(state.projects ?? {})) {
          for (const phase of project.phases ?? []) for (const id of phase.sessions ?? []) referenced.add(id)
        }
        for (const record of Object.values(state.sessions)) {
          if (present.has(record.sessionId) && !archived.has(record.sessionId)) continue
          if (referenced.has(record.sessionId)) continue
          delete state.sessions[record.sessionId]
          changed = true
        }
      }
    }
    // 自愈：旧版本永久删除阶段时只清了 phaseIds，没清 hidden/hiddenBy，导致会话永久隐藏。
    // 只要 hiddenBy 指向的阶段已经不存在，就把会话放回可见列表。
    const livePhaseIds = new Set()
    for (const project of Object.values(state.projects ?? {})) {
      for (const phase of project.phases ?? []) livePhaseIds.add(phase.id)
    }
    for (const record of Object.values(state.sessions)) {
      if (record.hidden === true && typeof record.hiddenBy === 'string' && !livePhaseIds.has(record.hiddenBy)) {
        delete record.hidden
        delete record.hiddenBy
        changed = true
      }
    }
    return changed
  }

  // --------------------------------------------------------------- summarizer

  async function resolveModel() {
    if (modelCache !== null) return modelCache
    modelError = null
    try {
      const providers = await Promise.resolve(ctx.llm.listProviders())
      if (!Array.isArray(providers) || providers.length === 0) {
        modelError = '没有可用的模型 provider'
        return null
      }
      const wanted = state.config.provider
      const provider = providers.find((item) => item.id === wanted) ?? providers.find((item) => item.id === 'deepseek') ?? providers[0]
      const models = await Promise.resolve(ctx.llm.listModels(provider.id))
      if (!Array.isArray(models) || models.length === 0) {
        modelError = `provider ${provider.id} 没有可用模型`
        return null
      }
      const wantedModel = state.config.model
      const model = models.find((item) => item.id === wantedModel) ?? models.find((item) => /chat/i.test(item.id)) ?? models[0]
      modelCache = { provider: provider.id, model: model.id, label: model.name ?? model.id }
      return modelCache
    } catch (error) {
      modelError = String(error?.message ?? error)
      return null
    }
  }

  // --------------------------------------------------------------- model probe
  // t26 ④：modelCache 只说明「解析到了候选模型」，不代表 provider 真的可达。
  // 这里做一次 ≤16 token 的轻量探活，60s 内复用结果，超时/报错降级为 unreachable。
  const PROBE_TTL_MS = 60_000
  const PROBE_TIMEOUT_MS = 8_000
  let modelProbe = null
  let modelProbeRunning = null

  async function probeModel({ force = false } = {}) {
    if (!force && modelProbe !== null && Date.now() - modelProbe.at < PROBE_TTL_MS) return modelProbe
    if (modelProbeRunning !== null) return modelProbeRunning
    modelProbeRunning = (async () => {
      const started = Date.now()
      const resolved = await resolveModel()
      if (resolved === null) {
        modelProbe = {
          at: Date.now(),
          ok: false,
          kind: 'degraded',
          providerState: 'unreachable',
          provider: state.config.provider ?? null,
          model: state.config.model ?? null,
          latencyMs: 0,
          error: modelError ?? '模型不可用',
        }
        return modelProbe
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
      try {
        let text = ''
        const stream = ctx.llm.stream({
          provider: resolved.provider,
          model: resolved.model,
          reasoningEffort: 'off',
          temperature: 0,
          maxTokens: 8,
          system: '只回复 ok，不要别的字。',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
          signal: controller.signal,
          purpose: 'project-journal-probe',
        })
        for await (const chunk of stream) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
          else if (chunk?.type === 'finish') break
          if (text.length > 64) break
        }
        modelProbe = {
          at: Date.now(),
          ok: true,
          kind: 'live',
          providerState: 'ok',
          provider: resolved.provider,
          model: resolved.model,
          latencyMs: Date.now() - started,
          reply: uslice(text.trim(), 24),
          error: null,
        }
      } catch (error) {
        const aborted = controller.signal.aborted === true
        modelProbe = {
          at: Date.now(),
          ok: false,
          kind: aborted ? 'timeout' : 'error',
          providerState: 'unreachable',
          provider: resolved.provider,
          model: resolved.model,
          latencyMs: Date.now() - started,
          error: aborted ? `探活超时（${PROBE_TIMEOUT_MS}ms）` : String(error?.message ?? error),
        }
      } finally {
        clearTimeout(timer)
      }
      return modelProbe
    })().finally(() => {
      modelProbeRunning = null
    })
    return modelProbeRunning
  }

  // ------------------------------------------------------------------- ask
  // 0.6.0 R22：面板内 AI 问答。只读当前分支的上下文，回答不写 journal、不建会话、
  // 不向主会话发消息（每次都是一次性问答，关掉面板就没了）。
  // 0.6.0 返工 R-9：**不能**说「不进账本」——调用走 ctx.llm.stream，而 dsh-cost-meter
  // 在 llm/stream 上全局挂账（不读 purpose），插件绕不过去，只能如实告知会计入用量总计。
  const ASK_MAX_CHARS = 4000
  // 0.6.0 返工 R-8b：这两个闸门现在同时约束「非流式」和「流式」两条路径。
  // 允许环境变量缩短，仅为测试能在毫秒级注入「慢 provider」而不用真的等 3 秒。
  const ASK_FIRST_BYTE_MS = Number(process.env.DSH_PROJECT_JOURNAL_ASK_FIRST_BYTE_MS) > 0 ? Number(process.env.DSH_PROJECT_JOURNAL_ASK_FIRST_BYTE_MS) : 3000
  const ASK_TOTAL_MS = Number(process.env.DSH_PROJECT_JOURNAL_ASK_TOTAL_MS) > 0 ? Number(process.env.DSH_PROJECT_JOURNAL_ASK_TOTAL_MS) : 30000
  // 文案里的秒数跟着常量走：闸门被缩短时不能还写「3 秒」。
  const ASK_FIRST_BYTE_TEXT = `${Math.round(ASK_FIRST_BYTE_MS / 100) / 10} 秒`
  const ASK_TOTAL_TEXT = `${Math.round(ASK_TOTAL_MS / 100) / 10} 秒`

  function buildAskPrompt(project, branchId, question) {
    const context = branchContext(project, branchId, state.config.maxPhaseContext)
    const system = [
      '你是这个项目进展面板里的问答助手，只根据给出的阶段上下文回答。',
      '规则：',
      '1. 只回答问题本身，不要编造上下文里没有的事实；不确定就说不确定。',
      '2. 回答用中文，简短（不超过 200 字），不要 Markdown 标题、不要代码块。',
      '3. 不主动提出修改仓库、不承诺「我已经写入/我已经发送」之类的动作。',
      '4. 与项目无关的问题，直接说这个问题和当前项目无关。',
    ].join('\n')
    const user = [`项目：${project.title}`, '', '当前分支的阶段上下文：', context, '', `问题：${question}`, '', '请直接回答。'].join('\n')
    return { system, user }
  }

  /**
   * 0.6.0 返工 R-8b：流式路径也要有首字节闸门。
   *
   * 在返回 Response 之前先把「第一个文本块」拉出来：超过 ASK_FIRST_BYTE_MS 还没拿到，
   * 就中止并以和非流式完全相同的 504 ask-timeout 返回——这样「挂 5 秒才吐字」
   * 不会再被当成成功（旧实现里首字节只对非流式生效，流式是裸直通）。
   *
   * @returns {Promise<{ok: true, iterator: AsyncIterator, first: string} | {ok: false, error: string, detail: string}>}
   */
  async function pullFirstAskText(stream, controller) {
    const startedAt = Date.now()
    const iterator = stream[Symbol.asyncIterator]()
    for (;;) {
      const elapsed = Date.now() - startedAt
      if (elapsed >= ASK_TOTAL_MS) {
        controller.abort()
        return { ok: false, error: 'ask-timeout', detail: `本次问答超过 ${ASK_TOTAL_TEXT}，未完成，未记录` }
      }
      if (elapsed >= ASK_FIRST_BYTE_MS) {
        controller.abort()
        return { ok: false, error: 'ask-timeout', detail: `首字节超过 ${ASK_FIRST_BYTE_TEXT}，本次问答未完成，未记录` }
      }
      const budget = Math.min(ASK_FIRST_BYTE_MS, ASK_TOTAL_MS) - elapsed
      let timer = null
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), Math.max(1, budget))
      })
      let step = null
      try {
        step = await Promise.race([iterator.next(), timeout])
      } catch (error) {
        controller.abort()
        return { ok: false, error: 'ask-failed', detail: String(error?.message ?? error) }
      } finally {
        clearTimeout(timer)
      }
      if (step.timedOut === true) {
        controller.abort()
        return { ok: false, error: 'ask-timeout', detail: `首字节超过 ${ASK_FIRST_BYTE_TEXT}，本次问答未完成，未记录` }
      }
      if (step.done === true) return { ok: false, error: 'ask-empty', detail: '模型没有返回内容，本次问答未完成，未记录' }
      const chunk = step.value
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
        return { ok: true, iterator, first: chunk.text }
      }
      if (chunk?.type === 'finish') return { ok: false, error: 'ask-empty', detail: '模型没有返回内容，本次问答未完成，未记录' }
      // 其它块（例如 step/start）不算首字节，继续等到超时为止。
    }
  }

  function askChunkStream(iterator, firstText, controller, timer) {
    const encoder = new TextEncoder()
    const startedAt = Date.now()
    return new Response(
      new ReadableStream({
        async start(sink) {
          const send = (text) => {
            try {
              sink.enqueue(encoder.encode(text))
            } catch {}
          }
          send(firstText)
          try {
            for (;;) {
              if (Date.now() - startedAt > ASK_TOTAL_MS) {
                controller.abort()
                send(`\n\n[已停止：本次问答超过 ${ASK_TOTAL_TEXT}，未完成，未写入项目进展]`)
                break
              }
              const step = await iterator.next()
              if (step.done === true) break
              const chunk = step.value
              if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') send(chunk.text)
              else if (chunk?.type === 'finish') break
            }
            clearTimeout(timer)
            sink.close()
          } catch (error) {
            clearTimeout(timer)
            const aborted = controller.signal.aborted === true
            try {
              sink.enqueue(encoder.encode(`\n\n[未完成，未写入项目进展：${aborted ? '超时或已取消' : String(error?.message ?? error)}]`))
            } catch {}
            try {
              sink.close()
            } catch {}
          }
        },
        cancel() {
          controller.abort()
        },
      }),
      // 0.6.0 第三轮返工 R-8c：必须带 `no-transform`。
      // 宿主的 gzip 中间件是 compression({threshold:1024, level:1})，它唯一认的豁免就是
      // Cache-Control 里的 no-transform；只写 `no-store` 时小于 1024B 的流式回答会被压到
      // 「流结束」才一次性 flush，前端看到的就是「假装流式、其实 3 秒后整段蹦出来」。
      // 队长用宿主同款 compression 实测：`no-store` → gzip + 1 块；`no-store, no-transform` → 不压缩 + 3 块。
      { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-pj-ask': 'stream' } },
    )
  }

  async function answerAsk({ project, branchId, question, streamed }) {
    const model = await resolveModel()
    if (model === null) {
      return { ok: false, status: 503, error: 'model-unavailable', detail: modelError ?? '模型不可用' }
    }
    const { system, user } = buildAskPrompt(project, branchId, question)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ASK_TOTAL_MS)
    let stream = null
    try {
      stream = ctx.llm.stream({
        provider: model.provider,
        model: model.model,
        reasoningEffort: 'off',
        temperature: 0.2,
        maxTokens: 600,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        signal: controller.signal,
        purpose: 'project-journal-ask',
      })
    } catch (error) {
      clearTimeout(timer)
      return { ok: false, status: 503, error: 'model-unavailable', detail: String(error?.message ?? error) }
    }
    if (streamed) {
      // R-8b：流式也要过首字节闸门；过不了就以和非流式相同的 504 返回，
      // 不再「先回 200 再慢慢吐字」。
      const pull = await pullFirstAskText(stream, controller)
      if (pull.ok !== true) {
        clearTimeout(timer)
        return { ok: false, status: 504, error: pull.error, detail: pull.detail }
      }
      return { ok: true, response: askChunkStream(pull.iterator, pull.first, controller, timer) }
    }
    const startedAt = Date.now()
    let text = ''
    let firstAt = null
    try {
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
          if (firstAt === null) firstAt = Date.now()
          text += chunk.text
        } else if (chunk?.type === 'finish') break
        // 首字节 3 秒、总时长 30 秒（验收 G22-1/G22-2）；超了就停在这儿，不重试、不落盘。
        if (firstAt === null && Date.now() - startedAt > ASK_FIRST_BYTE_MS) {
          controller.abort()
          return { ok: false, status: 504, error: 'ask-timeout', detail: `首字节超过 ${ASK_FIRST_BYTE_TEXT}，本次问答未完成，未记录` }
        }
        if (Date.now() - startedAt > ASK_TOTAL_MS) {
          controller.abort()
          return { ok: false, status: 504, error: 'ask-timeout', detail: `本次问答超过 ${ASK_TOTAL_TEXT}，未完成，未写入项目进展（但这次调用会计入 DSH 用量总计）` }
        }
      }
    } catch (error) {
      const aborted = controller.signal.aborted === true
      return { ok: false, status: 504, error: aborted ? 'ask-timeout' : 'ask-failed', detail: aborted ? '本次问答超时，未完成，未写入项目进展（但这次调用会计入 DSH 用量总计）' : String(error?.message ?? error) }
    } finally {
      clearTimeout(timer)
    }
    if (firstAt === null) {
      return { ok: false, status: 504, error: 'ask-empty', detail: '模型没有返回内容，本次问答未完成，未记录' }
    }
    return { ok: true, answer: text.trim(), model: model.label }
  }

  function buildPrompt(project, digest) {
    const system = [
      '你是项目日志整理器，把一段会话记录整理成项目阶段链。只输出 JSON，不要解释。',
      '阶段 = 项目目标、方案或交付物发生变化的节点，通常几轮会话才产生一个；不要按会话轮次切阶段，不要把单个任务当阶段。',
      '如果本次内容只是延续已有阶段，就复用该阶段 id 更新它；只有确实进入新阶段才新增（新阶段 id 留空）。',
      'summary 写“做了什么、为什么这样做”，让几个月后的人能读懂；problems 记录用户当时遇到的真实问题与处理方式。',
      'nextSteps 写“接下来还需要做什么”（用户视角、可执行的具体动作，最多 3 条，各≤40字）；status=active 的阶段至少给 1 条，status=done 可留空。',
      'quote 必须逐字复制下面 U: 行里的一段连续原文，找不到就留空字符串，绝不改写。不要编造任何事实。',
      'problems 的每一项都必须带 quote（用户原话片段）：没有原话就不要输出这一项——推测内容不允许写进 problems。',
      '输出格式：{"phases":[{"id":"已有阶段id或空","title":"阶段名≤20字","summary":"≤200字","status":"done|active","artifacts":["产物"],"nextSteps":["接下来做什么"],"possibilities":["可能漏记但也许有用的信息"],"problems":[{"statement":"问题","quote":"用户原话","resolution":"怎么处理","status":"solved|open"}]}]}',
      'possibilities（0.6.0 新增）只放「这轮里有、但没进阶段总结」的信息：用户提过的偏好/约束/备选方案/被放弃的思路/值得再看的结论，每条≤80字，最多 5 条。它不是问题，也不是下一步；只写你能在下面 U:/A: 行里找到依据的，不要编。',
      '没有阶段变化但可补充问题时，返回该阶段的 id 并只写 problems。',
      '上下文里标了「（用户意图，影响后续）」的阶段是用户手动记下的意图：把它当约束，不要改写它的标题/总结/状态；需要时可以在该阶段的输出里附 fusion（{"summary":"你理解的意图","scope":["影响范围"],"pending":["待确认"]}）。',
      '标了「只记录」的阶段不会出现在上下文里；即使出现也不要基于它归纳。',
      project.locked === true
        ? '这是「未归属会话」（不属于任何项目，可能是一次性咨询/试验/临时排障）：仍要按会话自身的目标归纳 1–3 个阶段，phases 不能为空；如果确实无法判断目标，就用会话主题命名一个阶段，summary 写清楚这次到底在做什么。'
        : '若本次只是零散问答、没有可归纳的阶段变化，phases 返回空数组。',
    ].join('\n')
    const user = [
      project.locked === true ? '会话归属：未归属（临时会话）、仍请归纳阶段' : `项目：${project.title}`,
      '',
      digest.text,
      '',
      '请输出 JSON。',
    ].join('\n')
    return { system, user }
  }

  async function summarizeSession(sessionId) {
    const record = state.sessions[sessionId]
    if (record === undefined) return
    // 阶段被删除后会话被标记 hidden：不再自动归纳，避免把已裁剪的内容又写回进展。
    if (record.hidden === true) return
    if (state.projects[record.projectId] === undefined) reconcile()
    const project = state.projects[record.projectId]
    if (project === undefined || (project.locked === true && record.projectId !== UNASSIGNED)) {
      record.state = 'skipped'
      record.lastError = '所属项目不存在'
      saveJournal(state)
      return
    }
    record.state = 'summarizing'
    saveJournal(state)
    try {
      if (record.title === '' || record.title === undefined) {
        try {
          const title = await ctx.sessionQuery.readTitle(sessionId)
          if (typeof title === 'string' && title.trim() !== '') record.title = title.trim()
        } catch {}
      }
      const snapshot = await ctx.sessionQuery.readSession(sessionId)
      if (record.title === '' || record.title === undefined) {
        for (const event of snapshot.events) {
          if (event.type !== 'user/message') continue
          const text = contentText(event.data?.content).replace(/\s+/g, ' ').trim()
          if (text !== '') {
            record.title = uslice(text, 42)
            break
          }
        }
      }
      const branchId = branchOf(project, record.branchId) === undefined ? MAIN_BRANCH : record.branchId
      record.branchId = branchId
      const digest = buildDigest(snapshot.events, record.cursorSeq, {
        maxChars: state.config.maxInputChars,
        session: { title: record.title },
        phaseContext: branchContext(project, branchId, state.config.maxPhaseContext),
      })
      if (digest.newCount === 0) {
        record.state = 'done'
        record.cursorSeq = Math.max(record.cursorSeq, digest.maxSeq)
        record.lastError = null
        record.dirtyAt = null
        saveJournal(state)
        return
      }
      if (digest.userEvents === 0) {
        record.state = 'done'
        record.cursorSeq = digest.maxSeq
        record.lastError = null
        record.dirtyAt = null
        saveJournal(state)
        return
      }
      const model = await resolveModel()
      if (model === null) {
        record.state = 'idle'
        record.lastError = modelError ?? '模型不可用'
        saveJournal(state)
        return
      }
      const { system, user } = buildPrompt(project, digest)
      // 三次上限：①正常 ②只输出 JSON ③「你给的是 JSON 但没有 phases」时点名纠正。
      // 第三种是线上实际出现的跑题（把阶段整理答成了「这段对话的主题」），
      // 笼统的「不是合法 JSON」改不动它——得告诉模型它少了哪个键。
      let parsed = null
      let firstText = ''
      let sawWrongShape = false
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt === 2 && sawWrongShape !== true) break
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 120000)
        let text = ''
        try {
          const stream = ctx.llm.stream({
            provider: model.provider,
            model: model.model,
            reasoningEffort: 'off',
            temperature: attempt === 0 ? 0.2 : 0,
            // 0.6.8：2400 对长会话不够——输出撞上限被硬截断，残片解析失败要整次重来。
            // 上限只是「允许生成多少」，不生成就不计费，所以给足比事后重试便宜得多。
            maxTokens: attempt === 0 ? 4096 : 6144,
            system: attempt === 0 ? system : `${system}\n\n只输出一个 JSON 对象，不要解释、不要代码块、不要前后缀；顶层必须且只有 phases 数组。`,
            messages: [{
              role: 'user',
              content: [{
                type: 'text',
                text: attempt === 0
                  ? user
                  : attempt === 1
                    ? `${user}\n\n上次输出不是合法 JSON。请重新输出且只输出 JSON。`
                    : `${user}\n\n上次输出是合法 JSON，但顶层没有 phases 数组（它用了别的键名）。请只输出 {"phases":[…] } 这个形状，不要输出主题、纠正说明或任何其他字段。`,
              }],
            }],
            signal: controller.signal,
            purpose: 'project-journal',
          })
          for await (const chunk of stream) {
            if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
            else if (chunk?.type === 'finish') break
          }
        } finally {
          clearTimeout(timer)
        }
        if (attempt === 0) firstText = text
        parsed = parseModelJson(text)
        if (parsed !== null) break
        sawWrongShape = hasJsonObjectWithoutPhases(text)
        if (attempt === 0) note('总结输出解析失败', { sessionId, chars: text.length, wrongShape: sawWrongShape })
      }
      if (parsed === null) {
        // 把首轮输出的开头留在信标里（只在内存环形缓冲，不落盘）：只报「不是合法 JSON」
        // 等于让人猜模型到底说了什么，排障时还得自己复现一遍。
        note('总结输出无法解析', { sessionId, chars: firstText.length, preview: firstText.slice(0, 240) })
        throw new Error(`模型输出不是合法 JSON（已重试一次，首轮 ${firstText.length} 字）`)
      }
      const result = applySummary(state, {
        project,
        sessionId,
        sessionStart: record.createdAt,
        parsed,
        userText: digest.userText,
        branchId,
        meta: { model: model.label, provider: model.provider },
        source: { sessionId, seq: digest.maxSeq },
      })
      record.cursorSeq = digest.maxSeq
      record.lastSummarizedAt = new Date().toISOString()
      record.state = 'done'
      record.attempts = 0
      record.dirtyAt = null
      // 抢救式解析（0.6.8）：输出被 token 上限截断时，残片里的阶段仍然落库，
      // 但绝不能当成功——这条会话结尾那段没被归纳，下次增量总结也拿不到了。
      // 所以留下可读的说明，界面上标着「部分归纳」，用户可以点重新归纳补全。
      if (parsed.salvaged === true) {
        record.truncated = true
        record.lastError = '模型输出被截断，只归纳了完整的那部分（可点「重新归纳本项目」补全）'
        note(record.lastError, { sessionId, phases: result.touched.length })
      } else {
        record.truncated = false
        record.lastError = null
      }
      if (project.locked !== true) {
        try {
          const since = Date.parse(record.createdAt ?? '') || Date.now() - 86400000
          const files = scanArtifacts(project.path, since - 60000)
          if (files.length > 0) {
            for (const phase of project.phases) {
              if (result.touched.includes(phase.id) !== true) continue
              const known = new Set((phase.artifacts ?? []).map((item) => String(item)))
              for (const file of files) {
                const label = file.name
                if (known.has(label)) continue
                known.add(label)
                phase.artifacts.push(label)
              }
              if (phase.artifacts.length > 8) phase.artifacts = phase.artifacts.slice(-8)
            }
            note('阶段产物已补', { sessionId, files: files.length })
          }
        } catch (error) {
          note('产物扫描失败', { sessionId, error: String(error?.message ?? error) })
        }
      }
      record.phaseIds = [...new Set([...(record.phaseIds ?? []), ...result.touched])]
      saveJournal(state)
      backupJournal('journal')
      note('会话已总结', { sessionId, phases: result.touched.length, created: result.created.length, model: model.label })
    } catch (error) {
      record.attempts = (record.attempts ?? 0) + 1
      record.state = record.attempts >= MAX_ATTEMPTS ? 'skipped' : 'error'
      record.lastError = String(error?.message ?? error)
      saveJournal(state)
      note('会话总结失败', { sessionId, attempts: record.attempts, reason: record.lastError })
    }
  }

  function nextCandidate() {
    while (queue.length > 0) {
      const id = queue.shift()
      queued.delete(id)
      if (state.sessions[id] !== undefined) return id
    }
    if (state.config.auto !== true) return null
    if (state.backfill.state !== 'running') return null
    const records = Object.values(state.sessions)
      .filter((record) => record.state !== 'done' && record.state !== 'skipped' && record.state !== 'summarizing')
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    return records[0]?.sessionId ?? null
  }

  async function worker() {
    if (workerRunning) return
    workerRunning = true
    try {
      while (stopping !== true) {
        const sessionId = nextCandidate()
        if (sessionId === null) break
        await summarizeSession(sessionId)
        if (state.backfill.state === 'running') {
          const records = Object.values(state.sessions)
          state.backfill.total = records.length
          state.backfill.processed = records.filter((record) => record.state === 'done').length
        }
        await sleep(state.config.throttleMs)
      }
    } finally {
      workerRunning = false
      if (state.backfill.state === 'running') {
        const remaining = Object.values(state.sessions).some(
          (record) => record.state !== 'done' && record.state !== 'skipped',
        )
        state.backfill.state = remaining ? 'running' : 'done'
        saveJournal(state)
      }
    }
  }

  function schedule(sessionId, delayMs) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (timers.has(sessionId)) clearTimeout(timers.get(sessionId))
    const wait = Math.max(1000, Number(delayMs ?? state.config.idleDelayMs))
    const timer = setTimeout(() => {
      timers.delete(sessionId)
      const record = state.sessions[sessionId]
      if (record === undefined) return
      if (record.state === 'summarizing') return
      record.state = 'queued'
      // 新活动进入队列：在汇总完成前，这条会话的已有摘要视为「过期」（t26 ①）。
      record.dirtyAt = new Date().toISOString()
      if (!queued.has(sessionId)) {
        queued.add(sessionId)
        queue.push(sessionId)
      }
      worker()
    }, wait)
    timers.set(sessionId, timer)
  }

  // ----------------------------------------------------------------- migration

  function copyWorkspaceFileBackup() {
    try {
      mkdirSync(BACKUP_DIR, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const target = join(BACKUP_DIR, `workspace-${stamp}.json`)
      writeFileSync(target, readFileSync(WORKSPACE_FILE))
      return target
    } catch {
      return null
    }
  }

  function planMigration(sessionId, targetProjectId) {
    const record = state.sessions[sessionId]
    if (record === undefined) return { error: 'session-missing' }
    if (state.projects[targetProjectId] === undefined) return { error: 'target-missing' }
    const snap = workspaceRows()
    if (!snap.migration) return { error: 'migration-unavailable', source: snap.source }
    const from = snap.rows.find((row) => row.sessionIds.includes(sessionId))?.id ?? null
    const target = snap.rows.find((row) => row.id === targetProjectId)
    return {
      ok: true,
      dryRun: true,
      sessionId,
      from,
      to: targetProjectId,
      sameProject: from === targetProjectId,
      targetExists: target !== undefined,
      journalFrom: record.projectId,
    }
  }

  function migrateSession(sessionId, targetProjectId) {
    const domain = ctx.get('storageDomain')?.get('workspace')
    if (domain === undefined || domain === null) return { error: 'migration-unavailable' }
    const table = domain.table('workspaces')
    const targetRecord = table.get(targetProjectId)
    if (targetRecord === undefined || targetRecord === null) return { error: 'target-missing' }
    const snap = workspaceRows()
    const sourceRow = snap.rows.find((row) => row.sessionIds.includes(sessionId))
    const sourceId = sourceRow?.id ?? null
    if (sourceId === targetProjectId) return { error: 'already-there' }
    const journalBackup = backupJournal('migrate')
    const workspaceBackup = copyWorkspaceFileBackup()
    const now = new Date().toISOString()
    try {
      table.update(targetProjectId, (record) => ({
        ...record,
        sessionIds: [...new Set([...(record.sessionIds ?? []), sessionId])],
        updatedAt: now,
      }))
      if (sourceId !== null) {
        table.update(sourceId, (record) => ({
          ...record,
          sessionIds: (record.sessionIds ?? []).filter((id) => id !== sessionId),
          updatedAt: now,
        }))
      }
      // The session's phases travel with it: the target chain shows the work
      // that session contributed, and the source chain stops claiming it.
      const record = state.sessions[sessionId]
      // 会话不在任何 workspace 行里（典型：未归属会话）时，sourceId 是 null，
      // 但它的阶段还记在「未归属」项目里。只改 record.projectId 会让阶段和会话分家
      // （会话指向本项目、阶段留在未归属），所以这里把未归属当成隐式来源一并搬走。
      const journalSourceId = sourceId === null && record !== undefined && record.projectId === UNASSIGNED ? UNASSIGNED : sourceId
      const sourceProject = journalSourceId === null ? undefined : state.projects[journalSourceId]
      const targetProject = state.projects[targetProjectId]
      const moved = new Set(record?.phaseIds ?? [])
      const carried = []
      if (sourceProject !== undefined) {
        const kept = []
        for (const phase of sourceProject.phases) {
          if (!moved.has(phase.id)) {
            kept.push(phase)
            continue
          }
          const others = (phase.sessions ?? []).filter((id) => id !== sessionId)
          if (others.length > 0) {
            phase.sessions = others
            kept.push(phase)
            carried.push({ ...phase, id: newId('ph'), sessions: [sessionId], problems: phase.problems.map((problem) => ({ ...problem, id: newId('pb') })) })
          } else {
            carried.push(phase)
          }
        }
        sourceProject.phases = kept
        resequence(sourceProject)
        sourceProject.updatedAt = now
        if (record !== undefined) record.phaseIds = (record.phaseIds ?? []).filter((id) => !moved.has(id) || carried.some((phase) => phase.id === id))
      }
      if (targetProject !== undefined && carried.length > 0) {
        const present = new Set(targetProject.phases.map((phase) => phase.id))
        const targetBranches = targetProject.branches ?? (targetProject.branches = [])
        if (targetBranches.length === 0) targetBranches.push({ id: MAIN_BRANCH, title: '主线', fromPhaseId: null, fromSeq: null, status: 'active', createdAt: now, note: '', seedSessionId: null })
        let landedBranchId = null
        for (const phase of carried) {
          if (present.has(phase.id)) continue
          const wantBranch = phase.branchId ?? MAIN_BRANCH
          if (wantBranch !== MAIN_BRANCH) {
            let cloned = targetBranches.find((item) => item.id === wantBranch)
            if (cloned === undefined) {
              const sourceBranch = sourceProject === undefined ? undefined : branchOf(sourceProject, wantBranch)
              const title = sourceBranch?.title ?? '迁入分支'
              cloned = targetBranches.find((item) => item.title === title && item.status !== 'abandoned')
              if (cloned === undefined) {
                cloned = {
                  ...(sourceBranch ?? {}),
                  id: newId('br'),
                  title: uslice(title, 60),
                  status: 'active',
                  createdAt: now,
                  note: '随会话迁入',
                  seedSessionId: null,
                }
                targetBranches.push(cloned)
              }
            }
            phase.branchId = cloned.id
            landedBranchId = cloned.id
          }
          phase.seq = targetProject.phases.length + 1
          targetProject.phases.push(phase)
          if (record !== undefined && !record.phaseIds.includes(phase.id)) record.phaseIds.push(phase.id)
        }
        if (record !== undefined && landedBranchId !== null) record.branchId = landedBranchId
        resequence(targetProject)
        targetProject.updatedAt = now
      }
      if (record !== undefined) {
        record.projectId = targetProjectId
        record.state = record.state === 'skipped' ? 'new' : record.state
      }
      saveJournal(state)
      note('会话已迁移', { sessionId, from: sourceId, to: targetProjectId, phases: carried.length })
      return { ok: true, from: sourceId, to: targetProjectId, phases: carried.length, journalBackup, workspaceBackup }
    } catch (error) {
      note('迁移失败', { sessionId, reason: String(error?.message ?? error) })
      return { error: 'write-failed', detail: String(error?.message ?? error) }
    }
  }

  // ------------------------------------------------------------------ branches

  /**
   * 找到某个阶段“结束那一刻”的会话与事件序号：分支会话要 fork 到这里，才能承接当时的上下文。
   * 优先级：阶段自身记录的 sourceSessionId/sourceSeq → 阶段贡献会话 → 分支种子会话 → 分支来源阶段的会话。
   * 没有 sourceSeq 的老阶段，用「下一个阶段的开始时间」作为切点，回退到整个会话结尾。
   */
  async function snapToTurnEnd(sessionId, seq) {
  try {
    const snap = await ctx.get('sessionQuery').readSession(sessionId)
    const events = snap?.events ?? []
    let best = null
    for (const event of events) {
      const at = Number(event?.seq)
      if (!Number.isFinite(at) || at > seq) continue
      if (event.type === 'turn/end') best = at
    }
    return best
  } catch {
    return null
  }
}

async function resolvePhaseSource(project, phase) {
    const seen = new Set()
    const candidates = []
    const push = (id) => {
      if (typeof id !== 'string' || id === '' || seen.has(id)) return
      seen.add(id)
      candidates.push(id)
    }
    push(phase.sourceSessionId)
    for (const id of phase.sessions ?? []) push(id)
    const branch = branchOf(project, phase.branchId)
    push(branch?.seedSessionId)
    const parent = branch?.fromPhaseId === undefined ? undefined : project.phases.find((item) => item.id === branch.fromPhaseId)
    for (const id of parent?.sessions ?? []) push(id)
    push(project.branches?.find((item) => item.seedSessionId !== null && item.seedSessionId !== undefined)?.seedSessionId)
    const sessionId = candidates[0]
    if (sessionId === undefined) return null
    let events = []
    try {
      const snapshot = await ctx.sessionQuery.readSession(sessionId)
      events = Array.isArray(snapshot?.events) ? snapshot.events : []
    } catch (error) {
      note('读取阶段来源会话失败', { sessionId, reason: String(error?.message ?? error) })
      return null
    }
    const lastSeq = events.length === 0 ? -1 : Number(events[events.length - 1].seq)
    if (Number.isFinite(Number(phase.sourceSeq))) {
      return { sessionId, seq: Number(phase.sourceSeq), total: events.length }
    }
    const later = branchPhases(project, phase.branchId)
      .filter((item) => item.seq > phase.seq)
      .sort((a, b) => a.seq - b.seq)
    const boundary = later[0]?.startedAt ?? phase.endedAt ?? null
    let cutSeq = lastSeq
    if (typeof boundary === 'string' && boundary !== '') {
      const at = Date.parse(boundary)
      if (Number.isFinite(at)) {
        let found = -1
        for (const event of events) {
          const time = typeof event.time === 'number' ? event.time : Date.parse(String(event.time ?? ''))
          if (!Number.isFinite(time)) continue
          if (time <= at) found = Number(event.seq)
        }
        if (found >= 0) cutSeq = found
      }
    }
    return { sessionId, seq: cutSeq, total: events.length }
  }

  function buildSeed(project, phase) {
    const open = phase.problems.filter((problem) => problem.status === 'open')
    const solved = phase.problems.filter((problem) => problem.status !== 'open')
    const artifacts = phase.artifacts.length === 0 ? '（无）' : phase.artifacts.join('、')
    const openText = open.length === 0 ? '（无）' : open.map((problem) => problem.statement).join('\n- ')
    const solvedText = solved.length === 0 ? '（无）' : solved.map((problem) => `${problem.statement}${problem.resolution ? ` → ${problem.resolution}` : ''}`).join('\n- ')
    // 0.6.0 返工 R-10：手动「影响后续」阶段的开分支种子要用融合后的意图（目标 + 影响范围），
    // 而不是用户原文。没有 fusion 时回落原文并标注未融合，避免把一行随手记录当成既定目标。
    const manualIntent = phase.manual === true && phaseImpact(phase) === 'affect_future'
    const lines = [
      `项目：${project.title}${project.path ? `（${project.path}）` : ''}`,
      `我们要从「阶段 ${phase.seq} · ${phase.title}」重新开始一条分支，不要重做这之前的阶段。`,
      '',
    ]
    if (manualIntent) {
      const intent = phaseIntent(phase)
      // 「用户写的意图」永远是原文；融合摘要单独一行，两者不混。
      const original = phaseIntent({ ...phase, fusion: null }).summary
      lines.push(`用户写的意图：${original === '' ? '（未记录）' : original}`)
      if (intent.fused) {
        lines.push(`模型融合后的目标：${intent.summary}`)
        lines.push(`影响范围：${intent.scope.length === 0 ? '（未列出）' : intent.scope.join(' / ')}`)
        lines.push(`待确认：${intent.pending.length === 0 ? '（无）' : intent.pending.join(' / ')}`)
      } else {
        lines.push('融合状态：模型还没有归纳这条意图，下面是用户原文，请按字面理解，不要自行扩大范围。')
      }
    } else {
      lines.push(`当时的目标：${phase.summary || '（未记录）'}`)
    }
    return lines
      .concat([
        `阶段产物：${artifacts}`,
        `阶段留下的下一步：${Array.isArray(phase.nextSteps) && phase.nextSteps.length > 0 ? phase.nextSteps.join(' / ') : '（无）'}`,
        '仍未解决的问题：',
        `- ${openText}`,
        '已解决的问题：',
        `- ${solvedText}`,
        '',
        '请先确认你理解的起点，再给出这条分支的第一步。',
      ])
      .join('\n')
  }

  async function createBranch(sessionId, projectId, phaseId, rawTitle, withSession, rawPrompt, rawMode) {
    const project = state.projects[projectId]
    if (project === undefined) return { error: 'project-missing' }
    const phase = project.phases.find((item) => item.id === phaseId)
    if (phase === undefined) return { error: 'phase-missing' }
    const branches = project.branches ?? (project.branches = [])
    if (branches.length >= MAX_BRANCHES) return { error: 'branch-limit', limit: MAX_BRANCHES }
    const now = new Date().toISOString()
    // 从「重做」阶段再开分支会形成二级重做：标题加「重做²」，避免和一级重做同名，看起来像重复分支。
    const baseTitle = String(phase.title ?? '').replace(/^重做 · /, '')
    const redoTitle = phase.redoOf === null || phase.redoOf === undefined
      ? `重做 · ${baseTitle}`
      : `重做² · ${baseTitle}`
    const title = uslice(String(rawTitle ?? '').trim(), 40) || uslice(redoTitle, 40)
    const branch = {
      id: newId('br'),
      title,
      fromPhaseId: phase.id,
      fromSeq: phase.seq,
      status: 'active',
      createdAt: now,
      note: '',
      seedSessionId: null,
    }
    branches.push(branch)
    const redo = {
      id: newId('ph'),
      seq: 1,
      branchId: branch.id,
      redoOf: phase.id,
      title: uslice((phase.title.startsWith('重做 · ') ? phase.title : `重做 · ${phase.title}`), 40),
      summary: '',
      status: 'active',
      startedAt: now,
      endedAt: null,
      sessions: [],
      artifacts: [],
      manual: false,
      problems: [],
    }
    project.phases.push(redo)
    resequence(project)
    project.activeBranchId = branch.id
    project.updatedAt = now
    saveJournal(state)
    backupJournal('branch')

    let warning = null
    let mode = 'none'
    if (withSession === true) {
      const controller = ctx.get('sessionController')
      if (controller === undefined) {
        warning = 'session-unavailable'
      } else if (projectId === UNASSIGNED) {
        warning = 'unassigned-cannot-create-session'
      } else {
        const text = String(rawPrompt ?? '').trim()
        const wantFork = String(rawMode ?? 'fork') !== 'blank'
        let source = null
        if (wantFork) {
          try {
            source = await resolvePhaseSource(project, phase)
          } catch (error) {
            note('定位阶段来源失败', { phaseId, reason: String(error?.message ?? error) })
          }
        }
        let newSessionId = null
        const forkErrors = []
        if (source !== null && Number.isFinite(Number(source.seq)) && Number(source.seq) >= 0) {
          const snapped = await snapToTurnEnd(source.sessionId, Number(source.seq))
          const cuts = []
          if (snapped !== null && snapped !== Number(source.seq)) cuts.push(snapped)
          cuts.push(Number(source.seq))
          cuts.push(undefined)
          for (const cut of cuts) {
            if (newSessionId !== null) break
            try {
              const request = { sessionId: source.sessionId }
              if (cut !== undefined) request.atSeq = cut
              const forked = await controller.fork(request)
              const id = forked?.sessionId
              if (typeof id === 'string' && id !== '') {
                newSessionId = id
                mode = 'fork'
                if (cut !== undefined) source.seq = cut
              }
            } catch (error) {
              forkErrors.push(`atSeq=${cut === undefined ? 'latest' : cut}: ${String(error?.message ?? error)}`)
            }
          }
          if (newSessionId === null) {
            warning = 'fork-failed'
            note('分叉上下文失败', { phaseId, source: source.sessionId, seq: source.seq, errors: forkErrors })
          }
        }
        if (newSessionId === null) {
          try {
            const created = await controller.create({ workspaceId: projectId })
            const id = created?.sessionId
            if (typeof id !== 'string' || id === '') throw new Error('create 未返回 sessionId')
            newSessionId = id
            mode = 'blank'
          } catch (error) {
            warning = warning ?? 'session-create-failed'
            note('开分支建会话失败', { projectId, reason: String(error?.message ?? error) })
          }
        }
        if (newSessionId !== null) {
          const inherited = mode === 'fork' ? Number(source.seq) : -1
          state.sessions[newSessionId] = {
            sessionId: newSessionId,
            projectId,
            branchId: branch.id,
            title: uslice((phase.title.startsWith('重做 · ') ? phase.title : `重做 · ${phase.title}`), 42),
            cwd: project.path ?? '',
            createdAt: now,
            updatedAt: null,
            cursorSeq: inherited,
            lastSummarizedAt: null,
            state: 'new',
            attempts: 0,
            lastError: null,
            phaseIds: [redo.id],
            inheritedFrom: mode === 'fork' ? source.sessionId : null,
            inheritedSeq: mode === 'fork' ? inherited : null,
          }
          redo.sessions = [newSessionId]
          branch.seedSessionId = newSessionId
          saveJournal(state)
          const outgoing = text !== '' ? text : mode === 'fork' ? '' : buildSeed(project, phase)
          if (outgoing !== '') {
            try {
              const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(30000) : new AbortController().signal
              await controller.prompt(
                {
                  requestId: globalThis.crypto?.randomUUID?.() ?? newId('req'),
                  sessionId: newSessionId,
                  mode: 'queue',
                  content: [{ type: 'text', text: outgoing }],
                },
                signal,
              )
            } catch (error) {
              warning = 'seed-prompt-failed'
              note('种子消息发送失败', { sessionId: newSessionId, reason: String(error?.message ?? error) })
            }
          }
          branch.mode = mode
        }
      }
    }
    saveJournal(state)
    note('已开分支', { projectId, branchId: branch.id, from: phaseId, withSession: withSession === true, warning })
    return {
      ok: true,
      projectId,
      branchId: branch.id,
      phaseId: redo.id,
      fromPhaseId: phase.id,
      seedSessionId: branch.seedSessionId,
      mode,
      warning,
    }
  }

  function setBranchStatus(projectId, branchId, action, rawTitle) {
    const project = state.projects[projectId]
    if (project === undefined) return { error: 'project-missing' }
    const branch = branchOf(project, branchId)
    if (branch === undefined) return { error: 'branch-missing', message: 'missing required query parameter: branchId' }
    if (branchId === MAIN_BRANCH) return { error: 'cannot-modify-main' }
    if (action === 'rename') {
      const title = String(rawTitle ?? '').trim()
      if (title !== '') branch.title = uslice(title, 60)
      project.updatedAt = new Date().toISOString()
      saveJournal(state)
      return { ok: true, branchId, title: branch.title }
    }
    if (action === 'merged' || action === 'abandoned' || action === 'active') {
      branch.status = action
      if (action === 'active') project.activeBranchId = branchId
      else if (project.activeBranchId === branchId) project.activeBranchId = MAIN_BRANCH
    } else {
      return { error: 'unknown-action' }
    }
    project.updatedAt = new Date().toISOString()
    saveJournal(state)
    return { ok: true, branchId, status: branch.status }
  }

  function deleteBranch(projectId, branchId, force = false) {
    const project = state.projects[projectId]
    if (project === undefined) return { error: 'project-missing' }
    if (branchId === MAIN_BRANCH) return { error: 'cannot-delete-main' }
    const branch = branchOf(project, branchId)
    if (branch === undefined) return { error: 'branch-missing', message: 'missing required query parameter: branchId' }
    if (branch.status !== 'abandoned') return { error: 'branch-not-abandoned' }
    const phases = branchPhases(project, branchId)
    const busy = phases.filter(
      (phase) => (phase.sessions ?? []).length > 0 || (phase.problems ?? []).length > 0 || String(phase.summary ?? '') !== '',
    )
    // 分支里的阶段大多有会话/总结，直接拒绝会让「删除」变成死路。
    // 带 force=1 时：有内容的阶段转成软删除（产物进回收站、会话隐藏），再删分支本身。
    if (busy.length > 0 && force !== true) {
      return { error: 'branch-not-empty', phases: phases.length, busy: busy.length, hint: '带 force=1 可把这些阶段转进回收站后再删分支' }
    }
    const now = new Date().toISOString()
    let softDeleted = 0
    // 分支里的每个阶段都要进回收站：以前只处理「有内容」的阶段，空阶段被直接丢弃，
    // 用户既看不到也恢复不了（例如刚 fork 出来还没用的重做阶段）。
    for (const phase of phases) {
      if (typeof phase.status === 'string' && phase.status !== 'deleted') phase.statusBeforeDelete = phase.status
      phase.status = 'deleted'
      phase.deletedAt = now
      phase.deletedBy = 'branch-delete'
      if (busy.includes(phase)) {
        phase.trashedArtifacts = trashPhaseArtifacts(project, phase)
        setSessionsHidden(project, phase, true)
      }
      phase.branchId = MAIN_BRANCH
      delete phase.mergedFrom
      softDeleted += 1
    }
    project.branches = project.branches.filter((item) => item.id !== branchId)
    // 软删除阶段挂到空分支会在下次加载时被当成孤儿清掉，所以统一挪到 main 保留进回收站。
    project.phases = project.phases.filter((phase) => phase.branchId !== branchId || phase.deletedAt !== undefined)
    for (const phase of project.phases) {
      if (phase.branchId === branchId) phase.branchId = MAIN_BRANCH
    }
    let sessionsMoved = 0
    for (const record of Object.values(state.sessions)) {
      if (record.branchId === branchId) {
        record.branchId = MAIN_BRANCH
        sessionsMoved += 1
      }
    }
    if (project.activeBranchId === branchId) project.activeBranchId = MAIN_BRANCH
    project.updatedAt = now
    saveJournal(state)
    return { ok: true, branchId, softDeleted, sessionsMoved }
  }

  function attachSessionToBranch(projectId, branchId, sessionId, allowMove = false) {
    const project = state.projects[projectId]
    if (project === undefined) return { error: 'project-missing' }
    const branch = branchOf(project, branchId ?? MAIN_BRANCH)
    if (branch === undefined) return { error: 'branch-missing', message: 'missing required query parameter: branchId' }
    const record = state.sessions[sessionId]
    if (record === undefined) return { error: 'session-missing' }
    let movedFrom = null
    if (record.projectId !== projectId) {
      // 跨项目「挂到分支」= 先把会话迁到本项目（侧边栏归属一起改），再挂分支。
      if (allowMove !== true) return { error: 'cross-project' }
      const migration = migrateSession(sessionId, projectId)
      if (migration.error !== undefined) return migration
      movedFrom = migration.from ?? null
    }
    const now = new Date().toISOString()
    for (const phase of project.phases) {
      if (!Array.isArray(phase.sessions)) phase.sessions = []
      phase.sessions = phase.sessions.filter((id) => id !== sessionId)
    }
    const target = branchPhases(project, branch.id).slice(-1)[0]
    if (target !== undefined) {
      target.sessions = [...(target.sessions ?? []), sessionId]
      record.phaseIds = [target.id]
    } else {
      record.phaseIds = []
    }
    record.branchId = branch.id
    if (!Number.isFinite(Number(record.cursorSeq))) record.cursorSeq = -1
    if (branch.seedSessionId === null || branch.seedSessionId === undefined) branch.seedSessionId = sessionId
    project.updatedAt = now
    saveJournal(state)
    return { ok: true, projectId, branchId: branch.id, sessionId, phaseId: target?.id ?? null, movedFrom }
  }

  function mergeBranch(projectId, branchId) {
    const project = state.projects[projectId]
    if (project === undefined) return { error: 'project-missing' }
    if (branchId === MAIN_BRANCH) return { error: 'cannot-merge-main' }
    const branch = branchOf(project, branchId)
    if (branch === undefined) return { error: 'branch-missing', message: 'missing required query parameter: branchId' }
    if (branch.status === 'abandoned') return { error: 'branch-abandoned' }
    const phases = branchPhases(project, branchId)
    if (phases.length === 0) return { error: 'branch-empty' }
    const now = new Date().toISOString()
    // 合并前先找「同义阶段」：分支上重做/新写的阶段，与主线在分叉点之后的阶段标题归一化后相同，
    // 说明两边可能在处理同一件事，合并会把两份记录并排放进主线——提示人工确认，而不是静默搬过去。
    const normalize = (text) => String(text ?? '').replace(/\s+/g, '').replace(/[·・.、,，:：()（）\[\]【】]/g, '').toLowerCase()
    const fromSeq = Number(branch.fromSeq ?? 0)
    const mainAfter = (project.phases ?? [])
      .filter((phase) => (phase.branchId ?? MAIN_BRANCH) === MAIN_BRANCH)
      .filter((phase) => (phase.deletedAt === undefined || phase.deletedAt === null))
      .filter((phase) => Number(phase.seq) > fromSeq)
    const conflicts = []
    for (const phase of phases) {
      const key = normalize(String(phase.title ?? '').replace(/^重做\s*·\s*/, ''))
      for (const other of mainAfter) {
        if (normalize(other.title) !== key) continue
        conflicts.push({ phaseId: phase.id, phaseTitle: phase.title, mainPhaseId: other.id, mainPhaseTitle: other.title })
      }
    }
    const moved = []
    for (const phase of phases) {
      phase.branchId = MAIN_BRANCH
      phase.mergedFrom = branchId
      phase.seq = Number(phase.seq)
      moved.push(phase.id)
    }
    for (const record of Object.values(state.sessions)) {
      if (record.branchId === branchId) record.branchId = MAIN_BRANCH
    }
    branch.status = 'merged'
    branch.mergedAt = now
    branch.mergedPhases = moved
    project.activeBranchId = MAIN_BRANCH
    resequence(project)
    project.updatedAt = now
    saveJournal(state)
    backupJournal('merge')
    return { ok: true, projectId, branchId, moved: moved.length, phaseIds: moved, conflicts }
  }

  function unmergeBranch(projectId, branchId) {
    const project = state.projects[projectId]
    if (project === undefined) return { error: 'project-missing' }
    if (branchId === MAIN_BRANCH) return { error: 'cannot-unmerge-main' }
    const branch = branchOf(project, branchId)
    if (branch === undefined) return { error: 'branch-missing', message: 'missing required query parameter: branchId' }
    if (branch.status !== 'merged') return { error: 'branch-not-merged' }
    const moved = (branch.mergedPhases ?? []).filter((id) => project.phases.some((phase) => phase.id === id && phase.mergedFrom === branchId))
    const movedSet = new Set(moved)
    for (const phase of project.phases) {
      if (movedSet.has(phase.id) !== true) continue
      phase.branchId = branchId
      delete phase.mergedFrom
    }
    for (const record of Object.values(state.sessions)) {
      if (record.branchId !== MAIN_BRANCH) continue
      const owned = Array.isArray(record.phaseIds) ? record.phaseIds : []
      if (owned.some((id) => movedSet.has(id))) record.branchId = branchId
    }
    branch.status = 'active'
    delete branch.mergedAt
    delete branch.mergedPhases
    if (project.activeBranchId === MAIN_BRANCH && moved.length > 0) project.activeBranchId = branchId
    resequence(project)
    project.updatedAt = new Date().toISOString()
    saveJournal(state)
    backupJournal('unmerge')
    return { ok: true, projectId, branchId, restored: moved.length, phaseIds: moved }
  }

  function createPhase(projectId, rawTitle, rawSummary, branchId, rawImpact) {
    const project = state.projects[projectId]
    if (project === undefined) return { error: 'project-missing' }
    // 0.6.0 R23：两种模式。没传（旧客户端）按「只记录」处理；传了非法值直接 400，不静默降级。
    let impact = DEFAULT_PHASE_IMPACT
    if (rawImpact !== undefined && rawImpact !== null && rawImpact !== '') {
      const normalized = normalizeImpact(String(rawImpact))
      if (normalized === null) return { error: 'bad-impact', message: `impact 只能是 ${DEFAULT_PHASE_IMPACT} 或 affect_future` }
      impact = normalized
    }
    // 0.6.0 第三轮返工 R-13：显式传了 branchId 就必须真的存在。
    // 上一版用 `branchOf(wanted) ?? branchOf(MAIN_BRANCH)` 兜底，前端传了个拼错/已删除的分支 id
    // 会**静默落到主线**——用户以为记在分支上，实际写进了主线，事后极难发现。只有「没传」才走默认。
    const explicit = typeof branchId === 'string' && branchId !== ''
    const wanted = explicit ? branchId : (project.activeBranchId ?? MAIN_BRANCH)
    const branch = branchOf(project, wanted)
    if (branch === undefined) {
      return explicit
        ? { error: 'branch-missing', status: 404, message: `分支 ${uslice(String(wanted), 40)} 不存在` }
        : { error: 'branch-missing', status: 404, message: '项目没有可用分支（连主线都缺失）' }
    }
    const existing = branchPhases(project, branch.id)
    const now = new Date().toISOString()
    const seq = existing.length + 1
    const title = uslice(String(rawTitle ?? '').trim(), 40) || `阶段 ${seq}`
    for (const item of existing) {
      if (item.status === 'active') {
        item.status = 'done'
        if (item.endedAt === null) item.endedAt = now
      }
    }
    const phase = {
      id: newId('ph'),
      seq,
      branchId: branch.id,
      redoOf: null,
      title,
      summary: uslice(String(rawSummary ?? '').trim(), 900),
      status: 'active',
      startedAt: now,
      endedAt: null,
      sessions: [],
      artifacts: [],
      manual: true,
      impact,
      fusion: null,
      nextSteps: [],
      problems: [],
    }
    project.phases.push(phase)
    resequence(project)
    project.updatedAt = now
    saveJournal(state)
    return { ok: true, projectId, phaseId: phase.id, branchId: branch.id, seq, impact }
  }

  // 0.6.0 R23：「同时告知当前会话」。这是唯一会真正影响 agent 后续行为的动作，所以
  // 1) 必须 confirm=1，缺省只回确认要求，不发送；2) 只往一个会话追加一条指令，不批量、不记忆；
  // 3) 发送失败就把原因如实返回，绝不自动降级成"下次再说"或静默成功。
  function steerTextFor(phase) {
    // 0.6.0 返工 R-10：发给当前会话的指令要用融合后的意图（摘要 + 影响范围 + 待确认），
    // 而不是用户随手写的原文；没有 fusion 时回落原文并明说「尚未融合」。
    const intent = phaseIntent(phase)
    const body = intent.summary === '' ? '（用户没写具体内容）' : intent.summary
    if (intent.fused !== true) {
      return `【项目进展】阶段「${phase.title}」：${body}（模型还没融合这条意图，按字面理解，不要自行扩大范围）。这是用户手动记录的意图，请据此调整后续做法。`
    }
    const scope = intent.scope.length === 0 ? '' : `；影响范围：${intent.scope.join(' / ')}`
    const pending = intent.pending.length === 0 ? '' : `；待确认：${intent.pending.join(' / ')}`
    return `【项目进展】阶段「${phase.title}」：${body}${scope}${pending}。这是用户手动记录的意图（模型已融合），请据此调整后续做法。`
  }

  // 0.6.0 第三轮返工 R-11：错误文案里要让人一眼看出是哪两条分支对不上，不能只说 id。
  function branchTitleOf(project, branchId) {
    const branch = branchOf(project, branchId)
    const title = typeof branch?.title === 'string' && branch.title !== '' ? branch.title : branchId
    return branchId === MAIN_BRANCH && title !== '主线' ? `${title}（主线）` : title
  }

  async function steerPhase(projectId, phaseId, rawSessionId, confirmed) {
    const project = state.projects[projectId]
    if (project === undefined) return { status: 404, body: { ok: false, error: 'project-missing' } }
    const phase = project.phases.find((item) => item.id === phaseId && (item.deletedAt === undefined || item.deletedAt === null))
    if (phase === undefined) return { status: 404, body: { ok: false, error: 'phase-missing' } }
    if (phase.manual !== true || phaseImpact(phase) !== 'affect_future') {
      return { status: 400, body: { ok: false, error: 'not-affect-future', detail: '只有「影响后续」的手动阶段才能告知当前会话' } }
    }
    const text = steerTextFor(phase)
    if (confirmed !== true) return { status: 200, body: { ok: true, confirmRequired: true, text, sessionId: rawSessionId ?? '' } }
    // 目标会话：显式传就用它，否则取这条阶段自己最近用过的会话，绝不猜别的项目的会话。
    const hinted = String(rawSessionId ?? '').trim()
    const sessionId = hinted !== '' ? hinted : (Array.isArray(phase.sessions) && phase.sessions.length > 0 ? String(phase.sessions[phase.sessions.length - 1]) : '')
    if (sessionId === '') return { status: 400, body: { ok: false, error: 'session-missing', detail: '这个阶段还没有关联会话，先在会话里用一次再来告知' } }
    // 0.6.0 第三轮返工 R-11：会话必须还属于这条阶段所在的分支。
    // 上一版只看「阶段有没有关联过这个会话」，于是会话被挪到别的分支/主线之后，
    // 这条阶段的意图照样会被推进别人的上下文里——跨分支串味，正好戳穿 R21 的隔离承诺。
    // 缺 branchId 的会话记录按主线算（与 journal-store 的 branchOf 默认一致）。
    const record = state.sessions[sessionId]
    const sessionBranchId = typeof record?.branchId === 'string' && record.branchId !== '' ? record.branchId : MAIN_BRANCH
    const phaseBranchId = typeof phase.branchId === 'string' && phase.branchId !== '' ? phase.branchId : MAIN_BRANCH
    if (sessionBranchId !== phaseBranchId) {
      note('告知会话被拒（分支不一致）', { projectId, phaseId, sessionId, sessionBranchId, phaseBranchId })
      return {
        status: 409,
        body: {
          ok: false,
          error: 'branch-mismatch',
          detail: `会话 ${sessionId} 现在属于「${branchTitleOf(project, sessionBranchId)}」，这条阶段属于「${branchTitleOf(project, phaseBranchId)}」；指令没有发送`,
          sessionId,
          sessionBranchId,
          phaseBranchId,
        },
      }
    }
    const controller = ctx.get('sessionController')
    if (controller === undefined || controller === null || typeof controller.prompt !== 'function') {
      return { status: 503, body: { ok: false, error: 'session-unavailable', detail: '当前宿主没有可用的会话控制器，指令没有发送' } }
    }
    let alive = null
    try {
      const set = await refreshLiveIds(true)
      alive = set === null ? null : set.has(sessionId)
    } catch (error) {
      alive = null
    }
    if (alive === false) return { status: 409, body: { ok: false, error: 'session-unavailable', detail: `会话 ${sessionId} 已经不在当前宿主里，指令没有发送` } }
    try {
      const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(30000) : new AbortController().signal
      await controller.prompt({ requestId: globalThis.crypto?.randomUUID?.() ?? newId('req'), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
    } catch (error) {
      note('告知会话失败', { projectId, phaseId, sessionId, reason: String(error?.message ?? error) })
      return { status: 502, body: { ok: false, error: 'steer-failed', detail: String(error?.message ?? error), sessionId } }
    }
    phase.steer = { at: new Date().toISOString(), sessionId, text }
    project.updatedAt = phase.steer.at
    saveJournal(state)
    backupJournal('steer')
    note('已告知当前会话', { projectId, phaseId, sessionId })
    return { status: 200, body: { ok: true, sessionId, at: phase.steer.at } }
  }

  function listBackups() {
    try {
      const files = readdirSync(BACKUP_DIR).filter((name) => name.endsWith('.json'))
      return files
        .map((file) => {
          const full = join(BACKUP_DIR, file)
          let stat = null
          try {
            stat = statSync(full)
          } catch {}
          let meta = { kind: 'unknown' }
          try {
            const raw = JSON.parse(readFileSync(full, 'utf8'))
            if (raw?.projects !== undefined && raw?.sessions !== undefined) {
              meta = {
                kind: 'journal',
                version: raw.version ?? null,
                projects: Object.keys(raw.projects ?? {}).length,
                sessions: Object.keys(raw.sessions ?? {}).length,
                phases: Object.values(raw.projects ?? {}).reduce((sum, project) => sum + (project.phases?.length ?? 0), 0),
                restorable: true,
              }
            } else if (raw?.unit?.name === 'workspace' || raw?.tables?.workspaces !== undefined) {
              meta = { kind: 'workspace', workspaces: Object.keys(raw?.tables?.workspaces ?? {}).length, restorable: false }
            }
          } catch {
            meta = { kind: 'unreadable', restorable: false }
          }
          return { file, size: stat?.size ?? 0, at: (stat?.mtime ?? new Date(0)).toISOString(), ...meta }
        })
        .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    } catch {
      return []
    }
  }

  function restoreBackup(file) {
    const name = basename(String(file ?? ''))
    if (!name.endsWith('.json') || name.includes('/') || name.includes('..')) return { error: 'bad-file' }
    const full = join(BACKUP_DIR, name)
    if (!existsSync(full)) return { error: 'missing' }
    let raw = null
    try {
      raw = JSON.parse(readFileSync(full, 'utf8'))
    } catch {
      return { error: 'unreadable' }
    }
    if (typeof raw?.projects !== 'object' || raw.projects === null || typeof raw?.sessions !== 'object' || raw.sessions === null) {
      return { error: 'not-a-journal' }
    }
    backupJournal('pre-restore')
    state.config = { ...state.config, ...(raw.config ?? {}) }
    state.projects = raw.projects
    state.sessions = raw.sessions
    if (raw.backfill !== undefined && raw.backfill !== null) state.backfill = raw.backfill
    // 旧版备份（v1/v2）恢复后立即迁移，别让磁盘上留着一份旧结构直到下次保存或重启。
    migrateJournal(state)
    saveJournal(state)
    // The restored journal is healthy again (even when the backup has zero
    // phases), so drop the stale corrupt-file banner state explicitly.
    clearJournalLoadError()
    loadErrorDismissedAt = null
    // 把这次恢复记到磁盘：比它更早的 .corrupt-* 视为已被覆盖，别在重启后又弹一次。
    recordRestore()
    reconcile()
    return { ok: true, file: name, projects: Object.keys(state.projects).length, sessions: Object.keys(state.sessions).length }
  }

  // ------------------------------------------------------- project reproject

  const reproject = { running: false, projectId: null, done: 0, total: 0, current: null, startedAt: null, canceled: false, error: null }

  async function runReproject(projectId, rebuild = false) {
    const project = state.projects[projectId]
    if (project === undefined) return
    if (rebuild === true) {
      for (const record of Object.values(state.sessions)) {
        if (record.projectId !== projectId) continue
        record.cursorSeq = -1
        record.state = 'new'
      }
      saveJournal(state)
    }
    const ids = Object.values(state.sessions)
      .filter((record) => record.projectId === projectId && record.hidden !== true)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map((record) => record.sessionId)
    reproject.running = true
    reproject.projectId = projectId
    reproject.done = 0
    reproject.total = ids.length
    reproject.current = null
    reproject.startedAt = new Date().toISOString()
    reproject.canceled = false
    reproject.error = null
    for (const sessionId of ids) {
      if (reproject.canceled !== true) {
        reproject.current = sessionId
        try {
          await summarizeSession(sessionId)
        } catch (error) {
          note('重新归纳会话失败', { sessionId, reason: String(error?.message ?? error) })
        }
        reproject.done += 1
      }
    }
    reproject.running = false
    reproject.current = null
    saveJournal(state)
    // 模型对非项目型会话常返回空 phases；归纳完成后如实告知，别让用户以为「点了没动」。
    if ((state.projects[projectId]?.phases ?? []).length === 0) {
      reproject.error = '模型未产出可归纳的阶段，可用「新建阶段」手动补一条'
    }
    note('重新归纳完成', { projectId, done: reproject.done, total: reproject.total, canceled: reproject.canceled, hint: reproject.error })
  }

  function reprojectState() {
    return {
      running: reproject.running,
      projectId: reproject.projectId,
      done: reproject.done,
      total: reproject.total,
      current: reproject.current,
      startedAt: reproject.startedAt,
      canceled: reproject.canceled,
      error: reproject.error,
    }
  }

  // -------------------------------------------------------------------- state

  // 删除阶段 = 裁剪真实上下文：产物文件移出项目目录，后续会话/检索就读不到它了；
  // 会话记录同时标记 hidden，不再进入项目列表与重新归纳。恢复时原路移回。
  function trashPhaseArtifacts(project, phase) {
    const trashed = []
    if (typeof project.path !== 'string' || project.path === '') return trashed
    const others = (project.phases ?? []).filter(
      (item) => item.id !== phase.id && (item.deletedAt === undefined || item.deletedAt === null),
    )
    for (const raw of Array.isArray(phase.artifacts) ? phase.artifacts : []) {
      const label = String(raw)
      // 同一个文件若还被其它（未删除）阶段引用，就别挪走，避免把别人的产物弄丢。
      if (others.some((item) => (Array.isArray(item.artifacts) ? item.artifacts : []).map(String).includes(label))) {
        note('产物被其它阶段引用，未移入回收站', { label, phaseId: phase.id })
        continue
      }
      const from = label.startsWith('/') ? label : join(project.path, label)
      if (from !== project.path && !from.startsWith(`${project.path}/`)) continue
      if (!existsSync(from)) continue
      const rel = from.slice(project.path.length).replace(/^\/+/, '')
      const to = join(TRASH_DIR, project.id, phase.id, rel)
      try {
        mkdirSync(dirname(to), { recursive: true })
        renameSync(from, to)
        trashed.push({ label, from, to })
      } catch (error) {
        note('产物移入回收站失败', { label, reason: String(error?.message ?? error) })
      }
    }
    return trashed
  }

  function restorePhaseArtifacts(project, phase) {
    const restored = []
    for (const item of Array.isArray(phase.trashedArtifacts) ? phase.trashedArtifacts : []) {
      try {
        if (!existsSync(item.to)) continue
        mkdirSync(dirname(item.from), { recursive: true })
        renameSync(item.to, item.from)
        restored.push(item.label)
      } catch (error) {
        note('产物恢复失败', { label: item.label, reason: String(error?.message ?? error) })
      }
    }
    if (restored.length > 0) delete phase.trashedArtifacts
    return restored
  }

  function setSessionsHidden(project, phase, hidden) {
    for (const sessionId of Array.isArray(phase.sessions) ? phase.sessions : []) {
      const record = state.sessions[sessionId]
      if (record === undefined) continue
      if (hidden) {
        record.hidden = true
        record.hiddenBy = phase.id
      } else if (record.hiddenBy === phase.id) {
        delete record.hidden
        delete record.hiddenBy
      }
    }
  }

  // 一致性检查与修复必须共用同一口径，否则就会出现「横幅常驻但修 0 条」。
  // 软删除的阶段仍在项目里（只是进回收站），所以它算「存在的阶段」，不能算 missing。
  function consistencyIssues(project) {
    const ids = new Set(project.phases.map((phase) => phase.id))
    const issues = []
    for (const record of Object.values(state.sessions)) {
      if (record.projectId !== project.id) continue
      for (const phaseId of Array.isArray(record.phaseIds) ? record.phaseIds : []) {
        if (!ids.has(phaseId)) issues.push({ kind: 'session-points-to-missing-phase', sessionId: record.sessionId, phaseId })
      }
    }
    for (const phase of project.phases) {
      for (const sessionId of Array.isArray(phase.sessions) ? phase.sessions : []) {
        const record = state.sessions[sessionId]
        if (record === undefined) issues.push({ kind: 'phase-lists-missing-session', phaseId: phase.id, sessionId })
        else if (record.projectId !== project.id) issues.push({ kind: 'phase-session-in-other-project', phaseId: phase.id, sessionId })
      }
    }
    return issues
  }

  function journalErrorForPanel() {
    const error = journalLoadError()
    if (error === null) return null
    return loadErrorDismissedAt !== null && loadErrorDismissedAt === error.at ? null : error
  }

  // ------------------------------------------------- honest reporting (t26 ①②)
  // 逐会话汇总状态：summarized / never / stale / skipped。
  // backfill.state='done' 只表示「当前没有候选」，不等于所有会话都汇总过。
  function sessionSummaryState(record) {
    if (record.hidden === true) return 'hidden'
    const summarized = record.lastSummarizedAt !== undefined && record.lastSummarizedAt !== null
    if (!summarized) return record.state === 'skipped' ? 'skipped' : 'never'
    if (record.state === 'skipped') return 'skipped'
    if (record.state === 'error') return 'stale'
    const dirty = typeof record.dirtyAt === 'string' ? record.dirtyAt : null
    if (dirty !== null && String(dirty) > String(record.lastSummarizedAt)) return 'stale'
    return 'summarized'
  }

  function summaryReport() {
    const rows = Object.values(state.sessions)
      .filter((record) => record.hidden !== true)
      .map((record) => ({
        sessionId: record.sessionId,
        projectId: record.projectId ?? null,
        title: record.title || '未命名会话',
        branchId: record.branchId ?? MAIN_BRANCH,
        state: sessionSummaryState(record),
        recordState: record.state ?? 'new',
        lastSummarizedAt: record.lastSummarizedAt ?? null,
        cursorSeq: Number.isFinite(record.cursorSeq) ? record.cursorSeq : -1,
        updatedAt: record.updatedAt ?? null,
        lastError: record.lastError ?? null,
      }))
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    const tally = (name) => rows.filter((row) => row.state === name).length
    const total = rows.length
    const summarized = tally('summarized')
    const gaps = rows.filter((row) => row.state === 'never' || row.state === 'stale')
    return {
      total,
      summarized,
      never: tally('never'),
      stale: tally('stale'),
      skipped: tally('skipped'),
      pending: gaps.length,
      coverage: total === 0 ? 1 : Number((summarized / total).toFixed(3)),
      // t22 / B-5：gaps 只在这一处出现（顶层不再重复一份），并且和 evidence.problems 同一口径。
      gaps: uslice(gaps, 40),
      // 兼容字段：老消费方在 summary 上读 open/openAll/openInferred（恒等式 open + openInferred == openAll）。
      ...(() => {
        const problems = evidenceReport().problems
        return { open: problems.open, openAll: problems.openAll, openInferred: problems.openInferred }
      })(),
      sessions: rows,
    }
  }

  // 问题档案的证据口径（t26 ②）：只有带原话的才算「有证据」。
  function evidenceReport() {
    let total = 0
    let evidenced = 0
    let open = 0
    let openInferred = 0
    for (const project of Object.values(state.projects)) {
      for (const phase of project.phases ?? []) {
        if (phase.deletedAt !== undefined && phase.deletedAt !== null) continue
        for (const problem of Array.isArray(phase.problems) ? phase.problems : []) {
          total += 1
          const confidence = problemConfidence(problem)
          if (confidence === 'evidenced') evidenced += 1
          if (problem.status === 'open') {
            open += 1
            if (confidence === 'inferred') openInferred += 1
          }
        }
      }
    }
    // J-01（t28）：`open` 收敛为「有原话」口径，`openAll` 才是旧的含推测口径。
    // 四处消费方（client 徽标/tooltip、导出、版本对照）统一读 `open`，推测只作为附注展示。
    return {
      problems: {
        total,
        open: open - openInferred,
        openAll: open,
        openEvidenced: open - openInferred,
        openInferred,
        evidenced,
        inferred: total - evidenced,
      },
      quoteCoverage: { withQuote: evidenced, withoutQuote: total - evidenced, rate: total === 0 ? 1 : Number((evidenced / total).toFixed(3)) },
    }
  }

  function buildState() {
    const { list, snap } = visibleProjects()
    const archived = archivedSessions()
    const byPath = new Map()
    for (const project of Object.values(state.projects)) {
      if (typeof project.path === 'string' && project.path !== '') byPath.set(project.path, project)
    }
    const suggestionsFor = (project) =>
      Object.values(state.sessions)
        .filter((record) => record.projectId === project.id && typeof record.cwd === 'string' && record.cwd !== '' && record.cwd !== project.path)
        .map((record) => {
          const target = byPath.get(record.cwd)
          if (target === undefined || target.id === project.id) return null
          return { sessionId: record.sessionId, title: record.title || '未命名会话', cwd: record.cwd, targetProjectId: target.id, targetTitle: target.title }
        })
        .filter((item) => item !== null)
    const projects = list.map((project) => {
      const sessions = Object.values(state.sessions)
        .filter((record) => record.projectId === project.id && record.hidden !== true)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .map((record) => ({
          sessionId: record.sessionId,
          branchId: record.branchId ?? MAIN_BRANCH,
          cwd: record.cwd ?? '',
          title: record.title || '未命名会话',
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          state: record.state,
          summaryState: sessionSummaryState(record),
          summarized: sessionSummaryState(record) === 'summarized',
          // 0.6.8：被 token 上限截断的总结——阶段已落库，但结尾那段没归纳。
          truncated: record.truncated === true,
          lastSummarizedAt: record.lastSummarizedAt,
          cursorSeq: Number.isFinite(record.cursorSeq) ? record.cursorSeq : -1,
          dirtyAt: record.dirtyAt ?? null,
          lastError: record.lastError,
          alive: liveIds === null ? null : liveIds.has(record.sessionId),
          archived: archived.has(record.sessionId),
        }))
      return {
        id: project.id,
        title: project.title,
        path: project.path,
        order: project.order,
        locked: project.locked === true,
        updatedAt: project.updatedAt,
        activeBranchId: project.activeBranchId ?? MAIN_BRANCH,
        // 0.6.0 R21：每条分支带上自己的计数（未解决/推断/下一步/候选），UI 角标与页脚都读这里，
        // 不再由前端遍历全项目求和——那样另一条分支的问题会串进当前分支的角标。
        branches: (project.branches ?? []).map((branch) => {
          const stats = branchStats(project, branch.id)
          return {
            ...branch,
            phaseCount: stats.phaseCount,
            sessionCount: Object.values(state.sessions).filter((record) => record.projectId === project.id && record.branchId === branch.id && record.hidden !== true).length,
            counts: {
              open: stats.open,
              openAll: stats.openAll,
              openInferred: stats.openInferred,
              nextSteps: stats.nextSteps,
              candidates: stats.candidates,
              artifacts: stats.artifacts,
              currentPhaseId: stats.currentPhaseId,
            },
          }
        }),
        branchStats: projectBranchStats(project),
        activeBranchStats: branchStats(project, project.activeBranchId ?? MAIN_BRANCH),
        sessions,
        suggestions: suggestionsFor(project),
        phases: project.phases
          .filter((phase) => phase.deletedAt === undefined || phase.deletedAt === null)
          .map((phase) => ({
            ...phaseBrief(phase, project.path),
            current: phase === branchPhases(project, phase.branchId ?? MAIN_BRANCH).slice(-1)[0],
          })),
        trash: project.phases
          .filter((phase) => phase.deletedAt !== undefined && phase.deletedAt !== null)
          .map((phase) => ({
            id: phase.id,
            title: phase.title,
            branchId: phase.branchId ?? MAIN_BRANCH,
            deletedAt: phase.deletedAt,
            summary: phase.summary,
            sessions: Array.isArray(phase.sessions) ? phase.sessions : [],
            problemCount: Array.isArray(phase.problems) ? phase.problems.length : 0,
            trashed: Array.isArray(phase.trashedArtifacts) ? phase.trashedArtifacts.map((item) => item.label) : [],
          })),
        consistency: (() => {
          const issues = consistencyIssues(project)
          return { ok: issues.length === 0, count: issues.length, issues: uslice(issues, 20) }
        })(),
      }
    })
    const summary = summaryReport()
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      projects,
      summary,
      evidence: evidenceReport(),
      migration: { available: snap.migration, source: snap.source },
      model: {
        // t26 ④：ready 以「真探活」为准；modelCache 只说明解析到了候选模型。
        ready: modelProbe?.ok === true,
        resolved: modelCache !== null,
        providerState: modelProbe === null ? (modelCache !== null ? 'unverified' : 'unknown') : modelProbe.ok ? 'ok' : 'unreachable',
        provider: modelProbe?.provider ?? modelCache?.provider ?? state.config.provider,
        model: modelProbe?.model ?? modelCache?.model ?? state.config.model,
        error: modelProbe?.error ?? modelError,
        probe: modelProbe,
        probeTtlMs: PROBE_TTL_MS,
      },
      config: { ...state.config },
      backfill: {
        ...state.backfill,
        // done 只表示「没有候选了」；是否真的全量汇总看 summary.coverage / gaps。
        done: state.backfill.state === 'done',
        candidates: summary.pending,
        complete: summary.pending === 0,
      },
      reproject: reprojectState(),
      summarizing: Object.values(state.sessions)
        .filter((record) => record.state === 'summarizing')
        .map((record) => record.sessionId),
      beacons: beacons.slice(-12),
      journalError: journalErrorForPanel(),
    }
  }

  // ------------------------------------------------- write-path guard (t26 ⑥)
  // 会改状态的路径：除 GET 外也接受 POST（语义正确），但必须同源。
  const MUTATING_PATHS = [
    '/api/config',
    '/api/backfill',
    '/api/summarize',
    '/api/migrate',
    '/api/model-probe',
    '/api/workspace-create',
    '/api/workspace-delete',
    '/api/session-create',
    '/api/session-prompt',
    '/api/session-steer',
    '/api/session-cancel',
    '/api/session-archive',
    '/api/session-record',
    '/api/branch/seed',
    '/api/branch/attach',
    '/api/branch/merge',
    '/api/branch/unmerge',
    '/api/branch/status',
    '/api/branch/delete',
    '/api/phase/create',
    '/api/phase/backfill-time',
    '/api/phase/rescan',
    '/api/phase/restore-revision',
    '/api/phase',
    '/api/artifact/prune',
    // 0.6.0 第三轮返工 R-15：`/api/artifact/open` 是唯一会让**操作系统**执行动作
    // （execFile('open') 拉起默认程序）的读接口，必须和写接口一样过同源门；
    // 上一版它不在这个列表里，于是任何跨站页面都能让本机打开一个文件。
    '/api/artifact/open',
    '/api/possibility/add',
    '/api/possibility/accept',
    '/api/possibility/undo',
    '/api/possibility/dismiss',
    '/api/problem',
    '/api/backup',
    '/api/backup/restore',
    '/api/journal/dismiss-error',
    '/api/reproject',
    '/api/project/delete',
    '/api/trash',
    '/api/trash/empty',
    '/api/consistency/fix',
  ]

  function isMutatingPath(pathname) {
    return MUTATING_PATHS.some((suffix) => pathname.endsWith(suffix))
  }

  /**
   * 同源校验：浏览器跨站请求一定带 Origin（或 Sec-Fetch-Site: cross-site），
   * 而本机 curl / CLI 不带这些头，所以「缺头」放行、「头不同源」拒绝。
   */
  function crossOriginReason(request) {
    const header = (name) => {
      try {
        return request.headers?.get?.(name) ?? null
      } catch {
        return null
      }
    }
    const site = String(header('sec-fetch-site') ?? '').toLowerCase()
    if (site === 'cross-site' || site === 'same-site') return `Sec-Fetch-Site: ${site}`
    const hostHeader = String(header('host') ?? '').toLowerCase()
    const hostName = hostHeader.split(':')[0]
    const hostPort = hostHeader.split(':')[1] ?? ''
    const sameHost = (name, port) => {
      const near = name === hostName || (hostName === 'localhost' && name === '127.0.0.1') || (hostName === '127.0.0.1' && name === 'localhost')
      return near && (port === '' || hostPort === '' || port === hostPort)
    }
    for (const name of ['origin', 'referer']) {
      const value = header(name)
      if (value === null || value === '') continue
      let parsed = null
      try {
        parsed = new URL(value)
      } catch {
        return `${name} 不是合法 URL：${uslice(value, 80)}`
      }
      const port = parsed.port === '' ? (parsed.protocol === 'https:' ? '443' : '80') : parsed.port
      if (!sameHost(parsed.hostname.toLowerCase(), port)) return `${name} 与宿主不同源：${parsed.origin}`
    }
    return null
  }

  // ------------------------------------------------------------------- routes

  ctx.effect(() => {
    const resource = async (request) => {
      const url = new URL(request.url, 'http://x')
      const pathname = url.pathname
      const q = url.searchParams
      const flag = (name) => q.get(name) === '1' || q.get(name) === 'true'
      // t26 ⑥：写操作必须同源；读操作保持 GET。
      const method = String(request.method ?? 'GET').toUpperCase()
      if (isMutatingPath(pathname)) {
        const rejected = method !== 'GET' && method !== 'POST' ? `method ${method} not allowed` : crossOriginReason(request)
        if (rejected !== null) {
          note('写操作被拒', { path: pathname, reason: rejected, method })
          return json({ ok: false, error: 'cross_origin_rejected', code: 'cross_origin_rejected', detail: rejected }, 403)
        }
      }
      try {
        if (pathname.endsWith('/api/health')) {
          let clientGraph = null
          try {
            const cm = ctx.get('clientModules')
            if (cm !== undefined && typeof cm.graph === 'function') {
              const graph = cm.graph()
              clientGraph = {
                entries: (graph?.entries ?? []).map((entry) => entry.id),
                ours: cm.clientPath('@pawsey0319/dsh-project-journal') ?? null,
              }
            }
          } catch (error) {
            clientGraph = { error: String(error?.message ?? error) }
          }
          const controller = ctx.get('sessionController')
          // t26 ④：health 里给一次真探活（60s 缓存、8s 超时、≤16 token）。
          const probe = await probeModel({ force: flag('probe') })
          const summary = summaryReport()
          return json({
            ok: true,
            route: routePath,
            version: 3,
            file: FILE,
            clientGraph,
            sessionController: typeof controller?.create === 'function' && typeof controller?.prompt === 'function',
            model: {
              ready: probe.ok === true,
              providerState: probe.providerState,
              provider: probe.provider,
              model: probe.model,
              latencyMs: probe.latencyMs,
              kind: probe.kind,
              error: probe.error,
              probeTtlMs: PROBE_TTL_MS,
            },
            summary: { total: summary.total, summarized: summary.summarized, never: summary.never, stale: summary.stale, skipped: summary.skipped, coverage: summary.coverage },
            evidence: evidenceReport().quoteCoverage,
          })
        }
        if (pathname.endsWith('/api/diagnostics')) {
          const records = Object.values(state.sessions)
          const stats = { new: 0, queued: 0, summarizing: 0, done: 0, error: 0, skipped: 0 }
          for (const record of records) {
            if (stats[record.state] === undefined) stats[record.state] = 0
            stats[record.state] += 1
          }
          const failures = records
            .filter((record) => record.state === 'error' || record.state === 'skipped')
            .sort((a, b) => String(b.lastSummarizedAt ?? '').localeCompare(String(a.lastSummarizedAt ?? '')))
            .slice(0, 10)
            .map((record) => ({ sessionId: record.sessionId, projectId: record.projectId, state: record.state, error: record.lastError, attempts: record.attempts }))
          let fileBytes = null
          try {
            fileBytes = statSync(FILE).size
          } catch {}
          let backups = null
          try {
            backups = readdirSync(BACKUP_DIR).filter((name) => name.endsWith('.json')).length
          } catch {}
          const workspace = workspaceRows()
          const routeErrors = beacons
            .filter((entry) => entry.message === '路由异常')
            .slice(-5)
            .map((entry) => ({ at: entry.at, ...(entry.detail ?? {}) }))
          return json({
            ok: true,
            route: routePath,
            version: 3,
            uptimeSec: Math.round(process.uptime()),
            file: FILE,
            fileBytes,
            backups,
            projects: Object.keys(state.projects).length,
            projectsTotal: Object.keys(state.projects).length,
            projectsVisible: visibleProjects().list.length,
            phases: Object.values(state.projects).reduce((sum, project) => sum + project.phases.length, 0),
            problems: Object.values(state.projects).reduce((sum, project) => sum + project.phases.reduce((n, phase) => n + phase.problems.length, 0), 0),
            sessions: records.length,
            sessionStates: stats,
            failures,
            routeErrors,
            corruptFiles: corruptBackups().map((entry) => ({ path: entry.path, bytes: entry.bytes, at: entry.at })),
            journalError: journalErrorForPanel(),
            queue: queue.length,
            timers: timers.size,
            workerRunning,
            backfill: state.backfill,
            reproject: reprojectState(),
            model: { ready: modelCache !== null, cached: modelCache, error: modelError },
            workspaceSource: workspace.migration === true ? 'live-domain' : 'file-fallback',
            beacons: beacons.slice(-8),
          })
        }
        if (pathname.endsWith('/api/export')) {
          const projectId = q.get('projectId') ?? ''
          const project = state.projects[projectId]
          if (project === undefined) return json({ ok: false, error: 'project-missing' }, 404)
          // 回收站里的阶段不是项目进展：导出时必须排除，否则编号错乱、正文混入已删内容。
          const livePhases = project.phases.filter((phase) => phase.deletedAt === undefined || phase.deletedAt === null)
          const deletedCount = project.phases.length - livePhases.length
          // J-01（t28）：导出/周报只把「有原话」的问题算未解决；无原话的单独一行给出数量。
          const openProps = livePhases.flatMap((phase) => (phase.problems ?? []).filter((problem) => problem.status === 'open'))
          const openEvidenced = openProps.filter((problem) => problemConfidence(problem) === 'evidenced').length
          const openInferred = openProps.length - openEvidenced
          // O-1（t30）：推测条目要能按「未解决/已解决」对账。头部原来只数 open 的推测（N 条），
          // 正文却给所有推测量打同一个 `[推测]`（含已解决的 M-N 条），看起来像一堆待处理事项。
          // 现在正文分两态标注，头部同时给「未解决 N / 共 M」，两者可直接相加核对。
          const inferredAll = livePhases.flatMap((phase) => (phase.problems ?? [])).filter((problem) => problemConfidence(problem) === 'inferred')
          const inferredSolved = inferredAll.length - openInferred
          const deletedNote = deletedCount > 0 ? `（另有 ${deletedCount} 个回收站阶段未导出）` : ''
          const inferredNote = inferredAll.length > 0 ? ` · 推测 ${openInferred} 条未解决 / 共 ${inferredAll.length} 条（无原话，不计入未解决；其中已解决 ${inferredSolved} 条）` : ''
          const lines = [`# ${project.title} · 项目进展`, '', `> 导出时间 ${new Date().toISOString()} · 阶段 ${livePhases.length}${deletedNote} · 未解决问题 ${openEvidenced}${inferredNote}`, '']
          const branches = Array.isArray(project.branches) && project.branches.length > 0 ? project.branches : [{ id: 'main', title: '主线', status: 'active' }]
          for (const branch of branches) {
            const phases = livePhases.filter((phase) => (phase.branchId ?? MAIN_BRANCH) === branch.id).sort((left, right) => left.seq - right.seq)
            if (phases.length === 0) continue
            lines.push(`## ${branch.title ?? branch.id}${branch.status === 'active' ? '' : `（${branch.status === 'merged' ? '已合并' : '已放弃'}）`}`, '')
            let index = 0
            for (const phase of phases) {
              index += 1
              lines.push(`### ${index}. ${phase.title}${phase.status === 'done' ? '' : phase.status === 'active' ? '（进行中）' : '（计划中）'}`)
              // 作者行紧随标题：与面板 PhaseCard 的作者行同一口径（t6 F8）。
              lines.push('', summaryMetaLine(phase))
              // 0.6.0 R17：每个阶段都要有可读开始/结束时间，缺失也要写清楚缺什么。
              lines.push(phaseTimeLine(phase))
              if (typeof phase.summary === 'string' && phase.summary !== '') lines.push('', phase.summary)
              const steps = Array.isArray(phase.nextSteps) ? phase.nextSteps : []
              if (steps.length > 0) lines.push('', '还要做：', ...steps.map((step) => `- ${step}`))
              if (Array.isArray(phase.problems) && phase.problems.length > 0) {
                lines.push('', '问题与处理：')
                for (const problem of phase.problems) {
                  const quote = typeof problem.quote === 'string' && problem.quote !== '' ? `「${problem.quote}」` : ''
                  const resolution = typeof problem.resolution === 'string' && problem.resolution !== '' ? ` → ${problem.resolution}` : ''
                  // 无原话的标「推测」，并保留解决状态：`[推测·未解决]` / `[推测·已解决]`。
                  // 已解决的推测不能再显示成待处理，否则与头部「推测 N 条未解决」对不上账。
                  const inferred = problemConfidence(problem) === 'inferred'
                  const open = problem.status === 'open'
                  const tag = inferred ? (open ? '推测·未解决' : '推测·已解决') : open ? '未解决' : '已解决'
                  lines.push(`- [${tag}] ${problem.statement}${quote}${resolution}`)
                }
              }
              if (Array.isArray(phase.artifacts) && phase.artifacts.length > 0) lines.push('', `产物：${phase.artifacts.join('、')}`)
              lines.push('')
            }
          }
          // 同一文件内可对账：正文三态标签数量与头部数字必须相等。
          lines.push('---', '', `统计：未解决问题 ${openEvidenced}（有原话）；推测 ${inferredAll.length} 条 = 未解决 ${openInferred} + 已解决 ${inferredSolved}；正文标签 [未解决]×${openEvidenced} / [推测·未解决]×${openInferred} / [推测·已解决]×${inferredSolved}`)
          return new Response(lines.join('\n') + '\n', { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' } })
        }
        if (pathname.endsWith('/api/beacon')) {
          note(`client:${q.get('e') ?? ''}`, q.get('d') ?? null)
          return json({ ok: true })
        }
        if (pathname.endsWith('/api/state')) {
          if (state.backfill.state === 'running') worker()
          else void syncNow()
          // 探活 60s 内复用；没有结果时后台补一次，本次响应先如实给 providerState=unknown。
          if (flag('probe')) await probeModel({ force: true })
          else if (modelProbe === null) void probeModel()
          const body = buildState()
          const etag = stateEtag(body)
          let ifNoneMatch = null
          try {
            ifNoneMatch = request.headers?.get?.('if-none-match') ?? null
          } catch {}
          // 内容没变就回 304（无 body）：客户端只更新「最后检查时间」，不再重渲染整棵树。
          if (etagMatches(ifNoneMatch, etag)) {
            note('state-not-modified')
            return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-store' } })
          }
          return json(body, 200, { etag })
        }
        if (pathname.endsWith('/api/model-probe')) {
          modelCache = null
          const probe = await probeModel({ force: true })
          return json({ ok: probe.ok === true, model: probe, resolved: modelCache, error: probe.error })
        }
        if (pathname.endsWith('/api/config')) {
          const ignored = []
          for (const key of ['provider', 'model', 'auto', 'idleDelayMs', 'minNewEvents', 'maxInputChars', 'maxPhaseContext', 'throttleMs']) {
            const value = q.get(key)
            if (value === null) continue
            if (key === 'auto') state.config.auto = value === '1' || value === 'true'
            else if (NUMERIC_BOUNDS[key] !== undefined) {
              const num = Number(value)
              const bounds = NUMERIC_BOUNDS[key]
              if (Number.isFinite(num) && num >= bounds[0] && num <= bounds[1]) state.config[key] = Math.round(num)
              else ignored.push(key)
            } else state.config[key] = value
          }
          modelCache = null
          modelError = null
          if (state.config.auto === true && state.backfill.state !== 'done') state.backfill.state = 'running'
          saveJournal(state)
          if (state.config.auto === true) worker()
          return json({ ok: true, config: state.config, ignored })
        }
        if (pathname.endsWith('/api/backfill')) {
          const action = q.get('action')
          if (action === 'start') state.backfill = { state: 'running', projectId: null, processed: state.backfill.processed, total: state.backfill.total, startedAt: state.backfill.startedAt ?? new Date().toISOString() }
          else if (action === 'pause') state.backfill.state = 'paused'
          else if (action === 'reset') {
            for (const record of Object.values(state.sessions)) {
              record.cursorSeq = -1
              record.state = 'new'
              record.attempts = 0
            }
            state.backfill = { state: 'running', projectId: null, processed: 0, total: 0, startedAt: new Date().toISOString() }
          }
          else return json({ error: 'unknown-action' }, 400)
          saveJournal(state)
          worker()
          return json({ ok: true, backfill: state.backfill })
        }
        if (pathname.endsWith('/api/summarize')) {
          const sessionId = q.get('sessionId')
          const record = state.sessions[sessionId]
          if (record === undefined) return json({ error: 'session-missing' }, 404)
          // retry=1 只对真失败（state==='error'）生效：清重试计数与错误，不动事件游标，
          // 否则重试会跳过它上次没读到的对话（§14 Q5）。
          if (flag('retry')) {
            if (record.state !== 'error') return json({ error: 'not-retryable', state: record.state }, 400)
            record.attempts = 0
            record.lastError = null
          }
          if (flag('force')) record.attempts = 0
          record.state = 'queued'
          if (!queued.has(record.sessionId)) {
            queued.add(record.sessionId)
            queue.push(record.sessionId)
          }
          worker()
          return json({ ok: true, sessionId, retry: flag('retry') })
        }
        if (pathname.endsWith('/api/migrate')) {
          const sessionId = q.get('sessionId')
          const targetProjectId = q.get('targetProjectId')
          if (sessionId === null || targetProjectId === null) return json({ error: 'bad-request' }, 400)
          if (q.get('dryRun') === '1') return json(planMigration(sessionId, targetProjectId))
          const result = migrateSession(sessionId, targetProjectId)
          return json(result, result.error === undefined ? 200 : 400)
        }
        if (pathname.endsWith('/api/workspace-create')) {
          // 维护用：把某个目录登记为项目（等价于在侧边栏新建项目）。必须显式 confirm=1。
          if (q.get('confirm') !== '1') return json({ error: 'need-confirm' }, 400)
          const controller = ctx.get('workspaceController')
          if (controller === undefined) return json({ error: 'workspace-controller-unavailable' }, 503)
          const path = String(q.get('path') ?? '')
          if (path === '' || !existsSync(path)) return json({ error: 'bad-path' }, 400)
          const result = await controller.create({ path })
          syncNow(true)
          return json({ ok: true, workspace: result?.workspace ?? null, created: result?.created === true })
        }
        if (pathname.endsWith('/api/workspace-delete')) {
          // 维护用：移除项目登记（保留文件与会话）。必须显式 confirm=1。
          if (q.get('confirm') !== '1') return json({ error: 'need-confirm' }, 400)
          const controller = ctx.get('workspaceController')
          if (controller === undefined) return json({ error: 'workspace-controller-unavailable' }, 503)
          const workspaceId = String(q.get('workspaceId') ?? '')
          if (workspaceId === '') return json({ error: 'bad-request' }, 400)
          const result = await controller.delete({ workspaceId })
          syncNow(true)
          return json({ ok: true, deleted: result?.deleted === true })
        }
        if (pathname.endsWith('/api/session-create')) {
          // 维护用：在指定目录新建一个会话并可立刻发第一条消息。必须显式 confirm=1。
          if (q.get('confirm') !== '1') return json({ error: 'need-confirm' }, 400)
          const controller = ctx.get('sessionController')
          if (controller === undefined) return json({ error: 'session-controller-unavailable' }, 503)
          const cwd = String(q.get('cwd') ?? '')
          const workspaceId = q.get('workspaceId')
          if (workspaceId === null && (cwd === '' || !existsSync(cwd))) return json({ error: 'bad-cwd' }, 400)
          const created = workspaceId !== null
            ? await controller.create({ workspaceId })
            : await controller.create({ cwd })
          const sessionId = created?.sessionId ?? null
          const text = String(q.get('prompt') ?? '').trim()
          if (sessionId !== null && text !== '') {
            await controller.prompt(
              { requestId: crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] },
              AbortSignal.timeout(30000),
            )
          }
          return json({ ok: true, sessionId })
        }
        if (pathname.endsWith('/api/session-prompt')) {
          const controller = ctx.get('sessionController')
          const sessionId = q.get('sessionId') ?? ''
          const text = q.get('text') ?? ''
          if (controller === undefined || sessionId === '' || text === '') return json({ error: 'bad-request' }, 400)
          try {
            const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(30000) : new AbortController().signal
            await controller.prompt({ requestId: globalThis.crypto?.randomUUID?.() ?? newId('req'), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
            return json({ ok: true })
          } catch (error) {
            return json({ error: 'prompt-failed', detail: String(error?.message ?? error) }, 400)
          }
        }
        if (pathname.endsWith('/api/session-steer')) {
          const result = await steerPhase(q.get('projectId') ?? '', q.get('phaseId') ?? '', q.get('sessionId'), q.get('confirm') === '1')
          return json(result.body, result.status)
        }
        if (pathname.endsWith('/api/session-cancel')) {
          const sessionId = q.get('sessionId')
          const controller = ctx.get('sessionController')
          if (sessionId === null || controller === undefined) return json({ error: 'bad-request' }, 400)
          try {
            await controller.cancel({ sessionId })
            return json({ ok: true })
          } catch (error) {
            return json({ error: 'cancel-failed', detail: String(error?.message ?? error) }, 400)
          }
        }
        if (pathname.endsWith('/api/session-archive')) {
          const sessionId = q.get('sessionId')
          const controller = ctx.get('workspaceController')
          if (sessionId === null || controller === undefined) return json({ error: 'bad-request' }, 400)
          try {
            const result = await controller.archiveSession({ sessionId, stopActivity: true })
            return json({ ok: true, archived: result.archivedSessionIds.length })
          } catch (error) {
            return json({ error: 'archive-failed', detail: String(error?.message ?? error) }, 400)
          }
        }
        if (pathname.endsWith('/api/session-record')) {
          const sessionId = q.get('sessionId')
          if (sessionId === null) return json({ error: 'bad-request' }, 400)
          if (q.get('action') !== 'delete') return json({ error: 'bad-action' }, 400)
          if (state.sessions[sessionId] === undefined) return json({ error: 'record-missing' }, 404)
          delete state.sessions[sessionId]
          saveJournal(state)
          return json({ ok: true, sessionId })
        }
        if (pathname.endsWith('/api/session-live')) {
          const sessionId = q.get('sessionId')
          if (sessionId === null) return json({ error: 'bad-request' }, 400)
          const set = await refreshLiveIds(true)
          return json({
            ok: true,
            sessionId,
            known: state.sessions[sessionId] !== undefined,
            alive: set === null ? null : set.has(sessionId),
            archived: archivedSessions().has(sessionId),
          })
        }
        if (pathname.endsWith('/api/session-debug')) {
          const sessionId = q.get('sessionId')
          if (sessionId === null) return json({ error: 'bad-request' }, 400)
          const snapshot = await ctx.sessionQuery.readSession(sessionId)
          const users = snapshot.events.filter((event) => event.type === 'user/message')
          return json({
            ok: true,
            events: snapshot.events.length,
            turns: snapshot.events.filter((event) => event.type === 'turn/end').length,
            firstUser: users[0] === undefined ? null : uslice(contentText(users[0].data?.content), 160),
            lastUser: users.length === 0 ? null : uslice(contentText(users[users.length - 1].data?.content), 160),
          })
        }
        if (pathname.endsWith('/api/branch/seed')) {
          const project = state.projects[q.get('projectId')]
          const phase = project?.phases?.find((item) => item.id === q.get('phaseId'))
          if (project === undefined || phase === undefined) return json({ error: 'phase-missing' }, 404)
          let context = null
          if (project.locked !== true) {
            try {
              context = await resolvePhaseSource(project, phase)
            } catch {}
          }
          return json({
            ok: true,
            title: (() => {
              const base = String(phase.title ?? '').replace(/^重做 · /, '')
              return uslice((phase.redoOf === null || phase.redoOf === undefined ? `重做 · ${base}` : `重做² · ${base}`), 40)
            })(),
            fromSeq: phase.seq,
            prompt: buildSeed(project, phase),
            context,
          })
        }
        if (pathname.endsWith('/api/branch/attach')) {
          const result = attachSessionToBranch(q.get('projectId'), q.get('branchId'), q.get('sessionId'), flag('move'))
          return json(result, result.error === undefined ? 200 : 400)
        }
        if (pathname.endsWith('/api/branch/merge')) {
          const result = mergeBranch(q.get('projectId'), q.get('branchId'))
          return json(result, result.error === undefined ? 200 : 400)
        }
        if (pathname.endsWith('/api/branch/unmerge')) {
          const result = unmergeBranch(q.get('projectId'), q.get('branchId'))
          return json(result, result.error === undefined ? 200 : 400)
        }
        if (pathname.endsWith('/api/phase/create')) {
          const result = createPhase(q.get('projectId'), q.get('title'), q.get('summary'), q.get('branchId'), q.get('impact'))
          // 0.6.0 第三轮返工 R-13：`branch-missing` / `project-missing` 是「找不到」，按 404 回；
          // 参数本身不合法（bad-impact）仍是 400。状态码由 createPhase 自己给，路由不再一刀切。
          const status = result.error === undefined ? 200 : (result.status ?? 400)
          return json(result, status)
        }
        if (pathname.endsWith('/api/phase/backfill-time')) {
          // 0.6.0 R17：历史阶段缺时间时，用「会话事件时间 / 末次归纳时间」补。
          // 默认只预览（只读），confirm=1 才写入；写前先备份 journal。
          const project = state.projects[q.get('projectId') ?? '']
          if (project === undefined) return json({ ok: false, error: 'project-missing' }, 404)
          const phase = (project.phases ?? []).find((item) => item.id === (q.get('phaseId') ?? ''))
          if (phase === undefined) return json({ ok: false, error: 'phase-missing' }, 404)
          const current = phaseTimeMeta(phase)
          // 0.6.1 R17g：历史数据里有一批「结束早于开始」的阶段（真实库里 13 条）。这种数据
          // 两个字段都**有值但都不可信**，不能再用「缺才补」的规则跳过——否则界面只能永远
          // 显示一条倒挂时间。这里把倒挂当成「两边都要重填」，并在下面放宽区间过滤。
          const repairBoth = current.inverted === true
          const sessionIds = []
          for (const id of Array.isArray(phase.sessions) ? phase.sessions : []) if (typeof id === 'string' && id !== '') sessionIds.push(id)
          if (typeof phase.sourceSessionId === 'string' && phase.sourceSessionId !== '') sessionIds.unshift(phase.sourceSessionId)
          // 只有「一个阶段明确对应一个会话」才敢用会话时间，一对多宁可留缺失。
          const soleSession = new Set(sessionIds).size === 1 ? sessionIds[0] : null
          // 0.6.0 第三轮返工 R-14：同一个会话里可能有好几个阶段。上一版直接把**整个会话**的
          // 最早/最晚事件时间盖到这一阶段上，于是后面的阶段会把更早阶段的时间抢走，
          // 甚至写出「结束早于开始」。这里改成三条规则：
          //   1) 只把「这个会话唯一属于它」的其它阶段当作竞争区间（多会话阶段的归属本来就不清，不拿来挡）；
          //   2) 落在竞争区间里的事件一律不算本阶段的；本阶段已知边界时再按边界裁剪；
          //   3) 竞争阶段的开始时间未知 → 无法断定最早的事件属于谁，就不填开始；结束同理。
          //      两头都判断不了就不给候选，只说明原因——不猜。
          const attributable = []
          for (const item of Array.isArray(project.phases) ? project.phases : []) {
            if (item === phase || item.id === phase.id) continue
            if (item.deletedAt !== undefined && item.deletedAt !== null) continue
            if (soleSession === null) continue
            const owned = []
            for (const id of Array.isArray(item.sessions) ? item.sessions : []) if (typeof id === 'string' && id !== '') owned.push(id)
            if (typeof item.sourceSessionId === 'string' && item.sourceSessionId !== '') owned.unshift(item.sourceSessionId)
            if (new Set(owned).size !== 1 || owned[0] !== soleSession) continue
            const meta = phaseTimeMeta(item)
            attributable.push({ id: item.id, start: meta.startedAt, end: meta.endedAt })
          }
          const otherSpans = attributable.filter((span) => span.start !== null || span.end !== null)
          const inOtherSpan = (time) => otherSpans.some((span) => (span.start === null || time >= span.start) && (span.end === null || time <= span.end))
          // 同一个会话里还有阶段「开始时间未知」→ 最早的事件可能是它的，不能拿来当本阶段的开始。
          const blocksStart = attributable.some((span) => span.start === null)
          const blocksEnd = attributable.some((span) => span.end === null)
          let eventFirst = null
          let eventLast = null
          let excluded = 0
          if (soleSession !== null) {
            try {
              const snapshot = await ctx.sessionQuery.readSession(soleSession)
              for (const event of Array.isArray(snapshot?.events) ? snapshot.events : []) {
                const time = normalizeTimestamp(event?.time)
                if (time === null) continue
                // R17g 修复模式：倒挂的旧值不能当作区间边界（否则整段历史事件都被排除，等于修不了）。
                if (repairBoth !== true) {
                  if (current.startedAt !== null && time < current.startedAt) {
                    excluded += 1
                    continue
                  }
                  if (current.endedAt !== null && time > current.endedAt) {
                    excluded += 1
                    continue
                  }
                }
                if (inOtherSpan(time)) {
                  excluded += 1
                  continue
                }
                if (eventFirst === null || time < eventFirst) eventFirst = time
                if (eventLast === null || time > eventLast) eventLast = time
              }
            } catch {}
          }
          const summarizedAt = soleSession === null ? null : normalizeTimestamp(state.sessions[soleSession]?.lastSummarizedAt)
          const multiPhase = attributable.length > 0
          const candidates = []
          if ((current.startedAt === null || repairBoth === true) && !blocksStart && eventFirst !== null) {
            candidates.push({
              field: 'startedAt',
              value: new Date(eventFirst).toISOString(),
              source: 'event',
              evidence: multiPhase ? `会话 ${soleSession} 里不属于其它阶段的最早事件（参照 ${otherSpans.length} 个已知区间）` : `会话 ${soleSession} 最早事件时间`,
            })
          }
          if ((current.endedAt === null || repairBoth === true) && !blocksEnd) {
            const startCandidate = candidates.find((item) => item.field === 'startedAt')
            // 修复模式：旧的 startedAt 已不可信，区间下界只能用这一轮新算出来的候选。
            const floor = repairBoth === true
              ? (startCandidate !== undefined ? normalizeTimestamp(startCandidate.value) : null)
              : (current.startedAt ?? (startCandidate !== undefined ? normalizeTimestamp(startCandidate.value) : null))
            const hasLast = eventLast !== null
            if (hasLast && (floor === null || eventLast >= floor)) {
              // 已有开始时间时，结束时间绝不能早于它——宁可留缺失，也不写出一条倒流的时间。
              candidates.push({
                field: 'endedAt',
                value: new Date(eventLast).toISOString(),
                source: 'event',
                evidence: multiPhase ? `会话 ${soleSession} 里不属于其它阶段的最晚事件（参照 ${otherSpans.length} 个已知区间）` : `会话 ${soleSession} 最晚事件时间`,
              })
            } else if (!hasLast && summarizedAt !== null && (floor === null || summarizedAt >= floor)) {
              candidates.push({ field: 'endedAt', value: new Date(summarizedAt).toISOString(), source: 'session-lastSummarized', evidence: `会话 ${soleSession} 末次归纳时间` })
            }
          }
          // 冲突哨兵：万一两侧都给了却又倒流，就地撤销这两个候选（宁缺勿错）。
          const startCandidate = candidates.find((item) => item.field === 'startedAt')
          const endCandidate = candidates.find((item) => item.field === 'endedAt')
          if (startCandidate !== undefined && endCandidate !== undefined) {
            const startAt = normalizeTimestamp(startCandidate.value)
            const endAt = normalizeTimestamp(endCandidate.value)
            if (startAt !== null && endAt !== null && endAt < startAt) {
              candidates.length = 0
            }
          }
          // 0.6.0 返工 R-4：reason 必须跟 candidates 一致。上一版先算一遍「缺哪半边」，
          // 于是在有候选的 dry-run 里也会吐出「会话里没有可用时间」，和返回的 candidates 自相矛盾。
          const describeCandidate = (candidate) => `${candidate.field === 'startedAt' ? '开始时间' : '结束时间'}（${candidate.source === 'event' ? '会话事件' : '末次归纳'}）`
          // 0.6.1 R17g：倒挂的阶段两个字段都有值，却正是最该修的那种。上一版直接落进
          // 「已有完整时间」分支，用户点了「按会话补齐时间」却被告知不需要补——自相矛盾。
          const inverted = current.inverted === true
          const reason = candidates.length > 0
            ? `可回填 ${candidates.length} 项：${candidates.map(describeCandidate).join('、')}`
            : inverted
              ? (soleSession === null
                  ? (sessionIds.length === 0
                      ? '时间倒挂（结束早于开始），但这个阶段没有关联会话，无法按会话补齐；请手动改时间'
                      : '时间倒挂（结束早于开始），但阶段关联了多个会话，无法一一对应，不倒推；请先明确归属或手动改时间')
                  : '时间倒挂（结束早于开始），但会话里没有能唯一定位本阶段的事件，不猜')
              : (current.startedAt !== null && current.endedAt !== null
                  ? '已有完整时间'
                  : (soleSession === null
                      ? (sessionIds.length === 0 ? '阶段没有关联会话，无法回填' : '阶段关联了多个会话，无法一一对应，不回填')
                      : (blocksStart || blocksEnd
                          ? `会话 ${soleSession} 里还有 ${attributable.length} 个阶段没有完整时间，分不清最早/最晚的事件属于谁，不猜`
                          : (excluded > 0
                              ? `会话 ${soleSession} 里的事件都落在其它阶段的时间区间内（排除 ${excluded} 条），本阶段无法唯一确定，不猜`
                              : '会话里没有可用时间'))))
          if (q.get('confirm') !== '1') {
            return json({ ok: true, dry: true, projectId: project.id, phaseId: phase.id, timeMeta: current, soleSession, candidates, reason })
          }
          if (candidates.length === 0) {
            return json({ ok: true, dry: false, written: 0, projectId: project.id, phaseId: phase.id, timeMeta: current, soleSession, candidates, reason })
          }
          let backup = null
          try {
            backup = backupJournal('backfill-time')
          } catch (error) {
            return json({ ok: false, error: 'backup-failed', detail: String(error?.message ?? error) }, 500)
          }
          if (typeof backup !== 'string' || backup === '') return json({ ok: false, error: 'backup-failed' }, 500)
          const applied = []
          for (const candidate of candidates) {
            if (candidate.field === 'startedAt') phase.startedAt = candidate.value
            else if (candidate.field === 'endedAt') phase.endedAt = candidate.value
            applied.push(candidate)
          }
          const merged = phaseTimeMeta(phase)
          phase.timeMeta = {
            v: 1,
            startedSource: applied.some((item) => item.field === 'startedAt') ? 'event' : merged.startedSource,
            endedSource: applied.some((item) => item.field === 'endedAt')
              ? (applied.find((item) => item.field === 'endedAt').source === 'event' ? 'event' : 'session-lastSummarized')
              : merged.endedSource,
            filledAt: new Date().toISOString(),
          }
          resequence(project)
          project.updatedAt = new Date().toISOString()
          saveJournal(state)
          note('阶段时间已回填', { projectId: project.id, phaseId: phase.id, fields: applied.map((item) => item.field), backup: basename(backup) })
          return json({
            ok: true,
            dry: false,
            written: applied.length,
            projectId: project.id,
            phaseId: phase.id,
            timeMeta: phaseTimeMeta(phase),
            candidates: applied,
            backup: basename(backup),
          })
        }
        // ---- 0.6.0 R20：可能性（候选信息） ----
        // 三个动作都走同一个 GET 前缀，靠 action 区分：
        //   list（默认只读）/ draft（写一条草稿并返回 diff）/ accept（二次确认后真的迁回主线）。
        // 写动作一律先 backupJournal，且 accept 是幂等的（重复点不会写两遍）。
        if (pathname.endsWith('/api/possibility/list')) {
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ ok: false, error: 'project-missing' }, 404)
          const branchId = q.get('branchId') ?? ''
          const rows = []
          for (const phase of branchPhases(project, branchId === '' ? (project.activeBranchId ?? MAIN_BRANCH) : branchId)) {
            for (const item of phasePossibilities(phase)) {
              rows.push({ ...item, phaseId: phase.id, phaseTitle: phase.title, phaseSeq: phase.seq })
            }
          }
          rows.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
          return json({ ok: true, projectId: project.id, branchId, possibilities: rows })
        }
        if (pathname.endsWith('/api/possibility/add')) {
          // 0.6.0 返工 R-1：这里是唯一的手工入口，校验必须在写之前做完。
          //   - 超 500 字一律 400（不再静默截断：用户以为存了全文、实际只留了半截）；
          //   - source 只认 user / model 两个既定取值，其它一律 400（不再把 model/evil 悄悄改写成 user）。
          // 模型来源的候选只由归纳（applySummary）写入，不走这条路由，所以缺省仍是 user。
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ ok: false, error: 'project-missing' }, 404)
          const phase = (project.phases ?? []).find((item) => item.id === q.get('phaseId'))
          if (phase === undefined) return json({ ok: false, error: 'phase-missing' }, 404)
          const text = String(q.get('text') ?? '').trim()
          if (text === '') return json({ ok: false, error: 'empty-text' }, 400)
          const rawSource = q.get('source')
          const source = rawSource === null || rawSource === '' ? 'user' : rawSource
          if (source !== 'user' && source !== 'model') {
            return json({ ok: false, error: 'bad-source', detail: 'source 只能是 user 或 model', source: uslice(source, 40) }, 400)
          }
          const length = possibilityTextLength(text)
          if (length > MAX_POSSIBILITY_TEXT) {
            return json({ ok: false, error: 'text-too-long', detail: `每条候选最多 ${MAX_POSSIBILITY_TEXT} 字，这条有 ${length} 字`, max: MAX_POSSIBILITY_TEXT, length }, 400)
          }
          const result = addPossibilities(state, project, phase, [{ text }], {
            source,
            sessionId: source === 'model' ? String(q.get('sessionId') ?? '') : '',
            branchId: phase.branchId ?? MAIN_BRANCH,
          })
          if (result.added === 0) {
            // 0.6.1 R-1b：把「为什么没写进去」如实说出来，别一律报 duplicate-or-invalid。
            const skipped = result.skipped ?? { duplicate: 0, invalid: 0, missingSession: 0 }
            if (skipped.missingSession > 0) {
              return json({ ok: false, error: 'missing-session', detail: 'model 来源的候选必须带 sessionId（它要记录出处）', source }, 400)
            }
            if (skipped.duplicate > 0) {
              return json({ ok: false, error: 'duplicate', detail: '这个阶段里已经有一条同样的候选（内容完全相同）', source }, 400)
            }
            return json({ ok: false, error: 'invalid-possibility', detail: `候选内容不合法（不能为空，且最多 ${MAX_POSSIBILITY_TEXT} 字）`, source }, 400)
          }
          saveJournal(state)
          return json({ ok: true, added: result.added, archived: result.archived, source })
        }
        if (pathname.endsWith('/api/possibility/accept')) {
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ ok: false, error: 'project-missing' }, 404)
          const phase = (project.phases ?? []).find((item) => item.id === q.get('phaseId'))
          if (phase === undefined) return json({ ok: false, error: 'phase-missing' }, 404)
          const list = phasePossibilities(phase)
          const item = list.find((row) => row.id === q.get('possibilityId'))
          if (item === undefined) return json({ ok: false, error: 'possibility-missing' }, 404)
          const target = q.get('target') ?? 'draft'
          if (target !== 'summary' && target !== 'problem' && target !== 'nextStep' && target !== 'draft') {
            return json({ ok: false, error: 'bad-target', detail: 'target 只能是 summary / problem / nextStep / draft' }, 400)
          }
          // 幂等：已经是 accepted 的直接回放上次的审计结论，不重复写内容。
          if (item.status === 'accepted') {
            return json({ ok: true, noop: true, possibility: item, audit: item.accept ?? null })
          }
          if (target === 'draft') {
            return json({
              ok: true,
              dry: true,
              target,
              text: item.text,
              preview: {
                summary: item.text,
                problem: { statement: item.text, quote: '', resolution: '', status: 'open' },
                nextStep: item.text,
              },
            })
          }
          if (q.get('confirm') !== '1') {
            return json({ ok: false, error: 'confirm-required', detail: '迁回主线会改阶段内容，需要 confirm=1 二次确认' }, 400)
          }
          const backup = backupJournal('possibility')
          if (backup === null) return json({ ok: false, error: 'backup-failed' }, 500)
          const now = new Date().toISOString()
          const before = {
            title: phase.title,
            summary: phase.summary,
            status: phase.status,
            nextSteps: Array.isArray(phase.nextSteps) ? [...phase.nextSteps] : [],
            problems: Array.isArray(phase.problems) ? phase.problems.map((row) => row.id) : [],
          }
          if (target === 'summary') {
            phase.summary = uslice(item.text, 900)
          } else if (target === 'problem') {
            phase.problems = Array.isArray(phase.problems) ? phase.problems : []
            phase.problems.push({
              id: newId('pb'),
              statement: uslice(item.text, 600),
              quote: '',
              confidence: 'inferred',
              resolution: '',
              status: 'open',
              at: now,
              sessionId: item.sourceSessionId ?? '',
              manual: true,
              fromPossibility: item.id,
            })
          } else {
            phase.nextSteps = Array.isArray(phase.nextSteps) ? phase.nextSteps : []
            if (!phase.nextSteps.includes(item.text)) phase.nextSteps.push(uslice(item.text, 120))
            phase.nextSteps = phase.nextSteps.slice(0, 6)
          }
          phase.manual = true
          phase.revisions = Array.isArray(phase.revisions) ? phase.revisions : []
          phase.revisions.push({ at: now, by: 'user', before, after: { title: phase.title, summary: phase.summary, status: phase.status, nextSteps: [...phase.nextSteps] } })
          if (phase.revisions.length > 20) phase.revisions = phase.revisions.slice(-20)
          phase.summaryMeta = { v: 1, by: 'user', at: now, model: null, provider: null, sessionId: null, seq: null, restoredFrom: null }
          item.status = 'accepted'
          // 审计 + 可撤销：把改之前的样子一起记下来，撤销时按它回滚（验收 E20-2 的「可撤销」）。
          // 0.6.0 第三轮返工 R-12：还要记下**写完之后的快照**（after）。撤销时拿它比对当前值，
          // 才能分辨「迁回之后用户又手改过」——只记 before 的话，撤销会把那期间的编辑一起抹掉。
          item.accept = {
            at: now,
            target,
            sourceCandidate: item.text,
            backup,
            before: { summary: before.summary, nextSteps: before.nextSteps, problemIds: before.problems },
            after: { summary: phase.summary, nextSteps: Array.isArray(phase.nextSteps) ? [...phase.nextSteps] : [] },
          }
          project.updatedAt = now
          saveJournal(state)
          note('可能性已迁回主线', { projectId: project.id, phaseId: phase.id, target })
          return json({ ok: true, dry: false, target, possibility: item, audit: item.accept })
        }
        if (pathname.endsWith('/api/possibility/undo')) {
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ ok: false, error: 'project-missing' }, 404)
          const phase = (project.phases ?? []).find((item) => item.id === q.get('phaseId'))
          if (phase === undefined) return json({ ok: false, error: 'phase-missing' }, 404)
          const item = phasePossibilities(phase).find((row) => row.id === q.get('possibilityId'))
          if (item === undefined) return json({ ok: false, error: 'possibility-missing' }, 404)
          if (item.status !== 'accepted' || item.accept === undefined || item.accept === null) {
            return json({ ok: false, error: 'not-accepted', detail: '这条候选还没迁回主线，没有可撤销的内容' }, 400)
          }
          const accepted = item.accept
          // 0.6.0 第三轮返工 R-12：撤销前先看「迁回之后有没有人又改过」。
          // 上一版无条件按 before 覆盖，于是用户 accept 后又手改的摘要/下一步会被一起抹掉，
          // 而且没有任何提示。这里比对 accept 写完之后留下的 after 快照：
          //   当前值 === after   → 还是迁回时的样子，可以安全撤销；
          //   当前值 !== after   → 期间有编辑，默认 409 拒绝，只有 confirm=1 才强制回滚（并回传快照以备追溯）。
          const afterSnapshot = accepted.after ?? null
          const currentSummary = typeof phase.summary === 'string' ? phase.summary : ''
          const currentNextSteps = Array.isArray(phase.nextSteps) ? [...phase.nextSteps] : []
          const summaryEdited = accepted.target === 'summary' && afterSnapshot !== null && currentSummary !== (afterSnapshot.summary ?? '')
          const nextStepsEdited = accepted.target === 'nextStep' && afterSnapshot !== null
            && JSON.stringify(currentNextSteps) !== JSON.stringify(Array.isArray(afterSnapshot.nextSteps) ? afterSnapshot.nextSteps : [])
          if ((summaryEdited || nextStepsEdited) && q.get('confirm') !== '1') {
            return json({
              ok: false,
              error: 'edited-since-accept',
              detail: '迁回之后你又改过这一段，直接撤销会把这些修改一起丢掉；确认要回滚再点一次「强制撤销」。',
              target: accepted.target,
              current: { summary: currentSummary, nextSteps: currentNextSteps },
              accepted: afterSnapshot,
            }, 409)
          }
          // 回滚前的现场快照：无论强制与否都回传，方便用户/排障时对照到底丢了什么。
          const rollbackSnapshot = {
            summary: currentSummary,
            nextSteps: currentNextSteps,
            acceptedSummary: afterSnapshot?.summary ?? null,
            acceptedNextSteps: Array.isArray(afterSnapshot?.nextSteps) ? [...afterSnapshot.nextSteps] : null,
            edited: summaryEdited === true || nextStepsEdited === true,
          }
          const backup = backupJournal('possibility-undo')
          if (backup === null) return json({ ok: false, error: 'backup-failed' }, 500)
          if (accepted.target === 'summary') phase.summary = accepted.before.summary
          if (accepted.target === 'nextStep') phase.nextSteps = [...accepted.before.nextSteps]
          if (accepted.target === 'problem') {
            phase.problems = (Array.isArray(phase.problems) ? phase.problems : []).filter((row) => row.fromPossibility !== item.id)
          }
          item.status = 'candidate'
          item.undo = { at: new Date().toISOString(), backup, forced: rollbackSnapshot.edited === true, rollback: rollbackSnapshot }
          delete item.accept
          project.updatedAt = new Date().toISOString()
          saveJournal(state)
          note('撤销了可能性迁回', { projectId: project.id, phaseId: phase.id, forced: rollbackSnapshot.edited === true })
          return json({ ok: true, possibility: item, backup, forced: rollbackSnapshot.edited === true, rollback: rollbackSnapshot })
        }
        if (pathname.endsWith('/api/possibility/dismiss')) {
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ ok: false, error: 'project-missing' }, 404)
          const phase = (project.phases ?? []).find((item) => item.id === q.get('phaseId'))
          if (phase === undefined) return json({ ok: false, error: 'phase-missing' }, 404)
          const item = phasePossibilities(phase).find((row) => row.id === q.get('possibilityId'))
          if (item === undefined) return json({ ok: false, error: 'possibility-missing' }, 404)
          item.status = 'dismissed'
          item.dismissedAt = new Date().toISOString()
          project.updatedAt = item.dismissedAt
          saveJournal(state)
          return json({ ok: true, possibility: item })
        }
        if (pathname.endsWith('/api/ask')) {
          // 0.6.0 R22：只读，不写 journal、不建会话、不向主会话发消息。
          // 0.6.0 返工 R-9：会计入 DSH 用量总计（见 answerAsk 与下方 billed 字段）。
          const project = state.projects[q.get('projectId')] ?? null
          if (project === null) return json({ ok: false, error: 'project-missing' }, 404)
          const branchId = q.get('branchId') ?? project.activeBranchId ?? MAIN_BRANCH
          if (branchOf(project, branchId) === undefined) return json({ ok: false, error: 'branch-missing' }, 404)
          const question = (q.get('q') ?? '').trim()
          if (question === '') return json({ ok: false, error: 'empty-question' }, 400)
          if (question.length > ASK_MAX_CHARS) return json({ ok: false, error: 'question-too-long', limit: ASK_MAX_CHARS }, 414)
          const streamed = flag('stream')
          const result = await answerAsk({ project, branchId, question, streamed })
          if (result.ok !== true) return json({ ok: false, error: result.error, detail: result.detail }, result.status)
          if (streamed) return result.response
          // R-9：宿主的 llm/stream 是唯一通道，cost-meter 全局监听它并记账（不认 purpose），
          // 插件绕不过去。所以这里如实标 billed:true，不再谎称「不计账」。
          return json({ ok: true, answer: result.answer, model: result.model, recorded: false, billed: true, billedNote: '会计入 DSH 用量总计（宿主唯一通道，无法绕过）' })
        }
        if (pathname.endsWith('/api/artifact/prune')) {
          // t26 ③：一键清理「文件已不存在」的产物记录（只删记录，不动磁盘）。
          const project = state.projects[q.get('projectId')] ?? null
          if (project === null) return json({ ok: false, error: 'project-missing' }, 404)
          const phaseOnly = q.get('phaseId') ?? ''
          const dry = flag('dry')
          // 0.6.0 R21：带上 branchId 就只裁这条分支的阶段。以前一次 prune 会顺手改写
          // 另一条分支阶段的 artifacts（清理本该是分支内的动作）。
          const branchOnly = q.get('branchId') ?? ''
          if (branchOnly !== '' && branchOf(project, branchOnly) === undefined) return json({ ok: false, error: 'branch-missing' }, 404)
          const scope = branchOnly === '' ? project.phases : branchPhases(project, branchOnly)
          const removed = []
          const pending = []
          for (const phase of scope) {
            if (phase.deletedAt !== undefined && phase.deletedAt !== null) continue
            if (phaseOnly !== '' && phase.id !== phaseOnly) continue
            const entries = artifactEntries(project.path, phase)
            if (entries.length === 0) continue
            const keep = entries.filter((entry) => entry.exists).map((entry) => entry.name)
            for (const entry of entries) if (!entry.exists) removed.push({ phaseId: phase.id, phaseTitle: phase.title, name: entry.name })
            if (keep.length !== entries.length) pending.push({ phase, keep })
          }
          if (!dry) {
            for (const item of pending) {
              item.phase.artifacts = item.keep
              item.phase.artifactsPrunedAt = new Date().toISOString()
            }
          }
          if (removed.length === 0) return json({ ok: true, removed: 0, items: [], dry, branchId: branchOnly === '' ? null : branchOnly })
          if (dry) return json({ ok: true, dry: true, removed: removed.length, items: uslice(removed, 40), branchId: branchOnly === '' ? null : branchOnly })
          project.updatedAt = new Date().toISOString()
          saveJournal(state)
          note('产物清理', { projectId: project.id, phaseId: phaseOnly === '' ? null : phaseOnly, branchId: branchOnly === '' ? null : branchOnly, removed: removed.length })
          return json({ ok: true, removed: removed.length, items: uslice(removed, 40), branchId: branchOnly === '' ? null : branchOnly })
        }
        if (pathname.endsWith('/api/artifact/open')) {
          const projectId = q.get('projectId') ?? ''
          const name = q.get('name') ?? ''
          const project = state.projects[projectId]
          if (project === undefined) return json({ ok: false, error: 'project-missing' }, 404)
          // 0.6.0 R19：只认**本项目**这一个根。0.5.x 允许「任何项目的 path 并集」，
          // 等于 A 项目的面板能打开 B 项目目录里的文件；递归命中那次更是**完全不校验**。
          const verdict = resolveArtifactTarget(project.path, name)
          if (verdict.ok !== true) return json({ ok: false, error: verdict.error, name, detail: verdict.detail }, verdict.status)
          // 0.6.0 第三轮返工 R-15：可执行/脚本/安装包类一律不开，返回 400 让用户知道原因。
          const blocked = blockedOpenType(verdict.path)
          if (blocked !== null) {
            note('产物打开被拒（可执行类型）', { projectId: project.id, ext: blocked })
            return json({ ok: false, error: 'blocked-type', name, detail: `这是 ${blocked} 文件（可执行/脚本/安装包），面板不会替你打开它；需要的话请自己在 Finder 里确认后再打开`, ext: blocked }, 400)
          }
          const reveal = q.get('reveal') === '1'
          // 测试/无人值守环境下不真的拉起 Finder：只做校验并把结论如实返回。
          const allowOpen = process.env.DSH_PROJECT_JOURNAL_NO_OPEN !== '1'
          if (allowOpen) execFile('open', reveal === true ? ['-R', verdict.path] : [verdict.path], { detached: true }, () => {})
          return json({ ok: true, path: verdict.path, reveal, opened: allowOpen })
        }
        if (pathname.endsWith('/api/backups')) {
          return json({ ok: true, dir: BACKUP_DIR, backups: listBackups() })
        }
        if (pathname.endsWith('/api/backup/restore')) {
          const result = restoreBackup(q.get('file'))
          return json(result, result.error === undefined ? 200 : 400)
        }
        if (pathname.endsWith('/api/journal/dismiss-error')) {
          if (q.get('confirm') !== '1') return json({ error: 'need-confirm' }, 400)
          loadErrorDismissedAt = journalLoadError()?.at ?? null
          note('已忽略数据文件读取告警（会话内）')
          return json({ ok: true, journalError: journalErrorForPanel() })
        }
        if (pathname.endsWith('/api/backup')) {
          if (q.get('action') !== 'create') return json({ error: 'bad-action' }, 400)
          const file = backupJournal('manual')
          return json({ ok: true, file: typeof file === 'string' ? basename(file) : null })
        }
        if (pathname.endsWith('/api/reproject')) {
          const projectId = q.get('projectId')
          if (projectId === null) return json({ error: 'bad-request' }, 400)
          if (q.get('action') === 'stop') {
            reproject.canceled = true
            return json({ ok: true, reproject: reprojectState() })
          }
          if (state.projects[projectId] === undefined) return json({ error: 'project-missing' }, 404)
          if (reproject.running === true) return json({ error: 'busy', reproject: reprojectState() }, 409)
          void runReproject(projectId, q.get('rebuild') === '1')
          return json({ ok: true, reproject: reprojectState() })
        }
        if (pathname.endsWith('/api/phase/revisions')) {
          // 完整修订历史按需拉（v0.4.0）：/api/state 里每个阶段只带最近 5 条，
          // 想看全部 20 条时才走这里，避免把 390 KiB 的面板响应再撑大。
          const projectId = q.get('projectId')
          const phaseId = q.get('phaseId')
          if (projectId === null || projectId === '' || phaseId === null || phaseId === '') return json({ error: 'bad-request' }, 400)
          const project = Object.hasOwn(state.projects, projectId) === true ? state.projects[projectId] : undefined
          if (project === undefined) return json({ error: 'project-missing' }, 404)
          const phase = (project.phases ?? []).find((item) => item.id === phaseId)
          if (phase === undefined) return json({ error: 'phase-missing' }, 404)
          const all = Array.isArray(phase.revisions) ? phase.revisions : []
          const revisions = all.slice(-20).map((item) => ({
            at: item.at,
            by: typeof item.by === 'string' && item.by !== '' ? item.by : (item.restoredFrom ? 'restore' : 'user'),
            before: item.before ?? null,
            after: item.after ?? null,
            ...(typeof item.restoredFrom === 'string' ? { restoredFrom: item.restoredFrom } : {}),
          })).reverse()
          return json({
            ok: true,
            projectId,
            phaseId,
            revisionLimit: 20,
            revisionCount: all.length,
            revisions,
            summaryMeta: phaseSummaryMeta(phase),
          })
        }
        if (pathname.endsWith('/api/project/orphans')) {
          // 只读：列出「journal 里有、workspace 里已经没有」的项目记录（幽灵项目）。
          // 未归属（unassigned）永远不列，避免误删正在收纳散落会话的虚拟项目。
          // F9：只读接口不能有内存副作用。这里不调 reconcile()（它会就地 ensureProject 补项目），
          // 只读 workspace 表本身：journal 里有、workspace 里没有的才算孤儿。
          const snap = workspaceRows()
          const rows = Array.isArray(snap.rows) ? snap.rows : []
          const alive = new Set([...(Array.isArray(snap.ids) ? snap.ids : []), ...rows.map((row) => row.id)])
          const orphans = []
          for (const project of Object.values(state.projects)) {
            if (project.id === UNASSIGNED || alive.has(project.id)) continue
            const sessions = Object.values(state.sessions).filter((record) => record.projectId === project.id)
            orphans.push({
              projectId: project.id,
              title: project.title,
              path: project.path ?? '',
              phases: Array.isArray(project.phases) ? project.phases.length : 0,
              problems: (project.phases ?? []).reduce((total, phase) => total + (Array.isArray(phase.problems) ? phase.problems.length : 0), 0),
              sessions: sessions.length,
              branches: Array.isArray(project.branches) ? project.branches.length : 0,
              updatedAt: project.updatedAt ?? null,
              deletable: sessions.length === 0 && rows.every((row) => String(row.path ?? '') !== String(project.path ?? '')),
              frozen: null,
            })
          }
          return json({ ok: true, total: orphans.length, orphans })
        }
        if (pathname.endsWith('/api/project/delete')) {
          // 只删 journal 记录，不碰 workspace 表、不删磁盘目录（v0.4.0，设计 §6.4）。
          // 两道确认：confirm=1 + 只能是「workspace 里已不存在、且没有归属会话」的项目。
          if (q.get('confirm') !== '1') return json({ error: 'confirm-required' }, 400)
          const projectId = q.get('projectId')
          if (projectId === null || projectId === '') return json({ error: 'bad-request' }, 400)
          if (projectId === UNASSIGNED) return json({ error: 'reserved-project' }, 400)
          // F4：projectId 必须是自己举的键。`__proto__`/`constructor` 能顺着原型链取到对象，
          // 会让「删除」返回 ok:true 还白备份一份，却什么也没删。
          if (Object.hasOwn(state.projects, projectId) !== true) return json({ error: 'project-missing' }, 404)
          const snap = reconcile()
          const project = state.projects[projectId]
          if (project === undefined) return json({ error: 'project-missing' }, 404)
          if ((snap.ids ?? []).includes(projectId)) return json({ error: 'project-in-workspace' }, 400)
          const owns = Object.values(state.sessions).filter((record) => record.projectId === projectId)
          if (owns.length > 0) return json({ error: 'project-has-sessions' }, 400)
          const projectPath = String(project.path ?? '')
          const collides = (snap.rows ?? []).some((row) => {
            const rowPath = String(row.path ?? '')
            if (projectPath === '' || rowPath === '') return false
            return rowPath === projectPath || rowPath.startsWith(`${projectPath}/`) || projectPath.startsWith(`${rowPath}/`)
          })
          if (collides) return json({ error: 'project-path-in-workspace' }, 400)
          const deleted = {
            projectId,
            title: project.title,
            phases: Array.isArray(project.phases) ? project.phases.length : 0,
            problems: (project.phases ?? []).reduce((total, phase) => total + (Array.isArray(phase.problems) ? phase.problems.length : 0), 0),
            sessions: owns.length,
            branches: Array.isArray(project.branches) ? project.branches.length : 0,
          }
          let backup = null
          try {
            backup = backupJournal('manual')
          } catch (error) {
            note('删除项目前备份失败', { projectId, reason: String(error?.message ?? error) })
            return json({ error: 'backup-failed', detail: String(error?.message ?? error) }, 500)
          }
          if (typeof backup !== 'string' || backup === '') return json({ error: 'backup-failed' }, 500)
          delete state.projects[projectId]
          if (reproject.projectId === projectId) reproject.projectId = null
          if (state.backfill.projectId === projectId) state.backfill.projectId = null
          saveJournal(state)
          note('已删除幽灵项目记录', { projectId, backup: basename(backup) })
          return json({ ok: true, deleted, backup: basename(backup) })
        }
        if (pathname.endsWith('/api/branch')) {
          const projectId = q.get('projectId')
          const phaseId = q.get('phaseId')
          if (projectId === null || phaseId === null) return json({ error: 'bad-request' }, 400)
          const result = await createBranch(q.get('sessionId'), projectId, phaseId, q.get('title'), flag('withSession'), q.get('prompt'), q.get('mode'))
          return json(result, result.error === undefined ? 200 : 400)
        }
        if (pathname.endsWith('/api/branch/status')) {
          const result = setBranchStatus(q.get('projectId'), q.get('branchId'), q.get('action'), q.get('title'))
          if (result.ok === true && q.get('action') === 'rename') result.title = (branchOf(state.projects[q.get('projectId')], q.get('branchId'))?.title ?? '')
          return json(result, result.error === undefined ? 200 : 400)
        }
        if (pathname.endsWith('/api/branch/delete')) {
          const result = deleteBranch(q.get('projectId'), q.get('branchId'), q.get('force') === '1')
          return json(result, result.error === undefined ? 200 : 400)
        }
        if (pathname.endsWith('/api/phase')) {
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ error: 'project-missing' }, 404)
          const phase = project.phases.find((item) => item.id === q.get('phaseId'))
          if (phase === undefined) return json({ error: 'phase-missing' }, 404)
          if (q.get('action') === 'restore') {
            if (phase.deletedAt !== undefined && phase.deletedAt !== null) {
              delete phase.deletedAt
              delete phase.deletedBy
              phase.status = typeof phase.statusBeforeDelete === 'string' && phase.statusBeforeDelete !== 'deleted' ? phase.statusBeforeDelete : 'active'
              delete phase.statusBeforeDelete
              phase.restoredAt = new Date().toISOString()
              restorePhaseArtifacts(project, phase)
              setSessionsHidden(project, phase, false)
              resequence(project)
            }
            project.updatedAt = new Date().toISOString()
            saveJournal(state)
            return json({ ok: true, restored: phase.id })
          }
          if (q.get('action') === 'delete') {
            const removedPhaseId = q.get('phaseId')
            if (flag('hard')) {
              project.phases = project.phases.filter((item) => item.id !== removedPhaseId)
              // 永久删除后，任何「只因这个阶段而隐藏」的会话都必须回到项目/未归属列表，
              // 否则它会永久消失（不在项目里、不在未归属里、也不会再被自动归纳）。
              for (const record of Object.values(state.sessions)) {
                if (Array.isArray(record.phaseIds)) record.phaseIds = record.phaseIds.filter((id) => id !== removedPhaseId)
                if (record.hidden === true && record.hiddenBy === removedPhaseId) {
                  delete record.hidden
                  delete record.hiddenBy
                }
              }
            } else {
              // 软删除：进展记录进回收站，会话与对话历史不动，来源指针保留，可随时恢复。
              if (typeof phase.status === 'string' && phase.status !== 'deleted') phase.statusBeforeDelete = phase.status
              phase.status = 'deleted'
              phase.deletedAt = new Date().toISOString()
              phase.deletedBy = 'user'
              phase.trashedArtifacts = trashPhaseArtifacts(project, phase)
              setSessionsHidden(project, phase, true)
            }
            resequence(project)
          } else {
            const before = {
              title: phase.title,
              summary: phase.summary,
              status: phase.status,
              nextSteps: Array.isArray(phase.nextSteps) ? [...phase.nextSteps] : [],
              // 0.6.1：时间也是「进展记录」的一部分。上一版的快照只记标题/摘要/状态/下一步，
              // 于是手填时间不留任何修订痕迹，事后没人说得清那个时间是核对来的还是猜的。
              startedAt: phase.startedAt ?? null,
              endedAt: phase.endedAt ?? null,
            }
            // 先算好「改完之后是什么样」，全部校验通过再一次性写进活对象。
            // 重要：这个分支直接改 `state` 里的阶段对象，中途 `return 400` 不会回滚内存，
            // 被拒绝的值会留在内存里、等下一次成功写入时被一起持久化。真机上已经因此
            // 污染过一个阶段的时间（拒绝之后来源变成 manual、值却是被拒的那组）。
            // 所以所有校验都必须在任何赋值之前完成。
            const title = q.get('title')
            const summary = q.get('summary')
            const nextSteps = q.get('nextSteps')
            const status = q.get('status')
            const rawStarted = q.get('startedAt')
            const rawEnded = q.get('endedAt')

            const nextTitle = title !== null && title.trim() !== '' ? uslice(title.trim(), 40) : phase.title
            const nextSummary = summary !== null ? uslice(summary.trim(), 900) : phase.summary
            const nextStepsList = nextSteps !== null
              ? nextSteps
                .split('|')
                .map((step) => uslice(step.trim(), 120))
                .filter((step) => step !== '')
                .slice(0, 6)
              : (Array.isArray(phase.nextSteps) ? [...phase.nextSteps] : [])
            const nextStatus = (status === 'done' || status === 'active' || status === 'planned') ? status : phase.status

            // 0.6.1 R17g：倒挂的阶段没有可用的会话事件时，唯一的出路是让用户手填时间。
            // 之前 reason 会提示「请手动改时间」，但这条路根本不存在——提示兑现不了。
            // 现在接受 startedAt / endedAt（ISO 或毫秒），也接受空串表示「清空成时间未知」。
            let nextStartedAt = phase.startedAt ?? null
            let nextEndedAt = phase.endedAt ?? null
            if (rawStarted !== null) {
              const trimmed = rawStarted.trim()
              const value = trimmed === '' ? null : normalizeTimestamp(trimmed)
              if (trimmed !== '' && value === null) {
                return json({ error: 'bad-time', detail: 'startedAt 需要 ISO 时间或毫秒时间戳', field: 'startedAt' }, 400)
              }
              nextStartedAt = value === null ? null : new Date(value).toISOString()
            }
            if (rawEnded !== null) {
              const trimmed = rawEnded.trim()
              const value = trimmed === '' ? null : normalizeTimestamp(trimmed)
              if (trimmed !== '' && value === null) {
                return json({ error: 'bad-time', detail: 'endedAt 需要 ISO 时间或毫秒时间戳', field: 'endedAt' }, 400)
              }
              nextEndedAt = value === null ? null : new Date(value).toISOString()
            }
            // 标 done 时若本来没有结束时间，自动补一个——但只在用户没显式提交结束时间时补。
            // 0.6.4：自动补的时间同样是「这次编辑写进去的时间」，必须一起过倒挂校验，
            // 否则「未来 startedAt + 标 done」能写出一条倒挂记录（评审判定 F4）。
            const autoEnded = nextStatus === 'done' && rawEnded === null && nextEndedAt === null
            if (autoEnded) nextEndedAt = new Date().toISOString()

            // 倒挂校验只在**这次编辑真的要写时间**时才做：用户提交了时间，或自动补了结束时间。
            // 历史数据里已经有 13 条倒挂阶段，如果每次编辑都拿「提交后的样子」去校验，
            // 那些阶段连改标题都会被拒——等于把最需要人工收拾的数据锁死。
            // 用户没碰时间，就不是这次编辑该管的事。
            const touchesTime = rawStarted !== null || rawEnded !== null || autoEnded
            if (touchesTime) {
              const startAt = normalizeTimestamp(nextStartedAt)
              const endAt = normalizeTimestamp(nextEndedAt)
              // allowInverted=1：维护口。历史数据本身就有倒挂，恢复/搬运那批数据时
              // 必然要写回倒挂值——没有这个口子，连「把数据恢复原样」都做不到。
              // 界面永远不会发这个参数，只有排障/恢复脚本会。
              const allowInverted = q.get('allowInverted') === '1'
              if (startAt !== null && endAt !== null && endAt < startAt && allowInverted !== true) {
                return json({ error: 'inverted-time', detail: '结束时间不能早于开始时间（维护口可加 allowInverted=1 强制写入）', startedAt: nextStartedAt, endedAt: nextEndedAt }, 400)
              }
              // 0.6.5（评审 F6）：备份必须在校验之后、**任何赋值之前**。
              // 上一版把备份放在赋值之后，于是备份失败返回的 500「时间和内容都没写」是假话：
              // 内存里已经改完了，接下来随便一次空编辑就会把它落盘。评审用只读的备份目录
              // 探针复现了这条——和 0.6.1 那个「拒绝了却污染内存」是同一个形状的错误。
              // 这里 `backupJournal` 拷的是磁盘上尚未保存的 journal.json，正是改动前的状态。
              if (backupJournal('phase-time') === null) {
                return json({ error: 'backup-failed', detail: '写前备份失败，已取消这次修改（时间和内容都没写）' }, 500)
              }
            }

            // 校验全过，开始写。
            phase.title = nextTitle
            phase.summary = nextSummary
            phase.nextSteps = nextStepsList
            phase.status = nextStatus
            phase.startedAt = nextStartedAt
            phase.endedAt = nextEndedAt
            if (rawStarted !== null || rawEnded !== null) {
              phase.timeMeta = {
                ...(typeof phase.timeMeta === 'object' && phase.timeMeta !== null ? phase.timeMeta : {}),
                ...(rawStarted !== null ? { startedSource: 'manual' } : {}),
                ...(rawEnded !== null ? { endedSource: 'manual' } : {}),
              }
            }
            // 注意：这里**不能**无条件 `phase.manual = true`。
            // `manual` 的语义是「这条阶段的内容由人定，自动总结别再覆盖它」，
            // 而手填时间只改了时间字段——把整条阶段标成人工内容，等于顺手
            // 冻结了它的标题/摘要/问题/下一步，用户只是想校正时间却失去了自动更新。
            // `phaseTimeMeta` 已经按 timeMeta.startedSource==='manual' 单独报「手填」，
            // 时间来源不需要借 `manual` 这个开关来表达。
            //
            // 保留手改前的快照：只改「进展记录」，但改了什么要能追溯/回退，
            // 否则展示和真实上下文长期漂移就无从解释。
            const after = {
              title: phase.title,
              summary: phase.summary,
              status: phase.status,
              nextSteps: Array.isArray(phase.nextSteps) ? [...phase.nextSteps] : [],
              startedAt: phase.startedAt ?? null,
              endedAt: phase.endedAt ?? null,
            }
            if (JSON.stringify(before) !== JSON.stringify(after)) {
              const editedAt = new Date().toISOString()
              phase.revisions = Array.isArray(phase.revisions) ? phase.revisions : []
              phase.revisions.push({ at: editedAt, by: 'user', before, after })
              if (phase.revisions.length > 20) phase.revisions = phase.revisions.slice(-20)
              // 作者元信息（v0.4.0）：内容真变了才记「人改」，没变（例如只点保存）不冒充一次编辑。
              // 「内容」不含时间——只校正时间的编辑不该让摘要署名变成「人改」，
              // 也不该顺手冻结后续的自动总结（那是 `manual` 的职责，见上）。
              const contentChanged =
                before.title !== after.title ||
                before.summary !== after.summary ||
                before.status !== after.status ||
                JSON.stringify(before.nextSteps) !== JSON.stringify(after.nextSteps)
              if (contentChanged) {
                phase.manual = true
                phase.summaryMeta = { v: 1, by: 'user', at: editedAt, model: null, provider: null, sessionId: null, seq: null, restoredFrom: null }
              }
            }
          }
          project.updatedAt = new Date().toISOString()
          // 备份已在赋值之前完成（见上，评审 F2/F6）：时间表单承诺的「写前备份」在这条分支
          // 只剩一次 saveJournal，不再有「先改内存再检查备份」的窗口。
          saveJournal(state)
          return json({ ok: true })
        }
        if (pathname.endsWith('/api/phase/repair-provenance')) {
          // 维护口：撤销「被拒绝的写入污染内存」那个 bug 留下的来源标记。
          // 那个 bug 会把只有时间被改过的阶段整条标成 manual + 摘要署名「人改」，
          // 后果是自动总结从此不再更新它（manual 的语义就是「别覆盖我」）。
          // 数据本身（标题/摘要/时间）是对的，错的只是「谁写的」这件事，
          // 所以这里只清来源、不碰内容，且必须能证明内容确实没被人工改过。
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ error: 'project-missing' }, 404)
          const phase = project.phases.find((item) => item.id === q.get('phaseId'))
          if (phase === undefined) return json({ error: 'phase-missing' }, 404)
          if (q.get('confirm') !== '1') {
            return json({
              error: 'confirm-required',
              detail: '这会清掉这条阶段的「人工内容」标记，自动总结将重新覆盖它。加 confirm=1 执行。',
              manual: phase.manual === true,
              summaryMeta: phase.summaryMeta ?? null,
              revisions: Array.isArray(phase.revisions) ? phase.revisions.length : 0,
            }, 400)
          }
          // 0.6.4（评审 F5）：这个口子只为「被污染成 manual=true」的阶段准备。
          // 一个本来就不是 manual 的阶段（模型署名的 summaryMeta 来自正常总结）
          // 不该被这里清掉——那会把自动总结的署名抹成 null，评审 probe2 已实测。
          if (phase.manual !== true) {
            return json({
              error: 'not-manual',
              detail: '这条阶段本来就不是「人工内容」状态，不需要清理；这次没有改动任何字段。',
              manual: phase.manual ?? null,
              summaryMeta: phase.summaryMeta ?? null,
            }, 409)
          }
          // 安全闸：如果任何一条修订里内容字段真的变了，说明确实有人工编辑，不许清。
          const contentEdited = (Array.isArray(phase.revisions) ? phase.revisions : []).some((rev) => {
            const a = rev?.before ?? {}
            const b = rev?.after ?? {}
            return a.title !== b.title || a.summary !== b.summary || a.status !== b.status ||
              JSON.stringify(a.nextSteps ?? []) !== JSON.stringify(b.nextSteps ?? [])
          })
          if (contentEdited) {
            return json({ error: 'content-edited', detail: '这条阶段有真实的内容编辑记录，不能当成误标清掉。' }, 409)
          }
          const before = { manual: phase.manual ?? null, summaryMeta: phase.summaryMeta ?? null }
          // 0.6.4（评审 F1）备份在写之前；0.6.5（评审 F6）又把它挪到**赋值之前**——
          // 上一版虽说是「写前备份」，却已经先改了 manual/summaryMeta 才检查备份，
          // 于是失败时 500 说「没有改动任何字段」，内存里其实已经清干净了。
          // 现在这个顺序是：校验 → 备份 → 赋值 → 落盘。
          if (backupJournal('repair-provenance') === null) {
            return json({ error: 'backup-failed', detail: '写前备份失败，已取消这次修复（没有改动任何字段）' }, 500)
          }
          phase.manual = false
          phase.summaryMeta = null
          // 时间来源也回退成「无显式来源」——按值推断走 stored/missing，
          // 而不是继续声称「人手填的」。
          if (typeof phase.timeMeta === 'object' && phase.timeMeta !== null) {
            delete phase.timeMeta.startedSource
            delete phase.timeMeta.endedSource
            if (Object.keys(phase.timeMeta).length === 0) phase.timeMeta = null
          }
          project.updatedAt = new Date().toISOString()
          saveJournal(state)
          return json({ ok: true, before, after: { manual: false, summaryMeta: null, timeMeta: phase.timeMeta ?? null } })
        }
        if (pathname.endsWith('/api/phase/rescan')) {
          // 重新扫描该阶段的产物：防止「产出了文件但当时没记进 artifacts」，删除时漏裁剪。
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ error: 'project-missing' }, 404)
          const phase = project.phases.find((item) => item.id === q.get('phaseId'))
          if (phase === undefined) return json({ error: 'phase-missing' }, 404)
          if (typeof project.path !== 'string' || project.path === '' || !existsSync(project.path)) return json({ error: 'project-path-missing' }, 400)
          const startedMs = Date.parse(String(phase.startedAt ?? phase.at ?? ''))
          const sinceMs = Number.isFinite(startedMs) ? startedMs - 60_000 : 0
          const found = scanArtifacts(project.path, sinceMs, 40)
          const known = new Set((Array.isArray(phase.artifacts) ? phase.artifacts : []).map(String))
          const added = []
          for (const item of found) {
            const relative = item.path.startsWith(`${project.path}/`) ? item.path.slice(project.path.length + 1) : basename(item.path)
            if (known.has(relative)) continue
            known.add(relative)
            added.push(relative)
          }
          phase.artifacts = uslice([...(Array.isArray(phase.artifacts) ? phase.artifacts : []), ...added], 12)
          project.updatedAt = new Date().toISOString()
          saveJournal(state)
          return json({ ok: true, added, total: phase.artifacts.length })
        }
        if (pathname.endsWith('/api/trash')) {
          const perProject = []
          let bytes = 0
          let files = 0
          if (existsSync(TRASH_DIR)) {
            for (const entry of readdirSync(TRASH_DIR, { withFileTypes: true })) {
              if (!entry.isDirectory()) continue
              const size = dirBytes(`${TRASH_DIR}/${entry.name}`)
              const project = state.projects[entry.name]
              perProject.push({ projectId: entry.name, title: project?.title ?? entry.name, bytes: size.bytes, files: size.files })
              bytes += size.bytes
              files += size.files
            }
          }
          const trashedPhases = Object.values(state.projects).flatMap((project) =>
            (project.phases ?? [])
              .filter((phase) => phase.deletedAt !== undefined && phase.deletedAt !== null)
              .map((phase) => ({ projectId: project.id, projectTitle: project.title, phaseId: phase.id, title: phase.title, artifacts: phase.trashedArtifacts ?? [] })),
          )
          return json({ ok: true, dir: TRASH_DIR, bytes, files, perProject, trashedPhases })
        }
        if (pathname.endsWith('/api/trash/empty')) {
          if (q.get('confirm') !== '1') return json({ error: 'need-confirm' }, 400)
          const projectId = q.get('projectId')
          const purged = purgeTrash(projectId)
          for (const id of purged.projects) {
            // 文件已清空：保留回收站记录，但标记产物不可再恢复。
            const project = state.projects[id]
            if (project !== undefined) {
              for (const phase of project.phases ?? []) {
                if (Array.isArray(phase.trashedArtifacts) && phase.trashedArtifacts.length > 0) {
                  phase.trashedArtifactsPurgedAt = new Date().toISOString()
                  phase.trashedArtifacts = []
                }
              }
            }
          }
          saveJournal(state)
          return json({ ok: true, removed: purged.removed, projects: purged.projects })
        }
        if (pathname.endsWith('/api/consistency/fix')) {
          const projectId = q.get('projectId')
          const projects = projectId === null ? Object.values(state.projects) : [state.projects[projectId]].filter(Boolean)
          if (projects.length === 0) return json({ error: 'project-missing' }, 404)
          let removedFromPhase = 0
          let removedFromRecord = 0
          for (const project of projects) {
            // 用与横幅完全相同的判定来修，保证「报几条就能修几条」。
            for (const issue of consistencyIssues(project)) {
              if (issue.kind === 'session-points-to-missing-phase') {
                const record = state.sessions[issue.sessionId]
                if (record === undefined || !Array.isArray(record.phaseIds)) continue
                const before = record.phaseIds.length
                record.phaseIds = record.phaseIds.filter((id) => id !== issue.phaseId)
                removedFromRecord += before - record.phaseIds.length
                continue
              }
              const phase = project.phases.find((item) => item.id === issue.phaseId)
              if (phase === undefined || !Array.isArray(phase.sessions)) continue
              const before = phase.sessions.length
              phase.sessions = phase.sessions.filter((id) => id !== issue.sessionId)
              removedFromPhase += before - phase.sessions.length
            }
          }
          const changed = removedFromPhase + removedFromRecord
          const remaining = projects.reduce((total, project) => total + consistencyIssues(project).length, 0)
          if (changed > 0) saveJournal(state)
          return json({ ok: remaining === 0, removedFromPhase, removedFromRecord, changed, remaining, noop: changed === 0 })
        }
        if (pathname.endsWith('/api/phase/restore-revision')) {
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ error: 'project-missing' }, 404)
          const phase = project.phases.find((item) => item.id === q.get('phaseId'))
          if (phase === undefined) return json({ error: 'phase-missing' }, 404)
          const at = q.get('at')
          const revisions = Array.isArray(phase.revisions) ? phase.revisions : []
          const target = revisions.find((item) => item.at === at)
          if (target === undefined || target.before === undefined) return json({ error: 'revision-missing' }, 404)
          // 回到某一版 = 再做一次编辑：把当前值记成一条修订，然后写回那一版的 before。
          const before = {
            title: phase.title,
            summary: phase.summary,
            status: phase.status,
            nextSteps: Array.isArray(phase.nextSteps) ? [...phase.nextSteps] : [],
          }
          phase.title = uslice(String(target.before.title ?? phase.title), 40)
          phase.summary = String(target.before.summary ?? '')
          if (target.before.status === 'done' || target.before.status === 'active' || target.before.status === 'planned') phase.status = target.before.status
          phase.nextSteps = Array.isArray(target.before.nextSteps) ? [...target.before.nextSteps] : []
          phase.manual = true
          const after = { title: phase.title, summary: phase.summary, status: phase.status, nextSteps: [...phase.nextSteps] }
          const restoredAt = new Date().toISOString()
          revisions.push({ at: restoredAt, by: 'restore', before, after, restoredFrom: at })
          phase.revisions = revisions.slice(-20)
          // 回退也是一次「谁改的」：作者记 restore，并留下回退到的那一版时间戳（§14 Q3）。
          phase.summaryMeta = { v: 1, by: 'restore', at: restoredAt, model: null, provider: null, sessionId: null, seq: null, restoredFrom: at }
          project.updatedAt = new Date().toISOString()
          saveJournal(state)
          return json({ ok: true, phaseId: phase.id, restoredFrom: at })
        }
        if (pathname.endsWith('/api/branch/diff')) {
          const project = state.projects[q.get('projectId')]
          if (project === undefined) return json({ error: 'project-missing' }, 404)
          const branch = branchOf(project, q.get('branchId'))
          if (branch === undefined) return json({ error: 'branch-missing' }, 404)
          const all = project.phases ?? []
          const live = all.filter((phase) => phase.deletedAt === undefined || phase.deletedAt === null)
          const mainPhases = live.filter((phase) => (phase.branchId ?? MAIN_BRANCH) === MAIN_BRANCH).sort((a, b) => a.seq - b.seq)
          const branchPhasesOnly = live.filter((phase) => (phase.branchId ?? MAIN_BRANCH) === branch.id).sort((a, b) => a.seq - b.seq)
          const fromSeq = Number(branch.fromSeq ?? 0)
          const afterFork = mainPhases.filter((phase) => Number(phase.seq) > fromSeq)
          const ids = new Set(branchPhasesOnly.map((phase) => phase.id))
          const branchProblems = branchPhasesOnly.flatMap((phase) => (phase.problems ?? []).map((problem) => ({ ...problem, phaseTitle: phase.title })))
          const mainProblems = mainPhases.flatMap((phase) => (phase.problems ?? []).map((problem) => ({ ...problem, phaseTitle: phase.title })))
          return json({
            ok: true,
            branch: { id: branch.id, title: branch.title, status: branch.status, fromPhaseId: branch.fromPhaseId ?? null, fromSeq },
            branchPhases: branchPhasesOnly.map((phase) => ({ id: phase.id, seq: phase.seq, title: phase.title, status: phase.status, nextSteps: Array.isArray(phase.nextSteps) ? phase.nextSteps : [] })),
            mainAfterFork: afterFork.map((phase) => ({ id: phase.id, seq: phase.seq, title: phase.title, status: phase.status })),
            onlyInBranch: branchPhasesOnly.filter((phase) => !afterFork.some((item) => item.id === phase.id)).length,
            // J-01（t28）：与 /api/state、导出同口径（evidenced）；推测数量单列，不与「未解决」混算。
            openProblems: {
              branch: branchProblems.filter((problem) => problem.status === 'open' && problemConfidence(problem) === 'evidenced').length,
              mainAfterFork: mainProblems.filter((problem) => problem.status === 'open' && problemConfidence(problem) === 'evidenced').length,
            },
            openProblemsAll: {
              branch: branchProblems.filter((problem) => problem.status === 'open').length,
              mainAfterFork: mainProblems.filter((problem) => problem.status === 'open').length,
            },
            inferredProblems: {
              branch: branchProblems.filter((problem) => problem.status === 'open' && problemConfidence(problem) === 'inferred').length,
              mainAfterFork: mainProblems.filter((problem) => problem.status === 'open' && problemConfidence(problem) === 'inferred').length,
            },
            branchProblemTitles: uslice(branchProblems.filter((problem) => problem.status === 'open'), 8).map((problem) => problem.statement),
            phaseIds: [...ids],
          })
        }
        if (pathname.endsWith('/api/problem')) {
          const project = state.projects[q.get('projectId')]
          const phase = project?.phases?.find((item) => item.id === q.get('phaseId'))
          if (phase === undefined) return json({ error: 'phase-missing' }, 404)
          if (q.get('action') === 'delete') {
            phase.problems = phase.problems.filter((item) => item.id !== q.get('problemId'))
          } else {
            const statement = uslice(String(q.get('statement') ?? '').trim(), 600)
            if (statement === '') return json({ error: 'empty-statement' }, 400)
            const problemId = q.get('problemId')
            const existing = problemId === null ? undefined : phase.problems.find((item) => item.id === problemId)
            const resolution = uslice(String(q.get('resolution') ?? '').trim(), 600)
            const status = q.get('status') === 'open' ? 'open' : 'solved'
            if (existing === undefined) {
              phase.problems.push({ id: newId('pb'), statement, quote: '', resolution, status, at: new Date().toISOString(), sessionId: '', manual: true })
            } else {
              existing.statement = statement
              existing.resolution = resolution
              existing.status = status
              existing.manual = true
            }
          }
          project.updatedAt = new Date().toISOString()
          saveJournal(state)
          return json({ ok: true })
        }
        return json({ error: 'not-found', pathname }, 404)
      } catch (error) {
        note('路由异常', { pathname, reason: String(error?.message ?? error) })
        return json({ error: 'internal', detail: String(error?.message ?? error) }, 500)
      }
    }

    let dispose = () => {}
    for (const candidate of PREFERRED) {
      try {
        dispose = ctx.webServer.register({ kind: 'prefix', path: candidate, resource })
        routePath = candidate
        break
      } catch (error) {
        note('路由前缀被占用', { candidate, reason: String(error?.message ?? error) })
      }
    }
    return () => {
      stopping = true
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      dispose()
    }
  })

  ctx.effect(() => {
    const onStatus = (sessionId, running) => {
      if (running === false) schedule(sessionId, state.config.idleDelayMs)
    }
    const off = ctx.on('api-session/status', onStatus)
    return () => {
      if (typeof off === 'function') off()
    }
  })

  let lastSync = 0
  async function syncNow(force = false) {
    const now = Date.now()
    if (force !== true && now - lastSync < 60000) return false
    lastSync = now
    try {
      const changed = await syncSessions()
      reconcile()
      if (changed) saveJournal(state)
      return changed
    } catch (error) {
      note('同步会话失败', { reason: String(error?.message ?? error) })
      return false
    }
  }

  void (async () => {
    const booted = reconcile()
    await syncNow(true)
    if (state.config.auto === true && state.backfill.state !== 'done' && state.backfill.state !== 'paused') {
      state.backfill.state = 'running'
      state.backfill.startedAt = state.backfill.startedAt ?? new Date().toISOString()
      state.backfill.total = Object.keys(state.sessions).length
      saveJournal(state)
      setTimeout(() => worker(), 2500)
    }
    resolveModel()
      .then((resolved) => {
        if (resolved !== null) note('模型就绪', { provider: resolved.provider, model: resolved.model })
        else note('模型不可用', { error: modelError })
      })
      .catch(() => {})
    note('已启动', { projects: booted.rows.length, sessions: Object.keys(state.sessions).length, route: routePath })
  })()
}
