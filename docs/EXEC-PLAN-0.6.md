# journal 0.6 执行计划（DeepSeek-V4.1-Flash-内部）

> 规则：按批次执行；每批完成验证后再进入下一批。不得改验收指标，不得把未确认开放问题当成实现决定。每批提交可独立回滚的 commit/patch。

## 批次 0：基线与夹具

- **目标**：确认当前代码、测试和宿主端口，建立只读 journal 副本。
- **文件/函数**：不改产品代码；新增测试夹具仅放 `/tmp/journal06-*`。
- **操作**：`cp ~/.dsh/project-journal/journal.json /tmp/journal06-before.json`；`lsof -nP -iTCP -sTCP:LISTEN | grep node` 找端口。
- **验证**：`node --check plugins/dsh-project-journal/index.js && node --check plugins/dsh-project-journal/client.js && node --check plugins/dsh-project-journal/journal-store.js`；`npm test --prefix plugins/dsh-project-journal`（若无脚本则记录并运行 `node --test`）。
- **预期**：三文件语法通过，现有测试全绿；失败则停止并回滚本批，不修改实现。

## 批次 1：时间归一与排序（R17）

- **目标**：修复 number/ISO 混排、时间未知口径和稳定排序。
- **改动**：`journal-store.js`：新增 `normalizeTimestamp`、`phaseTimelineTime`、`phaseTimeMeta`；重写 `resequence` 的比较器（timelineAt 数值 + 原索引稳定 tie-break）；`phaseBrief` 返回 `startedAt/endedAt/timeMeta`。`index.js`：导出 `summaryMetaLine` 与状态输出统一显示缺失标签；新增只读回填预览/确认路由（确认写前备份）。`client.js`：时间线同时渲染开始/结束/来源 chip，number 先格式化。
- **参考**：`journal-store.js:387-426,720-781`、`index.js:173-182,741-754`、`client.js:758-763,948-956,2168-2171`。
- **验证**：隔离 HOME 夹具构造 number/ISO/null 各 3 条；运行 `node --test test/time*.test.js`；`node --check` 三文件；curl `GET /api/state` 检查 `timeMeta`。
- **预期**：排序不依赖字符串字典序；缺失显示“时间未知”，推断同时显示“旧数据推断”；旧字段仍存在。
- **失败处理/回滚**：只回滚本批 commit；不得运行真实回填写接口；若来源冲突，返回候选不写入。

## 批次 2：三栏时间线视觉（R18）

- **目标**：在现有三栏中加入节点、轻量连接线、分支与状态语义。
- **改动**：`client.js` 时间线节点/分支前缀渲染和 CSS token；保留右栏分页、左栏项目筛选；加入 `aria-label`、键盘 focus-visible；不引入 iframe、画布拖拽或卡片墙。
- **参考**：synapse 证据 `docs/research/journal-0.6-facts.md:233-310`；现有三栏约束 `docs/PRD.md:526-541`。
- **验证**：`node --check plugins/dsh-project-journal/client.js`；宿主端口由 `lsof` 得到后打开面板，截图保存 `/tmp/journal06-r18.png`；浏览器点击项目→阶段→分支，检查节点顺序与 aria。
- **预期**：同一屏仍为左/中/右三栏；节点可点击，当前分支突出；无第二张卡片墙。
- **失败处理**：视觉失败只回滚 CSS/渲染批，不回滚批次 1 数据协议。

## 批次 3：URL 与文件打开（R19）

- **目标**：文本中的 URL 可安全跳转，本地路径仅在允许根目录内可打开。
- **改动**：`client.js` 新增 `renderRichText` token 扫描，覆盖 summary/problem/quote/resolution/nextSteps；URL `<a target=_blank rel=noopener>`；路径按钮调用 `openArtifact`。`index.js:2352-2377` 收紧递归命中：`realpath` 后再次校验 `project.path` 单根，拒绝 NUL、空名、`..`、symlink 越界；结构化 403/404。
- **验证**：Node 夹具测试 URL 粘中文、中文标点、query/fragment、路径边界；`node --test test/links*.test.js`; curl `artifact/open` 对项目内、项目外、symlink、`../` 四种样例；真实浏览器点击 URL 和文件按钮，证据截图/响应保存 `/tmp/journal06-r19-*`。
- **预期**：URL 逐字保留且新标签打开；越界永远 403/404，不调用 `open`；项目内文件返回 `{ok:true,path}`。
- **失败处理**：发现宿主无可点击端口时，保留 curl + harness 证据并记录降级，不硬编码端口。

## 批次 4：可能性板块（R20）

- **目标**：记录候选信息并可确认迁回主线。
- **改动**：`journal-store.js` phase 默认 `possibilities:[]`，接收 model/user 来源，归一化每阶段20/项目200并归档最旧、branch 过滤；`index.js` 在总结 JSON schema 与手工入口接收候选，新增 list/draft/accept 路由（写前备份、二次确认、幂等、审计）；`client.js` 右栏“可能性”页签、来源/时间/分支、默认草稿、目标选择与二次确认。
- **参考**：需求原话 `docs/research/journal-0.6-brief.md:10-11`；被丢弃信息 `docs/research/journal-0.6-facts.md:403-516`。
- **验证**：分别提交模型/用户候选，夹具测试每阶段21、项目201、最旧归档、来源缺失拒绝、候选不计 open count、草稿确认前后 diff、accept 重复点击幂等；`node --test test/possibility*.test.js`; UI 点击候选→草稿→目标→二次确认，保存响应与 journal diff `/tmp/journal06-r20-*`。
- **预期**：候选默认不改变 summary/problems/nextSteps；迁回先写 draft，用户二次确认后才写选定目标，保留 source/time/sourceCandidate/target 审计。
- **失败处理**：冲突写 draft，不覆盖；回滚本批不触及分支数据。

## 批次 5：分支隔离（R21）

- **目标**：计数、候选、上下文、产物裁剪与写入全按 branch。
- **改动**：`client.js:808-822` 改为当前 branch 计数；`journal-store.js` 所有 phase 派生统计统一 `branchPhases`；`index.js` artifact prune/回收检查携带 branchId；跨分支只在 diff API 显式读取。
- **验证**：`HOME=/tmp/journal06-home node test/branch-isolation.test.js` 构造主线阶段四+分支阶段四；断言主线 JSON 前后字节级相同、两边 open/inferred/possibilities 独立；真实 UI 切换分支查看角标。
- **预期**：两个不同阶段四可并行；任何一侧新增/关闭/候选/计数不影响另一侧。
- **失败处理**：发现 global count 漏点时停止后续批，修复后重跑；不使用全项目 `phaseContext` 作为归纳输入。

## 批次 6：面板 AI 问答（R22）

- **目标**：不进入主会话、不写 journal/session 的独立真流式问答；成本按宿主真实计账并如实展示。
- **改动**：`index.js:696-745` 的 ask streamed 分支改为读取 `stream=1` 并在 `askChunkStream` 内实现首字节≤3s、总时长≤30s闸门；`client.js:453` 改为请求 `/api/ask?...&stream=1` 并按 chunk 渲染。读取插件设置 provider/model，使用 `resolveModel` + `ctx.llm.stream`，不调用 `sessionController.prompt`。不得尝试绕过宿主 cost-meter；UI 文案为“不写 journal/session，但会计入 DSH 用量”。
- **参考**：`docs/research/journal-0.6-facts.md:668-792`；取证 `dsh-cost-meter/lib/index.js:4104-4128`、`lib/billing-stream.js:40-95`、`/tmp/asar06/dsh-llm-index.js:2360-2371,2506-2510`；宿主仅 GET/HEAD，URL 总长约16KB。
- **验证**：stub 返回3 chunks并断言请求含 `stream=1`、逐块顺序、首 chunk>3s中断、总时长>30s中断；`node --test test/ask*.test.js`; journal/session hash不变，cost-meter 日/月总计按宿主增加、UI 已如实说明会计入 DSH 用量；q超长返回414。
- **预期**：问题/回答不进 journal/session/beacons/diagnostics；真流式；成本不做不可行的绕过。
- **失败处理**：provider 不可达显示未完成，不落盘；不改用 sessionController。

## 批次 7：新建阶段两种模式（R23）

- **目标**：新增只记录/影响后续，影响后续采用融合结构而非原文注入。
- **改动**：`client.js:1662-1701` 增 impact 单选与“同时告知当前会话”确认按钮；`index.js:1379-1417,2318-2321` 校验/写入 `impact`，新增确认后 steer/等效 prompt 路由及失败状态；`journal-store.js:666-690` 的 branchContext、`index.js:1003-1025` 的 buildSeed、`index.js:1635-1637` 的 steerTextFor 必须消费 `fusion`，fusion 缺失才回落 title/summary 且标记“未融合”；`applySummary` 对 manual 阶段不吞并，artifacts 亦保护。
- **参考**：`docs/research/journal-0.6-facts.md:796-915`。
- **验证**：API 夹具缺省 impact→record_only、非法值400；stub 调用 branchContext/buildSeed/steerTextFor，断言正常路径文本来自 fusion 且不含原始 summary，fusion 缺失才出现“未融合”回落标记；总结模型返回同名阶段不改变手动阶段；默认路径 steer 计数为0；点击按钮后确认 steer 计数仅增1，取消/重复/会话不可用均不发送；真实 UI 两路径各创建一阶段并查看上下文预览。
- **预期**：旧客户端行为兼容；“新建会话”仅是新建阶段；当前会话仅逐次手动确认后受影响，不记忆选择、不批量。
- **失败处理**：会话不可用/未运行/prompt 失败返回结构化错误并保持原阶段；回滚仅本批。

## 批次 8：集成与发布

- **目标**：全量回归、文档和 CHANGELOG 口径一致。
- **验证命令**：`node --check plugins/dsh-project-journal/{index.js,client.js,journal-store.js}`；`npm test --prefix plugins/dsh-project-journal`；`bash scripts/smoke.sh`（若存在）；静态 `grep -R "sessionController.prompt"` 确认 ask 未复用；`git diff --check`。
- **预期**：旧测试全绿，新增测试全绿，smoke 全绿；任何失败都不得发布。
- **回滚**：保留批次 0 journal 副本；按批次逆序回滚，不删除用户 journal。
