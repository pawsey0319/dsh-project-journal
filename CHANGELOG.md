# Changelog

本插件的所有重要变更记录在此。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.6.9] - 2026-12-02

0.6.8 加上 preview 信标后，另一条反复失败的会话露出了真面目：它输出的**是合法 JSON**，
只是顶层用了 `{"topic": …, "correction": {…}}`，而不是 `{"phases": […]}`。
「不是合法 JSON」这句纠正是错的，模型每次都在「改对」，改的却是语法而不是形状。

### 修复

- **点名纠正**：新增 `hasJsonObjectWithoutPhases()` 判断「合法 JSON 但顶层没有 phases」。
  命中时把重试上限从 2 次提到 **3 次**，第三次的提示直接说清：「上次是合法 JSON 但没有
  phases，请只输出 `{"phases":[…]}` 这个形状，不要输出主题、纠正说明或任何其他字段」。
  不是这种形状的失败仍然只重试一次，不浪费额度。
- **可观测**：每次解析失败都打 `总结输出解析失败` 信标（`chars` + `wrongShape`），
  配合 0.6.8 的 `preview`，下一次出问题能直接看出是「语法坏」「形状错」还是「跑题」。

### 实测

线上那条会话在修复后 **第三次尝试成功**（`done`，`truncated: false`），实际结论是
「这个会话本身没有可归纳的阶段」——模型最终的 `phases: []` 是对的，此前三次都因为
措辞指错方向而没能走到那一步。当前 `/api/diagnostics` 的 `error` 为 0。

### 测试

- 全量 **226/226** 通过（新增 1 条：`hasJsonObjectWithoutPhases` 认形状不认语法）。

## [0.6.8] - 2026-12-02

线上有两条长会话（首轮输出 1642 / 2088 字）总结失败，报「模型输出不是合法 JSON」。
排查后发现不是模型的问题：输出撞到 2400 token 上限被**硬截断**，残片里前面的阶段对象
是完整的，但我们直接判了失败——等于把已经算出来的结果扔掉、再花一次钱重来。

### 修复

- **截断输出抢救**：`parseModelJson` 常规解析失败后走 `salvageJsonObject`——按未闭合的括号栈
  补收尾、丢掉末尾写了一半的键值对，只要抢救出的对象有非空 `phases` 就采用，并标记 `salvaged`。
- **部分归纳要可见**：抢救成功时 `record.truncated = true` + `lastError` 写明「只归纳了完整的那部分」，
  `buildState` 透出 `truncated`；面板在「总结失败的会话」块里单列一行「部分归纳 N 个」并给重试入口。
  不再把它混进失败（那会让人以为这次什么都没记），也不沉默（结尾那段确实丢了）。
- **预算放宽**：首轮 `maxTokens` 2400 → 4096、重试 3200 → 6144。上限只是「允许生成多少」，
  不生成就不计费，给足比事后重试便宜。
- **边界**：空 `phases` 数组仍是合法答案（模型认为该会话没有阶段），不算解析失败。

### 测试

- 全量 **225/225** 通过（新增 `test/json-salvage.test.mjs` 6 条：完整/围栏/带前言、三种截断形态、
  无 JSON 与空 phases 边界、抢救结果仍满足 `applySummary` 的字段要求）。
- `npm run check` 全绿（54 routes / act 98 / theme 232 / 37 files）。

## [0.6.7] - 2026-12-02

评审 t29 的 F9（low）：0.6.6 删掉 `wroteTime` 之后，`index.js` 里还留着一段解释「它为什么声明在这里」
的注释，指向一个已经不存在的变量。删掉这段注释，行为不变。

- 代码：删除 `index.js` 中那段悬空注释（无逻辑改动）。
- 测试：**219/219** 通过，与 0.6.6 逐条一致。
- `npm run check` 全绿（54 routes / act 97 / theme 232 / 36 files）。

## [0.6.6] - 2026-12-02

评审 t28 的 F8（low，整洁项）：0.6.5 把备份前移之后，`wroteTime` 变量失去了唯一的读取点，
只写不读。删掉它，行为不变。

- 代码：删除 `index.js` 中 `let wroteTime = false` 与其赋值行（无逻辑改动）。
- 测试：**219/219** 通过，与 0.6.5 逐条一致（说明这次确实是纯清理）。
- `npm run check` 全绿（54 routes / act 97 / theme 232 / 36 files）。

## [0.6.5] - 2026-12-02

0.6.4 把备份挪到了保存之前，但没挪到**赋值之前**：备份失败时接口返回 500「时间和内容都没写」，
内存其实已经改完了，随便一次空编辑就会把它落盘。评审用只读的备份目录探针复现了这条——
这跟 0.6.1 那个「拒绝了却污染内存」是同一个形状的错误，只是这次是我在修它的补丁里又犯了一次。

### 修复

- **F6（medium）备份失败时内存已被改**：`/api/phase` 的时间分支与 `repair-provenance` 现在都是
  **校验 → 备份 → 赋值 → 落盘**。备份失败在任何赋值之前返回 500，内存与磁盘都保持原样。
  新增两条回归：把备份目录设成只读后调用这两个接口，用 `/api/state`（读内存）断言值没变，
  再做一次无害编辑确认被拒绝的值不会搭车落盘。
- **F7（low）文档的备份时机清单漏了两项**：`MANUAL.md`、`README.md` 补上 `phase-time`（手动改时间）
  与 `repair-provenance`（清掉误标来源）两个备份 tag，并说明备份失败时那次操作直接取消。

### 测试

- 全量测试 **219/219** 通过（新增 2 条备份失败回归）；`npm run check` 全绿
  （54 routes / act 97 / theme 232 / 36 files）。

### 口径

- 与 0.6.0 起各版本一致：面板问答的模型调用**会计入 DSH 用量总计**（宿主唯一通道，插件无法绕过）。

## [0.6.4] - 2026-12-02

0.6.3 已把代码逐字节冻结并发布，随后第三轮评审在**同一批字节**上又查出 5 条问题
（1 high / 2 medium / 2 low），其中一条是 0.6.2 我自己引入的回归。这一版只修这 5 条，
不改任何 0.6.0/0.6.3 已验收的行为。

### 修复

- **F3（high）时间解析太宽，敲个年份就把阶段设到 1970 年**：`normalizeTimestamp` 上一版
  为兑现「接受毫秒时间戳」的文案，把任何纯数字串都当毫秒塞进 `Number()`——`2026` 变成
  1970-01-01 00:00:02、`0` 变成 epoch，`1.5` 则被 `Date.parse` 解释成「1.5 日」→ 2001-01-04。
  现在字符串只认「10–13 位整数字符串」或「`YYYY-MM-DD` 开头的 ISO 形态」，且结果必须落在
  2000–2100 之间；磁盘上读到的数字仍保持宽松（历史数据是既成事实，不该被静默抹成 null）。
- **F1（medium）修复口的备份拍在了修复之后**：`repair-provenance` 原先先 `saveJournal` 再
  `backupJournal`，备份拷到的是修复后的状态，等于没有还原点；且返回值被丢弃，备份失败仍返回 200。
  现在备份在写之前，失败即中止（500 `backup-failed`），一个字段都不改。
- **F2（medium）「写前自动备份」是空头承诺**：时间表单上写着会备份，但 `/api/phase` 编辑分支
  从来没调过 `backupJournal`。现在只要这次真的动了时间就先落一份 `phase-time` 快照，
  备份失败则整次编辑取消；纯改标题/摘要不备份（8 份轮转很快会被刷掉，真正要回退时反而没有）。
- **F4（low）标 done 自动补的结束时间绕过了倒挂校验**：`startedAt` 在未来时把阶段标成 done，
  会自动补一个「现在」的 `endedAt`，这条自动写入的路径原先不在倒挂校验范围内，能写出倒挂记录。
  现在自动补时间也算「这次编辑写了时间」，同样要过校验。
- **F5（low）修复口会抹掉模型署名**：`repair-provenance` 没有「必须本来是 `manual`」的前置，
  对一条正常总结出来的阶段调用它，会把模型的 `summaryMeta` 清成 null。现在非 manual 直接
  409 `not-manual`，一个字段都不动。

### 测试

- 新增 4 条回归直接锁住 F1/F2/F4：自动补时间必须过校验、动时间必须留备份且备份是**修改前**的状态、
  纯内容编辑不消耗时间备份额度、repair 的备份快照里仍是修复前 `manual=true` 的样子。
- 全量测试 **217/217** 通过；`npm run check` 全绿（54 routes / act 97 / theme 232 / 36 files）。

### 口径

- 与 0.6.0 起各版本一致：面板问答的模型调用**会计入 DSH 用量总计**（宿主唯一通道，插件无法绕过）。

## [0.6.3] - 2026-12-02

0.6.2 的代码没有问题，但随包发布的验收文档自己过不了自己定的 R9d-1：
`docs/ACCEPTANCE-0.6.md` 必须原样引用那组禁止措辞才能把规则写清楚，
扫描命令又把 `docs/` 一起扫了，于是规则命中了自己。这一版只动文档。

### 修复

- **R9d-1 扫描自指（文档门假阳性）**：扫描命令加 `--exclude='ACCEPTANCE-0.6.md'`，
  并在条目下写明排除理由——被判定的是面向用户的产品文档，验收文档需要引用禁用措辞来定义规则。
- **`docs/ACCEPTANCE-0.6.md:50`、`docs/EXEC-PLAN-0.6.md:61` 的措辞**：改成肯定式表述——
  要求 UI 已如实说明会计入 DSH 用量，并明确「没有新增 journal/session 记录」不能作为该次调用
  未进入宿主账本的依据。原意不变，用词不再触发禁用词表。
- **CHANGELOG 0.6.2 段缺数字与口径句**：补「全量测试 212/212 通过」与「会计入 DSH 用量总计」
  一句，使 R9d-1 的第二条命令（比对 `# pass` 与发布条目的测试数）能机械通过。

### 验证

- 全量测试 **212/212** 通过（`node --test test/*.test.mjs`）；`npm run check` 报
  54 条路由、act 97、theme 232 处 `var(--pj-*)`、发布包 36 个文件（本版只改已有文档，不增删文件）。
- R9d-1 两条命令实跑：扫描退出 0（无匹配），`awk` 输出 212 且 `CHANGELOG.md` 命中行含 `212/212`。

### 口径（面板问答的用量说明）

- 面板「问一问」不写 journal、不建会话，但它走宿主的 `llm.stream` 通道，会计入 DSH 用量总计
  （宿主侧统一记账，插件无法绕过）；界面按这个口径如实标注。

## [0.6.2] - 2026-12-02

0.6.1 在真实宿主上验手填时间时，暴露出三个我自己的缺陷，其中第一个已经写坏过一条真实数据。
这一版把它们修掉，并把「恢复被写坏的数据」这件事也做成有据可查的维护口。

### 修复

- **编辑阶段时，被拒绝的写入会污染内存（曾写坏真实数据）**：`/api/phase` 的编辑分支直接在
  `state` 的活对象上逐字段赋值，中途 `return 400` 不会回滚内存——被拒绝的值留在进程里，等下一次
  成功写入时被一起持久化。真机上因此把 `default-workspace` 一个阶段的时间改成了被拒绝的那组值
  （来源还标成手填）。现在整个分支改成「先算出改完之后的样子、全部校验通过、再一次性写入」，
  被拒绝的请求对内存零影响。新增两条回归测试，其中一条专门断言「先被拒一次、再成功改个无关字段，
  被拒的值不许搭车落盘」——只断言文件字节不变抓不到这种污染，因为当时确实没落盘。
- **倒挂校验把最该修的阶段锁死**：上一版用「提交后的样子」校验倒挂，于是历史 13 条倒挂阶段连改
  标题都会被 400 拒绝。现在只在用户这次真的提交了时间时才校验；没碰时间就不是这次编辑该管的事。
- **接口说「接受毫秒时间戳」，实现却不接受**：`normalizeTimestamp` 只把字符串喂 `Date.parse`，
  而 `Date.parse('1794562787060')` 是 `NaN`——文案比实现宽就是没兑现的承诺，而恢复真实数据时
  恰好只用得到这个形式。已支持纯数字字符串（`/^-?\d+$/`）。
- **只改时间不再冻结整条阶段**：原先手填时间会无条件 `phase.manual = true` + 摘要署名「人改」，
  等于顺手关掉了这条阶段的自动总结（`manual` 的语义就是「别覆盖我」）。现在只有标题/摘要/状态/
  下一步真的变了才置 `manual`，时间来源单独用 `timeMeta.startedSource === 'manual'` 表达。
- **新增两个维护口（界面不会调用）**：
  - `/api/phase` 的 `allowInverted=1` 允许写回倒挂值。历史数据本来就有倒挂，没有这个口子连
    「恢复原样」都做不到；错误文案会提示这个参数。
  - `/api/phase/repair-provenance?confirm=1` 撤销误标的来源标记（清 `manual`、`summaryMeta`、
    显式时间来源）。自带安全闸：任何一条修订里内容字段真的变过就 409 拒绝，不许把真实人工编辑
    当成误标清掉。

### 验证

- 全量测试 **212/212** 通过（`node --test test/*.test.mjs`）；本地闸门 `npm run check` 报
  54 条路由、act 97、theme 232 处 `var(--pj-*)`、发布包 36 个文件，与本节描述逐项相符。

### 文档

- `CHANGELOG.md` 新增本节；`README.md` 路由表补 `repair-provenance`，测试段补三组新套件。
- `docs/DEV.md` 记录这三层缺陷的现场与判据，以及一条方法论：只跑单测不会暴露「拒绝后污染内存」
  和「提示兑现不了」，因为夹具正好绕开了那两条路径。

### 口径（面板问答的用量说明）

- 面板「问一问」不写 journal、不建会话，但它走宿主的 `llm.stream` 通道，会计入 DSH 用量总计
  （宿主侧统一记账，插件无法绕过）；界面按这个口径如实标注。

## [0.6.1] - 2026-12-02

0.6.0 终验与两轮评审留下的不阻塞项收口。四条「已知限制」里修掉三条，
剩下的 G22-5b 属宿主层（URL 超长先撞 431），面板内已有本地预检，保持记录。

### 修复

- **R17g 手填时间：界面提示与真实能力对上**：倒挂阶段两个时间字段都有值，旧的
  `/api/phase/backfill-time` 直接落进「已有完整时间」分支——最该修的阶段反而被告知不用修；
  而会话里确实找不到可用事件时，`reason` 会提示「请手动改时间」，可 `/api/phase` 根本没有设置
  时间的入口，这条提示兑现不了。现在「倒挂 + 无候选」走专门的三档说明（无关联会话 / 多会话 /
  单会话也定位不了），并且详情页新增「手动改时间」表单（`startedAt`/`endedAt`）：
  留空 = 明确清成未知（来源回落到 `missing`，不是沿用旧的「手填」标签）；来源标成新的
  `manual`，与历史批量写入的 `stored` 区分开；客户端与服务端两层都拦倒挂（400 `inverted-time`）、
  解析不了的时间报 400 `bad-time`，被拒绝的写入一个字节都不落盘。手填时间也进修订历史
  （快照里补了 `startedAt`/`endedAt`，否则事后分不清那个时间是核对来的还是猜的）。
  新增 `test/time-manual-r17g.test.mjs`（9 条）与 `test/time-form-client-r17g.test.mjs`（8 条）。

- **R-22b 首字节超时不再重发同一问题**：0.6.0 里流式请求被首字节闸门判为 504 `ask-timeout` 后，
  客户端把它当成「流式没跑起来」又发一次非流式请求，同一个问题会调用模型两次、按宿主口径计费两次，
  提示也要约 8 秒才出现。现在只有两种「请求根本没建立」的情况才回退（`fetch` 抛错且未取消；
  404/405 且返回体不是 JSON，说明是老版本没有这条路由），其余非 2xx 一律解析服务端错误体直接显示，
  绝不重发。新增 `test/ask-fallback-r22b.test.mjs` 锁住行为。
- **R17g 时间倒挂不再假装正常**：历史批量写入留下的 `endedAt < startedAt`（真实数据 13 条）现在
  `phaseTimeMeta()` 返回 `inverted`、`branchStats` 给 `invertedStarts` 计数，时间线与详情页都显示
  「时间倒挂」告警 chip；详情页据此允许「按会话补齐时间」覆盖坏值——而且回填的旧值**不再被当作
  区间边界**把历史事件全部排除（否则坏数据永远修不好）。新增 `test/time-inverted-r17g.test.mjs`。
- **R-1b 可能性写入的错误码能分辨了**：`/api/possibility/add` 不再把「重复」「缺 sessionId」
  「内容非法」混成同一个 400 `duplicate-or-invalid`，现在分别是 `duplicate`、`missing-session`、
  `invalid-possibility`，`addPossibilities()` 也把跳过原因分开计数（`skipped.duplicate/invalid/missingSession`）。
- **R20-1 归档桶丢弃不再静默**：归档每阶段只留最近 20 条，0.6.0 直接 `slice(-20)`，丢了多少不留痕迹。
  现在丢弃条数累计进 `phase.possibilityArchiveDropped` 并通过 `phaseBrief` 透出，可能性页签在真的
  丢过时显示「早先有 N 条归档原文被丢弃（不可恢复）」。新增 `test/possibility-archive-r20.test.mjs`。

### 文档

- **MANUAL.md 补到 0.6.0 的功能面**：新增「时间（开始/结束）与三种来源标签、时间倒挂、同一批时间戳」概念节，
  以及 6.8 时间修法、6.9 可能性、6.10 问一问、6.11 新建阶段两种模式，外加 6 条 FAQ 与 4 条已知限制；
  手册适用版本从 0.5.1 更正到 0.6.x。
- **CHANGELOG 口径修正（评审 O-1）**：删掉容易误读成「整版未验证」的措辞，明确「已由隔离实例与真实浏览器
  自动化验收；仅以下交互未在真人手里点过」。
- **验收口径随包发布（评审 O-3）**：`docs/ACCEPTANCE-0.6.md`（A–J 共 44 条可机械判定的验收条目）
  与 `docs/EXEC-PLAN-0.6.md`（分批复现步骤）纳入 `files[]`，README 头部给出链接——验收标准不该只
  存在于开发者的工作区里。
- **发布包文件数闸门同步**：`scripts/check-docs.mjs` 的 `EXPECTED_PACK_FILES` 由 29 升到 36
  （五个新测试 + 两份验收口径）。

## [0.6.0] - 2026-12-01

八项需求（R17–R23）对应的实现，目标是「用时间把阶段串起来、让面板帮助判断要不要加问题 / 要不要改分支」。

### 新增

- **阶段时间线（R17）**：读时把混着毫秒数字与 ISO 字符串的时间统一归一，排序改为「归一 epoch + 原数组稳定 tie-break」，缺失时间排末尾而不是排在最前；每个阶段在界面上都有「开始 / 结束」两行与来源标签（会话事件 / 已存 / 缺失），不再出现没有解释的「时间未知」。新增 `GET /api/phase/backfill-time`：默认只预览，`confirm=1` 才写入并记下来源，写前自动备份。导出同步增加一行时间。
- **三栏可视化（R18）**：时间线节点按状态着色（进行中 / 已完成 / 有问题 / 有候选 / 从这里分叉，可叠加），分叉点左侧变橙色连接线；节点补 `role=button`、`aria-label`、键盘 Enter/空格与 `:focus-visible`。仍是三栏 DOM，不是卡片墙、没有画布拖拽。
- **链接与本地文件（R19）**：阶段总结、问题、下一步里的 `http(s)` 链接点击在新标签打开，本地文件路径点击走产物接口打开；URL 在中文与中文标点处截断，`../` 不生成入口。`/api/artifact/open` 改为按**本项目**根目录 realpath 校验，修掉「递归命中后跳过校验」与「用所有项目路径并集判断」两个漏洞。
- **可能性板块（R20）**：模型归纳时顺手记下「可能漏记但也许有用」的候选（也可手工补），右栏新增「可能性」页签。候选不计入未解决角标；迁回默认只出草稿，选目标二次确认后才写主线，写前备份、可撤销、留审计。每阶段 20 条 / 每项目 200 条，超限归档最旧的。
- **面板内 AI 问答（R22）**：右栏「问一问」，只在当前分支上下文里作答，走流式。不写 journal、不建会话、不向主会话发消息，关面板即清空；首字节 3s / 总时长 30s 超时给「未完成，未记录」。`q` 超过 4000 字返回 414。调用走宿主唯一的 `llm/stream` 通道，**会计入 DSH 用量总计**（宿主的 usage 记账不区分 `purpose`，插件无法绕过），界面与响应里的 `billed` 字段都如实标注。
- **新建阶段两种模式（R23）**：新建阶段时选「只记录（默认）」或「影响后续」。只记录留在时间线/导出/分支种子里但不进模型归纳上下文；影响后续以「用户意图」进入后续归纳，并可在详情页点「同时告知当前会话」——先弹确认，确认后只发一次，会话不可用就如实报错，不降级不重试。新增 `GET /api/session-steer`。

### 修复

- **分支并行隔离（R21）**：左栏「● N 未解决」与底部汇总条改为按**当前分支**统计（原来遍历全项目，会把另一条分支的问题算进来）；新增 `branchStats()`，阶段数/当前阶段/未解决/下一步/候选/产物一律基于 `branchPhases()`；`/api/artifact/prune` 支持 `branchId` 只清一条分支。
- **手动阶段的产物不再被模型覆盖**：`applySummary()` 的 artifacts 合并块原来在 `manual` 判断之外，会往人写的阶段里塞模型发现的文件，现已加保护。
- **`resequence()` 排序**：不再用 `String().localeCompare()` 排时间，ISO 字符串不会整体跑到数字后面。

### 验证

- `node --check index.js/client.js/journal-store.js` 全过；`npm test` 173/173；`npm run check` 全绿
  （53 路由 / act 94 / theme 225 处 `var(--pj-*)` / 发布包 29 个文件）。
- 新增测试：`time`(11)、`time-backfill`(7)、`time-client`(8)、`links`(16)、`possibility`(17)、
  `branch-isolation`(9)、`ask`(9)、`ask-stream`(8)、`ask-nomodel`(2)、`impact`(12)、`fusion`(7)、
  `rework-r`(8)、`rework-r2`(15)；原有 `journal-store`(20)、`routes`(24) 一并保留。
- 验收范围：0.6.0 已由隔离实例 + 真实浏览器自动化跑过 A–I 共 41 条（含新标签打开链接、可能性迁回与撤销、问答流式分块），产物见 `docs/research/journal-0.6-verify-final.md`。**仅以下交互没有在真人手里点过**：面板内的鼠标手感（过渡动画、hover 观感）、超长文本下的横向滚动、以及不同系统主题下的配色观感；这些属于观感项，不影响数据正确性。

### 修复（第一 / 二轮返工，2026-12-01～12-02）

第一轮验收的 R-1～R-5 与第二轮评审的 R-8～R-10（R-6 / R-7 维持原状，见「已知限制」）：

- **R-1 候选不再静默截断、来源不再被改写**：`/api/possibility/add`（GET + query）超过 500 字（按码点计）返回 400
  `text-too-long` 并给出实际字数，不再截断后照收；`source` 收紧为 `user` / `model` 白名单，其它值 400 `bad-source`。
- **R-2 左栏计数跟随所选分支**：项目副标题原来恒取 `activeBranchId`，切分支页签后会出现「中栏 6 节点、左栏写 3 阶段」；
  改为按当前所选分支（`branchOf[projectId]`）取 `branchStats()`。
- **R-3 提问前本地预检长度**：按 `encodeURIComponent` 后的长度在客户端预检，上限 14000 字符（低于宿主 ~16 KB 请求行上限），
  超了直接提示「问题太长…请缩短」，不发请求。
- **R-4 回填 `reason` 与候选一致**：原来先算「缺哪半边」，于是在真有候选的 dry-run 里也回「会话里没有可用时间」。
  现在 `reason` 由 `candidates` 派生，并在多会话 / 已有完整时间 / 分不清归属时分别给出对应原因。
- **R-5 归档是「有界」的，写明而不是让人误以为无损**：每阶段最多留 20 条候选，超出时只把最旧的候选移进归档，
  且归档每阶段只保留最近 20 条（再早的会被丢弃，不是无损保存）。该口径写进面板说明、README 与 DEV。
- **R-8 真流式 + 首字节闸门**：客户端 `stream=1` 并用 `getReader()` 逐块渲染；服务端在返回 `Response` 之前先拉首块，
  3 秒拿不到就回 504 `ask-timeout`（不等 provider），流内每轮检查总时长，超过 30 秒断开并写「[已停止…]」。
- **R-9 记账口径改为如实标注**：宿主 `dsh-cost-meter` 挂在全局 `llm/stream` 上、不读 `purpose`，插件无法绕过；
  因此响应改为 `billed: true` + `billedNote`，面板 / README / MANUAL / DEV 四处统一为「会计入 DSH 用量总计」，
  并把此前与该事实矛盾的旧说法全部删除。
- **R-10 fusion 真正进入上下文与下发文本**：`branchContext()` 对手动「影响后续」阶段改用融合摘要 + 影响范围 + 待确认项
  （并区分「已融合 / 未融合」）；`buildSeed()` 与 `steerTextFor()` 同样消费 fusion，种子保留用户原文并单列「模型融合后的目标」。

### 修复（第三轮返工，2026-12-02）

- **R-11 告知会话校验分支归属**：会话被挪到别的分支后，再点「同时告知当前会话」会被 409
  `branch-mismatch` 拒绝并说明两边各属于哪条分支，一条消息都不发。
- **R-12 撤销不吞掉后续编辑**：迁回之后又手改过摘要/下一步时，撤销默认 409 `edited-since-accept`，
  只有 `confirm=1` 才强制回滚，并把「回滚前现场」一并回传。
- **R-13 未知分支不再静默落主线**：显式传了不存在的 `branchId` 一律 404 `branch-missing`。
- **R-14 回填时间不跨阶段错配**：只用落在本阶段区间内、且不属于同会话其它阶段的事件；
  分不清归属时给原因、不猜，杜绝写出「结束早于开始」。
- **R-15 产物打开纳入同源门 + 危险后缀黑名单**：`/api/artifact/open` 会真的拉起系统程序，
  现在跨站请求 403，`.sh/.command/.app/.pkg/.dmg/.exe/.bat/.ps1/.jar` 等一律 400 `blocked-type`。
- **R-8c 流式不再被宿主 gzip 压成一次性返回**：ask 流响应头改为 `cache-control: no-store, no-transform`
  （宿主 `compression` 的 `shouldTransform` 唯一豁免就是 `no-transform`），逐块渲染在真实宿主上成立。
- **R-9d / R-10d 文档与预览一致性**：CHANGELOG 的记账口径与代码 / README / MANUAL 统一为
  「会计入 DSH 用量总计」；「同时告知当前会话」的确认框改为先用服务端返回的待发文本做预览，
  看到的与发出去的一致。

### 已知限制（0.6.0 当时未修；其中三条已在 0.6.1 修掉）

以下四条在 0.6.0 保持不变，都不阻断使用，也已记录在评审报告里。**R-22b / R17g / R-1b 已在 0.6.1 修复**，
本节保留原文作为当时的记录：

- **R-22b 首字节超时后会退化重发一次**：流式请求被首字节闸门判为 504 `ask-timeout` 时，客户端把它当成「流式没跑起来」，
  会再发一次非流式请求。后果：同一个问题可能调用模型两次、按宿主口径计费两次，提示大约 8 秒才出现
  （判据仍满足——界面确是「未完成，未记录」）。建议 0.6.1 把 504 `ask-timeout` 当终态直接显示，不再回退重发。
- **R17g 历史倒挂时间只如实显示、不加提示**：0.6.0 之前写入的 13 条阶段存在 `endedAt < startedAt`，
  界面会照实渲染「开始 … 结束 …」但不标异常。写路径已有防护（回填不会写出倒挂），排序键取 `startedAt` 因此顺序仍单调；
  数据不会被自动改写。建议 0.6.1 在 `phaseTimeMeta` 增 `inverted` 标记并在时间线 / 导出显示「时间倒挂（数据异常）」。
- **R-1b `source=model` 缺 `sessionId` 时仍回 `duplicate-or-invalid`**（0.6.1 已修为 `missing-session`）：`/api/possibility/add?source=model`
  不带 `sessionId` 时候选被拒，但错误码与「内容重复」共用，调用方无法区分是重复还是缺参。
  建议 0.6.1 前移到 `missing-session`。
- **G22-5b 直连 curl 超长 `q` 会先撞宿主 431**：约 1830 个汉字（URL ≈16.6 KB）时宿主在插件之前返回 431 空 body，
  插件来不及回 414。面板内已在 14000 编码字符处本地拦截，正常 UI 路径不会触发。

### 说明

- 历史阶段缺失的时间不会自动批量回填：`/api/phase/backfill-time` 一次只处理一个阶段，且要用户确认。
- 分支隔离是「不互相改写」，不是「同步」：两条线的阶段编号、当前阶段、未解决计数各自独立。
- R-6 / R-7 维持 0.6.0 之前的行为，未在本版改动：「旧数据推断」标记仍只出现在右栏检视器（时间线卡片不显示）；
  `applySummary()` 在模型输出含新阶段时仍会把上一个进行中的手动阶段置为 `done`（只改状态与结束时间，不改内容）。

## [0.5.3] - 2026-11-23

修复「打开会话」一直失败。这不是一个纯前端问题，而是三条环境差异叠加：

### 修复

- **打开会话区分三种状态**：`openSession` 只对客户端已连接 workspace 里的会话有效。现在先直接打开；失败时对非未归属项目尝试 `openWorkspace(projectId)` 再重试一次（复用客户端空白会话，不新建内容）；仍失败再按服务端事实给出可执行提示——已归档的会话提示去侧栏「已归档」恢复，客户端未加载的提示先切到该项目打开一次。
- **会话标记**：右栏「会话」标签里，已归档的会话显示灰色「已归档」chip，已丢失的显示「已丢失」，点之前就能判断可不可以跳。
- **`uiWorkspace` 按需获取**：不再在 `apply(ctx)` 时缓存服务对象，改为点击时现取，避免插件加载顺序导致服务长期为 null。
- **新增 `GET /api/session-live?sessionId=`**：返回 `{ok,sessionId,known,alive,archived}`；`/api/state` 的会话行也带 `alive`/`archived`。README 路由表同步（45 条）。

### 说明

- 「打开会话」只是导航：跳回产生该阶段的那条对话，用于核对总结、查看原话或继续工作，不修改任何数据。
- 归档是 DSH 侧边栏的既有语义；本插件只做标记与提示，不替用户恢复。

## [0.5.2] - 2026-11-19

只加文档，不改代码。新增面向新用户的操作手册，并把它随发布包一起分发。

### 新增

- **`MANUAL.md`（使用手册，20 节）**：五分钟上手、三个入口、界面地图、六个核心概念、首次打开、日常操作（改阶段/补问题/加下一步/开会话/开产物/刷新）、开分支重做（fork 承接、合并/撤销/放弃/删除、上限）、迁移两步与错位建议、删除=真实裁剪与回收站/永久删除、备份恢复、两种搜索、导出、重新归纳、数据卫生、设置、键盘与无障碍、横幅优先级与角标、数据与隐私、FAQ 10 条、已知限制。
- README 顶部加「新手上路」链接；README 目录结构补 `MANUAL.md`。
- `files[]` 增加 `MANUAL.md`，发布包由 15 个文件变为 16 个（`scripts/check-docs.mjs` 的 G4 断言同步为 16）。

## [0.5.1] - 2026-11-19

修 0.5.0 的两个可见问题（用户：「新建阶段左边的按钮看不清因为颜色，右边按钮…点击展不开」）。

### 修复

- **主按钮白底白字**：DSH 没有 `label-on-brand` token，且品牌色是单色系（浅色主题近黑 `#0f1115`、深色主题近白 `#f9fafb`）；`迁移` 用品牌色填充后，深色主题下变成白底白字。改为描边式主按钮（透明底 + 品牌色文字/边框），实测对比度 17.45:1（深色）/ 18.08:1（浅色）；`--pj-on-accent` 同时改为跟随底色的 `var(--pj-bg)`，供仍使用实心品牌色的角标使用。
- **`⋯` 菜单展不开**：菜单原先渲染在 54px 高的顶栏内部，`.pj-settings{max-height:calc(100% - 70px)}` 相对顶栏解析成负数，整个菜单被夹成 12px 高、内容全被裁掉。菜单移出顶栏、挂到面板层（`.pj-menu`，`top:58px;right:12px;width:200px;z-index:40`），实测 200×228 正常展开。

## [0.5.0] - 2026-11-18

界面与信息架构重做（用户：「ui 排版以及逻辑性太差，重新设计 ui」）。三栏：左项目 / 中阶段时间线 / 右阶段检视器；顶栏只留标题、分支页签、搜索、状态、迁移、新建阶段、⋯ 与关闭。设计见 `docs/superpowers/specs/2026-11-18-journal-ui-redesign-design.md`，对照稿见 `docs/mockups/journal-ui-redesign.html`。

### 新增

- **三栏布局**：`224px / 1fr / 360px`，面板 1360×880（小屏按 96vw/92vh 收）。左栏项目名 + 「未解决/下一步」计数，底部固定「回收站 / 数据卫生 / 设置」入口；中栏阶段时间线，节点只留序号、标题、一行摘要与角标（问题 / 下一步 / 产物 / 会话），主线已走过部分折叠成一行；右栏检视器按「详情 / 问题 / 下一步 / 产物 / 会话 / 修订」分页。
- **打开即定位**：打开面板自动选中当前阶段；阶段消失时回退到当前阶段。
- **顶栏搜索**：过滤当前项目的阶段（命中问题或总结时显示片段）；左栏搜索只过滤项目名。
- **横幅一次一条**：优先级 `error > journalError > 失败会话 > 一致性 > 错位建议 > 迁移中 > 未汇总`，其余折叠为「另有 N 条」；`notice` 改成右下角 toast。
- **Esc 分层**：右栏在设置/回收站/数据卫生页时，Esc 先回阶段检视，再按一次才关面板（`ESC_LAYERS` 新增 `panePage` 一层，单测同步）。
- **迁移流程**：顶栏「迁移」先选会话（当前项目 + 未归属，可搜），左栏出现「迁到这里」，底部确认条，只有点确认才执行。
- **主题 token**：新增 `--pj-bg/--pj-surface/--pj-border/--pj-accent/--pj-warn/--pj-danger`，`check-theme` 覆盖 190 处 `var(--pj-*)`。

### 变更

- 删除旧的单面板 `ProjectDetail` / `PhaseCard` / `MigratePicker` 组件（约 500 行），阶段操作改由检视器承担；`act()` 计数 85 → 79。

### 修复

- **布局返工**（用户首轮「排版全乱了」）：设置页不再复用菜单浮层类，改用 `.pj-settings-page`（回到文档流）；三栏从固定网格改为 flex + `1100/850/650px` 三档断点；列统一 `min-width:0` 与独立滚动；全局 `box-sizing:border-box`；顶栏与 tab 可换行；迁移确认条回文档流；长文本安全换行；弹窗限宽高并内部滚动。800×600 下中栏由 184px 提升到 342px。
- **样式热更失效**（第二轮「按钮挤成一堆、颜色分不清」）：HMR 只重载 JS，已注入的 `<style id="pj-style">` 不会更新，导致 0.5.0 结构套着 0.4.0 样式。`ensureStyle()` 改为内容不一致时原地重写。

### 未做（下一轮）

- 两层面板弹窗的 scoped 焦点陷阱（当前仍是面板级平铺）；浅色主题只保证 token 正确，未做完整浅色视觉。

## [0.4.0] - 2026-11-18

并入此前未单独发布的 0.3.0–0.3.2 改动（0.3.3 只存在于未提交的工作树，没有单独发过版），并落地「回来能看懂 / 打开不卡 / 键盘与浅色 / 库要干净」四个方向。
设计见 `docs/superpowers/specs/2026-11-18-journal-optimization-design.md`，验收逐条对照见 `docs/DEV.md`。

### 新增

- **阶段作者可追溯（B）**：`phase.summaryMeta` 记录这段进展是谁写的、什么时候写的。四态 `by: model|user|restore|unknown`，模型侧还记 `model`/`provider`/`sessionId`/`seq`，回退记 `restoredFrom`。写入点三处：自动归纳（`applySummary`，`manual` 阶段不覆盖）、手改（`/api/phase`，内容真变才写）、回退（`/api/phase/restore-revision`）。旧 journal **不补字段**：读时只计算 `inferred: true` 的兜底（`phaseBrief`），磁盘上不会出现 `summaryMeta`（因此也不升 version）；缺字段时面板与导出都标「旧数据推断」。
- **阶段卡片作者行**：`SummaryMetaLine` 显示「作者：模型（provider/model） · 时间」或「作者：你」「作者：回退 · 回到 xx 那一版」。
- **修订历史按需拉取**：面板首屏仍显示 `state` 带来的最近 5 条，「查看全部 N 条」走新增的只读 `GET /api/phase/revisions`（最近 20 条，新→旧）；`state` 体积不因此变大。
- **失败横幅与重试**：只统计 `state==='error'` 的会话，逐条给「重试」；`skipped` 单独列出原因、不给按钮。`/api/summarize?retry=1` 只对 `error` 生效（清失败计数、不动事件游标），其它状态回 `400 not-retryable`。
- **孤儿项目记录治理（E）**：只读 `GET /api/project/orphans`（永不列出「未归属」）；`GET /api/project/delete?projectId&confirm=1` 只删 journal 里的项目记录与分支索引，不动项目目录、不碰 workspace 表，删前 `backupJournal('manual')`；七类拒绝（`confirm-required` / `bad-request` / `reserved-project` / `project-in-workspace` / `project-has-sessions` / `project-path-in-workspace` / `project-missing`）。设置抽屉新增「数据卫生」小节。
- **迁移入口常显（D7）**：项目页头部新增「迁移会话…」，选中会话后再点左侧目标项目，不再依赖会话行 hover。
- **`npm run check` 三道文档/交互/主题闸门**：`scripts/check-docs.mjs`（README 版本、路由表、act 计数与代码同步；发布包内无 `docs/` 时降级为只校验 README 并 exit 0）、`scripts/check-act.mjs`（onClick 必须包 `act()`、`window.prompt` 为 0、7 类 aria 标记齐全）、`scripts/check-theme.mjs`（规则体直连 `--dsw-alias-*` 为 0、别名后不跟写死 hex fallback）。`npm run check` 串行跑三道，已加入发布前检查；`files[]` 增加 `scripts/*`（发布包 15 个文件）。

### 变更

- **`/api/state` 支持 ETag/304（C）**：响应头带 `ETag`（按顶层 key 增量算 sha1，跳过 `generatedAt`/`beacons`，不做整树深拷贝）；`If-None-Match` 命中回 `304` 且无 body。客户端把上次的 ETag 作为 `If-None-Match` 回传，5 秒轮询先看状态码，304 时零解析、不 setState 数据，只在 `window.__pjDebug.stats` 累加 `notModified`。
- **轮询改为条件刷新**：页面 `visibilitychange` 到 hidden 暂停、回到 visible 立刻补一次；编辑态（阶段/问题/下一步/分支改名/开分支/确认框/挂载会话/迁移会话）暂停；`refresh()` 做 in-flight 去重 **+ 300 ms 合并窗口**（窗口内重复刷新只记 `stats.coalesced`），后台静默刷新不再置 `loading`（不会每次闪「加载中」），连点「刷新」也只发一次请求。
- **主题 token 层（D）**：`.pj-root` 定义 19 个 `--pj-*` 语义 token（`text`/`border`/`surface`/`accent`/`warn`/`success`/`danger`/`hover`/`on-accent`…），它们的 fallback 改成系统色关键字（`Canvas`/`CanvasText`/`GrayText`/`ButtonFace`/`LinkText`），规则体 122 处改用 `var(--pj-*)`；硬编码深色 rgba 换成 `color-mix(in srgb, var(--pj-*) N%, transparent)`，内联 `#3f6f5a`/`#4c6ef5`/`#7a5a2e` 等也全部收进 token。
- **键盘与无障碍（D）**：面板 `role="dialog" aria-modal`，Esc 分层关闭（设置 → 弹层 → 确认 → 阶段编辑 → 问题编辑 → 挂载 → 新建阶段 → 下一步 → 改名 → 迁移 → 面板），搜索框内的 Esc 在 capture 阶段被拦下（有词清词、无词失焦），**不会关掉面板**；Tab 焦点限制在面板内，关闭后焦点回到打开前的元素；通知/错误区加 `aria-live`/`role=alert`，设置与迁移按钮加 `aria-pressed`/`aria-expanded`。
- **`journal.json` 仍是 version 3**：`summaryMeta` 是可选字段，旧文件读时迁移即可，不升 v4（旧版本读到多出来的字段会自动忽略，降级安全）。

### 修复（独立验收后）

- **真实浏览器拿不到 304**：`fetchState()` 之前只计算 ETag、从不回传 `If-None-Match`，304 分支在真机上是死代码。现在记住 `store.lastEtag` 并在下一次请求带上（`cache: 'no-store'`）；实测面板打开后 30 s 内 6 次请求全部 304、`stats.notModified=6`。
- **搜索框里按 Esc 会关掉整个面板**：document capture 阶段的 Esc 处理没有识别搜索框，面板级 `stopPropagation` 来不及执行。现在先判 `closest('[data-pj-search]')`：有词只清词、无词只失焦，两种情况都不关面板。
- **100 ms 双击「刷新」仍发两次请求**：in-flight 去重只能挡住「上一次没回来」。新增 300 ms 合并窗口（`REFRESH_WINDOW_MS`），窗口内只累加 `stats.coalesced`。
- **`/api/state` p50 6.012 ms 超阈值**（复验 6.15 ms / 450 KB；阈值按设计 §14 Q7 放宽为 p50 ≤ 8 ms，作为已接受偏差）：`stateEtag` 对 400 KiB body 做 `structuredClone` 太贵，改成按顶层 key 增量喂 sha1。采样口径写清楚：t8 真机 40 次采样 p50 5.18 ms，t9 复验 20 次采样 p50 6.152 ms（450 KB body），设计 §14 Q7 因此把阈值放宽到 p50 ≤ 8 ms；304 侧 p50 2.876 ms / body 0 B。
- **`summaryMeta` 兜底被写进磁盘**：`migrateJournal` 曾在加载时补字段，把加载时刻写成推断时间。现在兜底只在 `phaseBrief` 读期给出，磁盘上不出现该字段（用例断言两次 `loadJournal` 后文件内容不变）。
- **文档与实现口径再次漂移**：README 备份口径（每类 tag 各 8 份）、未归属会话「是否新增阶段由模型判断」都已对齐实现，并加进 `check-docs` 断言（反向自测：写回旧口径会 FAIL）；`docs/DEV.md` §4.6 硬约束补齐第 15/16 条。
- **Release 资产名对不上**（已定方案）：`npm pack` 对 `@pawsey0319/…` 产出 `pawsey0319-dsh-project-journal-<版本>.tgz`，而发布资产统一用**去 scope** 的 `dsh-project-journal-<版本>.tgz`——上传前先改名（`gh release upload` 用 basename 作资产名）。README 下载链接用去 scope 名，`check-docs` 第 7 条断言「发布资产名 = pack 名去掉 `pawsey0319-` 前缀」并保留 15 文件断言。
- **古法皮肤场景记为环境限制**：隔离实例里 gufa bundle 能加载但 DOM 里没有 gufa 节点、插件自报 `gufa-none`，覆盖层无法复现，因此没有写「已验证」；常显迁移入口 + 迁移成功路径已实测（`docs/DEV.md` §4.17.5）。

### 修复（发布前评审 findings 清账，t10）

t6 代码评审 PASS（无 blocker/high）后留下的 9 条 findings 已在发布前清完：

- **F1/D2 文档自相矛盾**：`summaryMeta` 的「读时补齐」表述删掉，统一为「读时只算 `inferred`、磁盘不写字段」——与 `migrateJournal`/`phaseBrief` 的实现一致。
- **F2 304 收益说法夸大**：304 仍会写一次 `stats` 触发一次轻量重渲，文档与代码注释都改成「省的是序列化 + 网络 + 解析与随之而来的整树重渲」。
- **F3 客户端行为没有仓库内测试**：抽出 `conditionalHeaders` / `shouldCoalesceRefresh` / `decideEscAction` 三个纯函数，用例并入 `test/routes.test.mjs` 尾部（直接抽 `client.js` 源码执行，并断言三处调用点确实接了纯函数；不另开文件是为了不破坏「发布包 15 个文件」的断言）。
- **F4 原型链键**：`/api/project/delete` 与 `/api/phase/revisions` 增加 `Object.hasOwn` 校验，`projectId=__proto__`/`constructor` 返回 404 `project-missing`，不返回 `ok`、不写备份。
- **F5 无作者信息也写 `summaryMeta`**：`applySummary` 只在拿到非空模型名时写字段，否则留空由 `phaseBrief` 读期推断。
- **F6 采样数字**：p50 同时标注 t8（5.18 ms）与 t9（6.152 ms）两次采样与 8 ms 阈值来源。
- **F7 测试条数**：`docs/DEV.md` 两处 27/27 改成当前 44/44。
- **F8 导出没有作者行**：`/api/export` 每个阶段标题下加「作者：模型（model） · ISO 时间 / 作者：你 / 作者：回退 · 回到 … 那一版 / 作者：未知 · 旧数据推断」，与面板 `SummaryMetaLine` 同口径。
- **F9 只读接口有内存副作用**：`/api/project/orphans` 不再调 `reconcile()`（它会就地 `ensureProject`），改为只读 `workspaceRows()`；并加回归用例锁住「处理块里不出现 `reconcile(`」。
- **发布资产名（D1）**：README 下载链接、`check-docs` 第 7 条、本文件、`docs/DEV.md` 统一到「pack 用实际名、上传前改名为去 scope 的 `dsh-project-journal-0.4.0.tgz`、README 用去 scope 名」。
- **`files[]`（D4）**：`docs/DEV.md` 里「12 个文件」改成 15 个并列清单（含 `scripts/*`、两个测试文件）。

### 测试

- `node --test test/*.test.mjs` 44/44（journal-store 20 + routes 24）。新增用例：`phaseBrief` 兜底 `inferred` 且不回写、`migrateJournal` 幂等、`applySummary` 写 `summaryMeta` 且不覆盖 `manual` 阶段；`/api/state` ETag/304、`/api/phase/revisions`（含 400/404）、`/api/project/orphans`、`/api/project/delete`（六类拒绝 + 成功时先备份、只动 journal、workspace.json sha256 不变）；发布前补：导出作者行、`__proto__`/`constructor` 拒绝且不写备份、`orphans` 处理块不调 `reconcile()`、`applySummary` 缺模型名时不写 `summaryMeta`。C5 条件请求头 / C8 300 ms 合并窗口 / D4 Esc 分层三个纯函数做成了可直接单测的纯函数，用例**从 `client.js` 直接抽源码执行**（不是另抄一份实现），并断言三处调用点确实接了纯函数；为守住「发布包 15 个文件」这组用例放在 `test/routes.test.mjs` 尾部，没有另开文件。
- `node scripts/check-{docs,act,theme}.mjs` 全绿（`docs: ok (44 routes, act 85, version 0.4.0)` / `act: 85 wrapped, 1 allowlisted` / `theme: ok (122 var(--pj-*), 19 tokens)`）。
- 版本 0.3.2（工作树）→ 0.4.0。

## [0.3.2] - 2026-11-18

修 O-1：导出里的推测条目要能按「未解决/已解决」对账。

### 修复

- **导出正文推测两态**：此前正文对所有无原话的问题统一打 `[推测]`（含已解决的），而头部只数 `status==='open'` 的推测，读者会以为一堆已处理的推断还挂着。现在正文按状态分 `[推测·未解决]` / `[推测·已解决]`，有原话的仍是 `[未解决]` / `[已解决]`。
- **头部与正文自洽**：头部改为「推测 N 条未解决 / 共 M 条（无原话，不计入未解决；其中已解决 M-N 条）」；导出末尾新增一行「统计」，把头部数字与正文三种标签的计数并排写出（`[未解决]×a / [推测·未解决]×N / [推测·已解决]×M-N`），同一文件即可对账。
- **面板同步**：PhaseCard 的推测折叠区标题补「未解决 x / 已解决 y」，与导出同一口径。

### 兼容

- 只改呈现与统计口径，不改任何 journal 记录；`open`（evidenced）、`openAll`、`openInferred` 与 `open + openInferred == openAll` 均不变，徽标/tooltip/版本对照数值不动。

## [0.3.1] - 2026-11-18

J-01 + J-02：把「未解决」收敛成单一口径，并让面板头部直接点名待汇总会话。

### 修复

- **J-01 未解决口径分叉**：面板徽标 151（只有原话的）与 tooltip/导出/版本对照 240（含模型推测）同屏并存。`evidenceReport().problems` 现在给 `{ total, open, openAll, openEvidenced, openInferred, evidenced, inferred }`，`open` 收敛为 evidenced 口径，恒有 `open + openInferred == openAll`；侧栏徽标与 tooltip、项目头/项目行、导出、`/api/branch/diff` 四处消费方都读 `open`，推测一律单独计数（tooltip「另有推测 N 条，无原话，不计入未解决」、宽栏徽标「含推测 N」、项目行「含推测 M」、版本对照单独「推测 分支 x / 主线 y」chip）。
- **J-01 导出侧**：`/api/export` 头部「未解决问题 <evidenced> · 推测 N 条（无原话，未计入未解决）」，正文无原话条目不再写 `[未解决]`；`/api/branch/diff` 的 `openProblems` 改 evidenced 口径，新增 `openProblemsAll` 与 `inferredProblems`。
- **J-02 缺口不点名**：面板头部原来只有一个「待汇总 N」。新增 `gapSummaryText()`：标题优先、无标题回落 `未命名会话·<sessionId 末 8 位>`，只列前 3 个，其余折叠为「另有 N 个」；仍是按钮，点击展开每条的游标与最近汇总时间。

## [0.3.0] - 2026-11-18

可信度整修：面板不再「看起来完成了其实没做」。对应 `docs/verify/journal-panel-review.md` 的六条问题。

### 修复

- **回填诚实化**：`/api/state` 新增 `summary{total,summarized,never,stale,skipped,pending,coverage,gaps}` 与逐会话 `summaryState`（`summarized|never|stale|skipped`，附 `cursorSeq`、`lastSummarizedAt`、`dirtyAt`）；面板头部显示「已汇总 X/Y」，点开列出 never/stale 缺口，`state:'done'` 不再作为「已汇总」的等价物；`backfill` 增 `done/candidates/complete`，历史会话（cursor 为 -1 或停在旧游标）会被重新列为候选，不再因 `backfill.state==='done'` 被永久跳过。
- **引文强制与 inferred 口径**：prompt 明确「problems 每一项都必须带 quote（用户原话片段），没有原话就不要输出这一项——推测内容不允许写进 problems」；存储层新增 `problemConfidence()`（有原话 evidenced、无原话 inferred），`/api/state` 给 `evidence{problems{...}, quoteCoverage}`；面板把无原话条目移出主列表、收进「推测 N 条（无原话，不计入未解决）」折叠区，不再计入未解决。
- **产物失效可见可清**：`phaseBrief()` 增 `artifactStatus:[{name,path,exists}]`，面板把不存在的产物置灰加删除线，并给「清理失效 N」按钮（`/api/artifact/prune`，支持 `dry=1` 只统计）；导出仍列记录，但不再假装文件都在。
- **真探活取代假 ready**：`model.ready` 不再是「进程内有没有缓存」，而是真调一次 provider（`/api/model-probe`，`maxTokens:8`，8s 超时，成功缓存 60s）；`providerState` 区分 `ok|unreachable|unverified|unknown`，超时与不可达分别给出原因，面板如实显示「模型不可达（provider:unreachable）」而不是「未就绪」。
- **软删收口**：删除阶段在存储层写 `status:'deleted'` + `deletedAt` + `statusBeforeDelete`（恢复时还原原状态），不再只靠 `deletedAt` 过滤；旧 journal.json 读入时自动归一（有 `deletedAt` 没 `status` 的补 `deleted`，反之回滚），迁移幂等且保留原始字段。
- **CSRF 同源校验**：写路径（config/backfill/summarize/branch/phase/problem/artifact/trash/backup/migrate 等）在资源入口校验来源——`sec-fetch-site: cross-site|same-site` 直接拒，`Origin`/`Referer` 的 host:port 必须等于 `Host`（`localhost` 与 `127.0.0.1` 互认），缺头放行（curl 本机脚本不受影响）；拒绝时 403 `{ok:false,error:'cross_origin_rejected'}` 并记 note「写操作被拒」。

### 测试

- `node --test test/*.test.mjs` 27/27（store 16 + routes 11）；隔离 harness 覆盖 health/state/export/prune/CSRF 与旧 journal.json 读时归一。
- 版本 0.2.5 → 0.3.0。

## [0.2.5] - 2026-11-18

补掉 R1，并把分发方式从 npm 改为 GitHub Release（npm 侧有 2FA / 组织策略限制，本项目不为此开例外）。

### 修复

- **R1：journal.json 不存在但仍有 `.corrupt-*` 时不再静默**。此前 `loadJournal()` 走 ENOENT 分支直接返回空 journal，不扫残留损坏副本，面板显示 0 个项目而可恢复数据就在旁边。现在该分支同样查 `pendingCorruptBackups()`，未恢复的残留会置 `journalError.reason = 'corrupt-backup-present'`；已被恢复记录覆盖的旧副本仍不误报。
- 新增两条单测：「`journal.json` 完全不存在、只剩 `.corrupt-*` → 仍提示」「`journal.json` 不存在但恢复记录已覆盖 → 不误报」。

### 变更

- **分发路线**：不再通过 npm 发布。安装改为 ① git clone + 本地路径 `install_bundle`；② `link:` 到 profile；③ 下载 GitHub Release 的 `dsh-project-journal-0.2.5.tgz` 解包后本地安装。README 顶部与安装章节已按此重写，并明确「按版本号 install_bundle 会 404」。

## [0.2.4] - 2026-11-18

修复 F-08：v0.2.3 的「重启后仍会告警」并不成立——损坏启动时 `.corrupt-*` 确实写了，但宿主紧接着把空壳写回 `journal.json`；下次启动文件可解析，`loadError` 归零，横幅消失、阶段静默丢失。J-06 的「不静默清空」此前只覆盖单次会话。

### 修复

- **F-08 损坏后重启仍提示**：`loadJournal()` 启动时扫描 `DIR` 下的 `journal.json.corrupt-*`（只读文件名/大小/mtime，不读内容），只要存在未被恢复记录覆盖的条目，就重新置 `journalLoadError({ original, file, at, reason: 'corrupt-backup-present' })`，`/api/state` 横幅随重启恢复。判定不看 `journal.json` 的 mtime——它会被启动时的空壳写回刷新得比损坏文件更新，正是 F-08 的成因；改为与恢复记录比较。
- **恢复记录**：`restoreBackup()` 成功后除 `clearJournalLoadError()` 外再写 `journal.last-restore.json`（`recordRestore()`）；此后 mtime 不晚于该记录的 `.corrupt-*` 视为已覆盖，重启不反弹；恢复之后的新损坏（mtime 更新）仍会提示。
- **dismiss 语义不变**：`GET /api/journal/dismiss-error?confirm=1` 仍只在会话内按 `journalError.at` 隐藏，不落盘；重启后重新提示，直到恢复或再次忽略。
- **诊断可见**：`/api/diagnostics` 新增 `corruptFiles: [{ path, bytes, at }]`，面板横幅之外的排查入口。
- **文案如实**：`client.js` 横幅改为「重启后仍会提示，直到用备份恢复或再次忽略」；README 限制第 12 条、CHANGELOG 同步。

### 测试

- `journal-store.test.mjs`：新增「残留 `.corrupt-*` 且未恢复 → 重新置错（`corrupt-backup-present`，含 original/bytes）」「恢复记录之后不反弹；比恢复记录更新的新损坏会再次提示」，并把「显式 clear 后重新加载」改成断言会重新置错（只有恢复记录才持久）。
- `routes.test.mjs`：新增「残留 `.corrupt-*` 时启动即重新提示 + diagnostics `corruptFiles`」「dismiss 按 `.at` 会话内忽略、重复点无害」「从备份恢复后写恢复记录、清横幅且再次 load 不反弹」，共 25 条用例（14 store + 11 route）。

## [0.2.3] - 2026-11-17

把 0.2.2 之后的 corrupt-journal 横幅维修（F-04/F-05）正式发版，并补上客户端「知道了」按钮（F-06）——此前 CHANGELOG 已描述该交互，但 `client.js` 与 v0.2.2 完全相同、并没有按钮，属文档先行的失实，本次补齐。

### 修复

- **J-06 后续**：`journal-store.js` 保留导出 `clearJournalLoadError()`，但 `saveJournal()` 不再把它当恢复信号（此前按「写回含真实内容」清除，仍会把自动归纳、reconcile 空壳写回误判为恢复）。现在只有显式路径清警告：① `index.js` 的 `restoreBackup()` 成功 `saveJournal(state)` 后清空底层 loadError——恢复一份**合法但 0 阶段**的备份同样清零，因为坏文件已被覆盖，这条是持久的；② 新增 `GET /api/journal/dismiss-error?confirm=1`：把「用户点了知道了」记为**会话内**状态（内存里的 `loadErrorDismissedAt`，不落盘、不用 localStorage），`/api/state` 与 `/api/diagnostics` 的 `journalError` 在已 dismiss 时返回 `null`，但底层 `.corrupt-*` 文件、日志与 loadError 原样保留；下次启动重新 load 出错误时（新的 `.at`）会重新告警。单测覆盖「自动归纳式写回不清 + 显式 clear 才清」，另用临时 HOME 端到端验证损坏启动 → dismiss → 恢复 0 阶段备份的完整链路。

### 新增

- **F-06 横幅补「知道了」按钮**：`client.js` 的 `journalError` 横幅现在渲染「知道了」按钮，`onClick` 走 `act('dismiss-error', …)` → `GET /api/journal/dismiss-error?confirm=1` → 成功后 `refresh()`；请求失败落入面板错误条（`操作失败：…`）。语义与服务端一致：只清会话内的面板视图，`.corrupt-*` 文件、日志和底层 loadError 保留，重启后仍会告警。

### 文档

- README 安装说明中「那里没有 `test/`」的失实理由改为限定表述：按**方式 A**（本地路径 `install_bundle`）装出来的是拷贝副本、不是开发副本（没有 git 历史），**方式 B** 的 `link:` 直接指向 clone、二者是同一份；两种安装都没有开发依赖，测试请在 clone 目录跑（`files[]` 含 `test/*`，安装副本确实带测试）。
- CHANGELOG 中 J-13 条目改为与 0.2.2 README 一致：补充本地路径 / `link:` 安装说明；包未上架 npm 前按版本号 `install_bundle` 会 404。

## [0.2.2] - 2026-11-17

docs only：更正 npm 上架状态说明（`npm publish` 需要 2FA，当前未上架任何版本），无代码变更。

### 文档

- README「安装」：删除「已发布到 npm 时…」条件句与不存在的 `install_bundle target="@pawsey0319/dsh-project-journal@版本号"` 命令，改为明确说明「npm 尚未上架 npm（发布需要 2FA）」，并给出当前可用路径——先 clone 仓库，再按本地路径安装或 `link:` 到 profile；英文 quick start 同步。

## [0.2.1] - 2026-11-17

可用级维修：按 `docs/research/journal-final-audit.md` 的审查结论逐条修复（J-01…J-18），数据格式保持 journal **version 3** 兼容，无需手动迁移。

### 修复

- **J-01（blocker）清空回收站必然 500**：`index.js` 调用 `rmSync` 却没有从 `node:fs` 导入，回收站非空时返回 `{"error":"internal","detail":"rmSync is not defined"}`（回收站为空反而 200，导致「一按就错」）。清理逻辑抽到 `journal-store.js` 的 `purgeTrash()` 并补齐导入，路由只负责标记与保存；新增路由回归用例覆盖「回收站非空时清空返回 ok」。
- **J-02（high）导出 Markdown 混入回收站阶段**：`/api/export` 先过滤 `deletedAt` 再按分支排序，标题编号按活阶段重排（不再出现「阶段 4」而正文只有 3 段、`### 1.` 重复），头部注明「另有 N 个回收站阶段未导出」。
- **J-03（high）永久删除阶段后会话永久消失**：hard delete 遍历全部会话清 `phaseIds`，并清除 `hiddenBy` 指向该阶段的 `hidden/hiddenBy`；`syncSessions()` 额外自愈历史数据里悬空的 `hiddenBy`，会话回到项目与「未归属」并重新参与自动归纳。
- **J-04（medium）一致性横幅常驻误报、一键修复恒 0 条**：检查与修复共用 `consistencyIssues()`（软删除阶段仍算「存在」），修复返回 `changed/remaining/noop`，面板据此提示「已修正 / 没有可自动修正的项 / 还剩 N 处」。
- **J-05（medium）未归属会话迁移丢阶段**：会话不在任何 workspace 行时把「未归属」当作隐式来源项目，阶段随会话一起迁移，不再留下指向不存在阶段的悬空指针。
- **J-06（medium）journal.json 损坏被静默清空**：解析失败（含顶层非对象）先把原文件另存为 `journal.json.corrupt-<时间戳>`，`journalLoadError()` 暴露给 `/api/state`、`/api/diagnostics` 与面板横幅，提示可从备份恢复。
- **J-07（medium）错误面直接抛内部异常串 / config 无数值校验**：客户端新增「错误码 → 中文文案」映射并挂 `error.code`（`internal` 等不再原样显示，原始 detail 只进诊断）；`/api/config` 数值参数改为 `Number.isFinite` + 区间校验，越界或非数字保留原值并返回 `ignored`。
- **J-08（low）删除分支静默丢弃空阶段**：分支内所有阶段统一软删除进回收站（有内容的阶段仍隐藏相关会话），不再有阶段「既看不见也恢复不了」。
- **J-09（low）分支会话计数含隐藏会话**：`sessionCount` 过滤 `hidden`。
- **J-10（low）旧备份恢复后结构滞后**：`/api/backup/restore` 在保存前执行 `migrateJournal()`，恢复 v1/v2 备份后立即是当前结构。
- **J-11（low）`exports` 缺 `./package.json`**：补上映射，便于工具读取包元数据。
- **J-14（info）幽灵项目不可见**：`/api/diagnostics` 增加 `projectsTotal` / `projectsVisible`。
- **J-18（low）诊断看不到路由异常**：`/api/diagnostics` 增加 `routeErrors`（最近 5 条「路由异常」信标）。

### 文档

- **J-12** README 删除不存在的 `docs/images/*.png` 截图占位表，改为说明「本包不附带截图」及原因（`docs/` 不在 `files[]` 里）。
- **J-13** 安装说明补充本地路径 / `link:` 安装方式；包未上架 npm 前按版本号 `install_bundle` 会 404，0.2.2 已从 README 移除该命令。
- **J-15** 限制清单写明：自动归纳会改写阶段标题/摘要/下一步，只有 `manual: true` 的阶段不被覆盖。
- **J-17** `act()` 调用点计数修正为 72（中英文 README 两处）。
- 其余审查项（如 J-16 轮询去重）与完整复现步骤、验证记录见 `docs/research/journal-final-audit.md`。

### 测试

- `npm test` 18/18：新增 `test/routes.test.mjs` 8 条 Host 路由回归（临时 `HOME` + 手写夹具，不读写真实 `~/.dsh/project-journal`），并在存储层单测补充 `purgeTrash()` 与「损坏 journal 另存」两条。
- `node --check index.js client.js journal-store.js` 全部通过。

## [0.2.0] - 2026-11-17

首个公开发布版本：包名改为 `@pawsey0319/dsh-project-journal`，独立仓库发布（不再随 `@local/*` 内部包分发）。

### 新增

- **进展分支与阶段重做（R10）**：任意阶段可「从此阶段开分支」，分支首节点标记 `↺ 重做`，阶段在分支内独立编号；主线永不被覆盖。分支可标注 `active` / `merged` / `abandoned`，已合并可「撤销合并」（阶段按 `mergedPhases` 退回原分支）。
- **承接上下文开分支**：默认调用 `sessionController.fork({ sessionId, atSeq })` 把该阶段所在会话分叉到阶段结束的 turn 边界（`snapToTurnEnd` 兜底），新会话继承此前的全部对话历史；`fork` 不可用时降级为「空白会话 + 可编辑文字种子」，并把 `warning: fork-failed` 写进分支记录与面板错误条。
- **回收站**：删除阶段改为软删除——记录进回收站可恢复，该阶段的产物文件移到 `~/.dsh/project-journal/trash/<projectId>/<phaseId>/`，相关会话标记 `hidden`；恢复时文件原路移回、会话恢复可见；永久清除需 `confirm=1` 二次确认。
- **备份与恢复**：迁移、删除阶段、撤销合并前自动备份 `journal.json`（必要时连同 `workspace.json`）到 `~/.dsh/project-journal/backups/`，滚动保留 8 份；设置抽屉与 `/api/backups`、`/api/backup`、`/api/backup/restore` 可查看/立即备份/恢复。
- **阶段修订历史**：手改阶段记录改前/改后快照（最多 20 条，卡片显示「手改 N」），可「回到这一版」（`/api/phase/restore-revision`）。
- **「接下来」一等字段**：每阶段带 `nextSteps`（≤6 条、每条 ≤120 字），项目顶部汇总当前阶段的下一步；`active` 阶段为空时用未解决问题兜底生成；手改后整组保护，不被自动总结覆盖。
- **检索与导出**：面板顶部搜索框对「阶段标题/摘要/下一步/问题陈述与处理/分支名」即时过滤并直达项目与分支；项目页「导出 MD」导出含分支、阶段、问题与处理、下一步、产物的 Markdown。
- **产物 chip 可点开**：`GET /api/artifact/open?projectId=&name=` 在项目目录内解析文件名/相对路径并 `open`，拒绝目录穿越与跨项目路径，找不到时给明确提示；`/api/phase/rescan` 可补扫阶段时间窗内的产物。
- **一致性体检与修复**：面板显式列出「会话指向不存在阶段」「阶段列着不存在/跨项目会话」，`/api/consistency/fix` 一键清理。
- **会话归属体检**：会话 `cwd` 指向另一个已登记项目时，项目顶部给出提示与一键「迁到「X」」（复用迁移事务）。
- **手工补问题记录**：`/api/problem` 支持问题/处理/状态的增改删，写入即 `manual=true`，进入面板、导出与未解决统计。
- **未归属会话也有阶段**：`unassigned` 桶按会话自身目标归纳 1–3 个阶段；`/api/reproject?rebuild=1` 先重置游标再重读，避免「已总结过 → 增量 0 → 永远没有阶段」。
- **英文 locale**：新增 `locale/en.json`，插件名与描述随 DSH 界面语言切换（面板内文案目前仍为中文，属已知限制）。

### 修复

- **面板点击被「古法编程」覆盖层劫持**：面板改为 portal 到 `body` 自己的宿主并置顶（shell.overlay 容器 z-index 较低，子元素抬 z-index 压不住古法挂在 body 上的浮层），portal 宿主幂等归位；古法 `mode=1` 时给出非侵入提示 `.pj-notice`；不跨插件调用 `window.__GUFA_CODE__`。独立验证覆盖 10 类控件（会话 chip、关闭、改阶段、删除、开分支、下一步、筛选、设置、回收站、迁移）全部命中本插件处理器，无古法跳转。
- **`act()` 覆盖**：面板内的交互动作统一经 `act()` 包装，产出 `ui:<action>` 诊断信标并把异常收敛为面板错误条，使「点了没反应」可被定位；纯 UI 状态切换保持轻量不打点。
- **空分支导致面板「看起来点不动」**：`activeBranchId` 指向已放弃/零阶段分支时自动归 `main`（`setBranchStatus`、`migrateJournal` 加载、客户端 `branchSelected` 三处），避免 0 张阶段卡时连「改阶段/重做」按钮都没有。
- **分支会话计数虚高**：`sessionCount` 按「项目 + 分支」双过滤，主线不再显示项目全部会话数。
- **`window.prompt` 空操作**：所有需要输入的交互改为内嵌 input/textarea（`StepForm`、`BranchRename`），不再出现「点了既不弹窗也不报错」。
- **fork 拒绝 `atSeq must be a completed-turn boundary`**：`snapToTurnEnd` 找 `turn/end` 边界，按 `[snapped, atSeq, undefined]` 依次重试 `fork`。
- **会话列表与游标**：`listSessions()` 正确 `await`；会话 seq 0 基 → 游标初值 `-1`；`sessionController.prompt` 第二参传 `AbortSignal`。
- **迁移重复阶段**：阶段随会话一起迁移（源项目释放、共享阶段在目标项目克隆并换 id），不再新建「迁入 · 会话名」占位阶段。
- **旧 journal 迁移**：读取 v1/v2 数据时自动补 `main` 分支与 `branchId`，并修正非 active 的 `activeBranchId`。
- **会话记录虚高**：`syncSessions()` 在拿到非空会话列表时 prune 掉 DSH 已不存在（删除/归档）且未被阶段引用的记录。

### 变更

- 包名：`@local/dsh-project-journal` → **`@pawsey0319/dsh-project-journal`**，仓库独立为 `pawsey0319/dsh-project-journal`（MIT）。插件本身与 `dsh-agent-suite` 无关，不并入该套件。
- 数据文件 `~/.dsh/project-journal/journal.json` 升到 **version 3**（`projects.branches[]`、`phases.branchId`、`sessions.branchId`、`projects.activeBranchId`、`phases.sourceSessionId/sourceSeq`），旧数据读时自动迁移。
- 面板入口与槽位稳定为：`shell.overlay`（面板）、`sidebar.footer.action`（按钮）、`sidebar.workspaces.session.row.action`（会话行「移入项目」）。
- 写接口统一为 **GET + query**（DSH `webServer` prefix 路由只服务 `GET`/`HEAD`），文档见 README §6。

### 文档

- 修正重载说明：本插件由 bundle 自带 patch 插入，`plugin_manager action=set_plugin target="include:dsh-project-journal"` 会返回 `unaddressable`；改为 `action=set_bundle target="@pawsey0319/dsh-project-journal" enabled=false/true` 或直接重启 DSH。
- 修正信标保留条数：内存环形 40 条、`/api/state` 返回末 12 条、诊断接口末 8 条，不落盘。
- 修正 pnpm 用法：DSH 用 corepack 管理 pnpm，命令写作 `corepack pnpm install`。
- 修正 README §5「数据与隐私」的信标口径（原写「最近 12 条」）：与限制 #4 统一为内存环形最多 40 条、`/api/state` 返回末 12 条、诊断接口返回末 8 条，均不落盘。
- 修正「开发与测试」的快速开始路径：原 `cd plugins/dsh-project-journal` 是 monorepo 视角，公开仓库根目录即插件包根，改为「在插件包根目录执行」（clone 后为 `cd dsh-project-journal`）。

## [0.1.0] - 2026-11-16

首个可用版本（R9「项目进展阶段链与会话迁移」）。

### 新增

- **项目阶段链**：按 DSH workspace 汇总项目下全部会话，由模型把会话归纳成「目标变化/交付节点」级别的阶段（标题 ≤16 字、摘要 ≤180 字、状态、时间范围、来源会话、产物线索），不按会话轮次切分。
- **问题档案**：每阶段记录「问题陈述 + 用户原话引用 + 处理方式 + 已解决/未解决」；`quote` 必须是该会话用户原话的连续子串，否则丢弃（防模型编造）。
- **增量总结**：会话 idle 25s（可调）且新增可总结事件 ≥3 时触发，只把游标之后的新增内容 + 已有阶段摘要发给小模型；无新增不写库。模型返回非法 JSON 时会话标失败、队列继续、可重试。
- **历史一次性回填**：按项目串行推进，进度可见、可暂停、重启后续跑；只读本项目会话、只写本项目。
- **一键迁移**：会话行「移入项目」→ 选目标项目 → 确认；同时改 live `workspace` domain 的 `sessionIds`、journal 的 `projectId`、以及该会话名下的阶段；写前自动备份。
- **手动修正优先**：阶段标题/摘要与问题条目可手改，`manual` 字段保护，自动总结不覆盖。
- **设置抽屉**：模型 provider/model、自动总结开关、回填进度与开始/暂停、立即总结。
- **存储**：`~/.dsh/project-journal/journal.json`（原子写 + 滚动备份），`/api/health`、`/api/state`、`/api/export` 等 HTTP 面。
