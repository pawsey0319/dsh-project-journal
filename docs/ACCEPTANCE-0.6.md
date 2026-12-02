# journal 0.6 验收计划

- 执行者：DeepSeek-V4.1-Flash-内部。
- 指标由本文件固定，执行方不得降低、替换或用主观描述代替。
- 证据目录：`/tmp/journal06-acceptance/`；每步保存命令、stdout/stderr、HTTP body、截图或 hash。
- 宿主端口不得硬编码：先执行 `lsof -nP -iTCP -sTCP:LISTEN | grep -E 'node|DeepSeek|Harness'`，再用发现的端口；找不到端口时，降级为隔离 HOME 单测 + curl 夹具并记录 `HOST_UNAVAILABLE`。

## A. 基线与回归门

1. `node --check plugins/dsh-project-journal/index.js plugins/dsh-project-journal/client.js plugins/dsh-project-journal/journal-store.js`：三条均 exit 0。
2. `npm test --prefix plugins/dsh-project-journal`（无脚本则 `node --test`）：既有测试全部通过，新增测试无失败；任一失败即 BLOCKED。
3. `git diff --check`：0 whitespace error；journal 原文件 hash 在只读验收中不得变化。

## B. R17 时间线（至少两项）

1. 隔离 HOME 造 number startedAt、ISO startedAt、null startedAt、number/ISO endedAt 各 3 条，运行 `node --test test/time*.test.js`。通过指标：排序按归一化 epoch 与原数组稳定 tie-break；不得按 `String().localeCompare()`；同一时间戳不伪造先后。
2. 浏览器真实点击路径：打开 journal 面板→选择项目→点击至少 5 个阶段节点→逐项读取“开始/结束/来源”。通过指标：每节点均显示开始与结束两行；缺失字段显示“时间未知/未结束”，推断字段同时显示“旧数据推断”；number 时间不得出现空 chip 或“—”。截图 `/tmp/journal06-acceptance/r17-timeline.png`。
3. `curl "$BASE/x-journal/api/state"` 与导出接口：JSON 保留旧 `startedAt/endedAt` 字段并新增 `timeMeta`；缺失时间导出不得静默消失，至少出现“时间未知”。
4. 回填预览→确认一阶段：确认前 journal hash 不变；确认后只改目标阶段并写 source/backup；冲突候选不得自动写入。

## C. R18 三栏可视化（至少两项）

1. 浏览器点击左栏项目、中央阶段、分支 tab。通过指标：仍只有左/中/右三栏；中央节点按 seq/timeline 顺序，当前分支有唯一突出样式；不出现 iframe、自由拖拽画布或卡片墙。截图 `/tmp/journal06-acceptance/r18-three-columns.png`。
2. 自动化 DOM 检查：节点具有 `aria-label` 和 `:focus-visible` 样式；键盘 Tab 可到每个阶段操作；颜色语义至少 active/done/problem/possibility 四类且存在文字状态，不依赖颜色单独表达。

## D. R19 链接与文件（至少两项）

1. 夹具文本覆盖 `https://example.com/a?q=1#x中文`、URL 后黏中文标点、`~/x/a.md`、`/tmp/a`、`../escape`。运行链接 token 单测。通过指标：URL 逐字保持、CJK/标点不吞入 URL；合法 URL 生成 `target="_blank" rel="noopener noreferrer"`；`../escape` 不生成可点击文件按钮。
2. 真实浏览器点击：在阶段 summary/problem/quote/nextSteps 中点击一个 URL。通过指标：新标签 URL 与原文逐字一致；截图与页面 tab 证据保存 `/tmp/journal06-acceptance/r19-url.*`。
3. 真实浏览器点击文件 artifact“打开”。先 curl/检查返回 `{ok:true,path}`；通过指标：项目 root 内文件调用成功；项目外、symlink 越界、NUL、`..`、空 name 返回 403/404，且测试日志无 `open` 执行。
4. 若宿主无端口，保存 curl + harness 路径证据并标 `HOST_UNAVAILABLE`，不能宣称点击通过。

## E. R20 可能性（至少两项）

E20-1. 分别提交模型候选与用户手工候选；创建 21 条候选/阶段并跨项目累计至 201 条。通过指标：每阶段最多 20、项目最多 200；超限只归档最旧并保留归档审计，不静默删除；每条最多 500 字，缺 source/session 候选拒绝。
E20-2. UI 右栏→可能性→候选→默认进入草稿→选择摘要/问题/下一步→二次确认。通过指标：二次确认前主线 summary/problems/nextSteps 字节不变；确认后候选 `status=accepted`、source/time/sourceCandidate/target 审计齐全；重复点击幂等（第二次不新增记录）。
E20-3. open count/未解决角标夹具：possibility 不计入 `open` 或 `openInferred`。

## F. R21 分支隔离（至少两项）

1. `HOME=/tmp/journal06-branch node test/branch-isolation.test.js`：主线四阶段、从阶段二分支、两边各新增“阶段四”。通过指标主线 JSON 前后字节完全相同；两边 phase seq、currentPhase、summary 写入、同名去重互不影响。
2. 浏览器切换两个分支：通过指标问题/推断计数、possibilities、下一步角标各自变化；另一分支数字不变。保存 `/tmp/journal06-acceptance/r21-branches.png`。
3. 产物隔离夹具：分支 A 独占 artifact 删除不会删除/移动分支 B 引用；共享 artifact 不得进入回收站。

## G. R22 面板 AI 问答（至少两项）

G22-1. stub provider（来自插件 provider/model 设置）返回 3 个 text chunks；UI 请求 URL 必须含 `stream=1`，按到达顺序逐块渲染。通过指标：首字节时间≤3s；请求不创建 session、不调用 `sessionController.prompt`，journal/session 文件 hash 不变；`beacons/diagnostics` 不出现 q/答案；UI 显示“不写 journal/session，但会计入 DSH 用量”。
G22-2. 首字节闸门：stub 延迟首 chunk 至 >3s。通过指标：流式请求在首字节超时后中断，显示结构化“未完成，未记录”，不继续渲染；journal/session 不变。
G22-3. 总时长闸门：stub 持续输出超过 30s。通过指标：达到总时长上限后中断并显示结构化失败；journal/session 不变，取消后不追加文本。
G22-4. 宿主记账降级取证（待用户确认）：调用前后读取 cost-meter 日/月总计或账本条目，确认该 llm.stream 被计入、且 UI 已如实说明会计入 DSH 用量；不得以「没有新增 journal/session 记录」为由推断该次调用未进入宿主账本。
G22-5. q 超过 4000 字或 URL 总长接近 16KB：返回 414/400 并提示缩短问题；不得截断成另一问题。

## H. R23 新建阶段模式（至少两项）

H23-1. 浏览器新建阶段（即用户所称“新建会话”）→选择“只记录”。通过指标保存 `impact=record_only`；后续归纳/开分支上下文不含该阶段原文；时间线、导出、分支种子仍可见。
H23-2. 新建阶段→选择“影响后续”。通过指标请求保存 `impact=affect_future`；默认模型输入仅含结构化意图并输出 `fusion`，原文不拼接；stub 分别调用 `branchContext`、`buildSeed`、`steerTextFor`，断言正常路径文本包含 fusion 字段值且不包含原始 summary；在未点击“同时告知当前会话”且未确认前，session/steer 调用计数为 0（默认不进会话）。
H23-3. 点击“同时告知当前会话”→出现确认文案→确认。通过指标仅确认后 steer/等效 prompt 调用计数增加 1；取消不调用；不记忆选择、不批量发送。会话不可用/未运行/prompt 失败显示原因且调用计数不增加。
H23-4. fusion 缺失兼容：stub 删除 fusion 后，三处消费只允许回落 title/summary 原文并必须附“未融合”标记；旧客户端不传 impact：API 按 `record_only`；非法 impact 返回 400；模型同名阶段 applySummary 不吞并手动阶段，manual 内容和 artifacts 保持不变。

## I. 交付判定

- A–H 各条均通过，且证据目录完整；任一 P0（时间错序、跨分支写入、路径越界、问答留会话记录）失败则整体 BLOCKED。
- 允许 `HOST_UNAVAILABLE` 仅用于真实浏览器路径，但对应隔离单测/curl 必须通过，且不得把降级证据写成浏览器通过。
- 验收完成后运行 `git diff --check` 和全量测试；保存最终报告 `/tmp/journal06-acceptance/report.md`。

## J. 第三轮返工追加（2026-12-02）

**G22-1b（流式不被 gzip 压掉）**
- **准备**：用 `lsof -nP -iTCP -sTCP:LISTEN` 查隔离宿主端口；设置 `BASE`、`PROJECT_ID`、`JOURNAL`、`SESSION_DIR`。stub provider 每隔 150ms 发一个可辨认的文本块，共 3 块，响应体小于 1024B。
- **命令**：`curl -fsSN -D /tmp/journal-ask.headers -o /tmp/journal-ask.body --max-time 30 -H 'Accept-Encoding: gzip' --get "$BASE/x-journal/api/ask" --data-urlencode "projectId=$PROJECT_ID" --data-urlencode 'q=stream-fixture' --data-urlencode 'stream=1'`
- **命令**：`node --input-type=module -e 'const u=new URL("/x-journal/api/ask",process.env.BASE);u.search=new URLSearchParams({projectId:process.env.PROJECT_ID,q:"stream-fixture",stream:"1"});const t=performance.now(),r=await fetch(u,{headers:{"Accept-Encoding":"gzip"},signal:AbortSignal.timeout(31000)});if(!r.ok)throw Error(r.status);const rd=r.body.getReader(),chunks=[];for(;;){const {done,value}=await rd.read(),ms=performance.now()-t;if(done){console.log(JSON.stringify({encoding:r.headers.get("content-encoding"),chunks,totalMs:ms}));break}if(value.length)chunks.push({ms,bytes:value.length})}'`（先 `export BASE PROJECT_ID`）。
- **快照**：两次请求前、后各运行 `python3 -c 'import hashlib,pathlib,sys; j,s=map(pathlib.Path,sys.argv[1:]); assert j.is_file() and s.is_dir(); ps=[j,*(p for p in s.rglob("*") if p.is_file())]; [print(p,hashlib.sha256(p.read_bytes()).hexdigest()) for p in sorted(ps)]' "$JOURNAL" "$SESSION_DIR"`，分别保存为 `before.sha256`、`after.sha256`，两次均须退出 0。
- **PASS**：两条请求命令均退出 0；curl 响应头 `Cache-Control` 含 `no-transform`，且 curl 和 Node 均无 `Content-Encoding` 或值为 `identity`；Node 至少两次在不同时刻读取非空块，首块 ≤3000ms、读完 ≤30000ms；`cmp before.sha256 after.sha256` 返回 0，stub 的会话创建调用增量为 0，原 G22-1 的界面逐块渲染仍须通过。否则 **FAIL**。

**R9d-1（记账口径一致）**
- **命令**：`(cd plugins/dsh-project-journal || exit 1; p='不进账[本簿]|不写(入)?(成本)?账本|不记账|不计账|零成本|不(计入|纳入).*(用量|成本|账本)'; a=0; grep -nEi "$p" README.md MANUAL.md CHANGELOG.md || a=$?; b=1; if test -d docs; then b=0; grep -RnEi --include='*.md' --exclude='ACCEPTANCE-0.6.md' "$p" docs || b=$?; fi; test "$a" -eq 1 && test "$b" -eq 1)`
- **命令**：`(cd plugins/dsh-project-journal && node --test --test-reporter=tap > /tmp/journal-npm-test.log 2>&1 && awk '/^# pass [0-9]+$/{p=$3;n++} /^# fail [0-9]+$/{f=$3;m++} END{if(n!=1||m!=1||f!=0)exit 1;print p}' /tmp/journal-npm-test.log && grep -nE '[0-9]+/[0-9]+|[0-9]+[[:space:]]*(项|条|个).*(测试|通过)' CHANGELOG.md)`；从 grep 输出定位当前发布条目的全量测试数字。
- **PASS**：扫描命令退出 0（无匹配、无读取错误）；当前发布条目明确写「会计入 DSH 用量总计」；测试命令退出 0、`# fail 0`、当前发布条目的全量通过数等于 `# pass`（写作 `N/N` 时两个数字都须相等）。缺数字、数字不符或任一检查不成立均为 **FAIL**。
- **说明**：扫描范围排除本验收文档自身（`--exclude='ACCEPTANCE-0.6.md'`）。它必须引用这些禁止措辞才能把规则定义清楚，扫到自己属于假阳性；被判定的是面向用户的产品文档（README / MANUAL / CHANGELOG / 非验收类 docs）。

**R10d-1（steer 预览与实发一致）**
- **操作**：用隔离 fixture，令 `phase.summary` 与 `fusion` 含不同标记，并安装 spy 捕获服务端实际送入会话的 steer 文本。打开浏览器 Network，点击「同时告知当前会话」但不确认；从该次 `/x-journal/api/session-steer` 的预览响应（`dryRun=1` 或返回 `confirmRequired`）读取 `text`；从确认框中仅预览正文节点读取 `textContent`。
- **操作**：记录此时 spy 调用数；点一次确认，读取 spy 新调用的实际文本及调用数。将响应文本、DOM 正文、实发文本与前后计数原样保存为 `steer.json`，字段分别为 `server`、`preview`、`sent`、`before`、`after`；不 trim、不规范化空白。
- **命令与 PASS**：`node -e 'const a=require("node:assert/strict"),x=require("./steer.json");a.equal(typeof x.server,"string");a.ok(x.server.length);a.equal(x.preview,x.server);a.equal(x.sent,x.server);a.equal(x.before,0);a.equal(x.after,1)'` 退出 0 为 **PASS**；取不到任一原始值或任一断言失败均为 **FAIL**。

以上条目不得降低既有 A–I 的任何指标。
