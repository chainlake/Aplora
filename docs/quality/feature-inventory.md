# Feature Inventory（功能清单 v1）

> 生成方式：逐文件只读勘察路由与组件代码 + Playwright 实际访问验证。
> 实测（2026-10-26）：`vite dev` 启动正常，`official-runtime-smoke` 3 用例在
> chromium-1280 全过；`auth.setup.ts` 无账号时正确回退 OIDC stub。
> 凡预期行为无法从代码确定的，一律标 **待确认**，汇总见 §8，确认前不写用例断言。
> P0 = 核心链路（登录→上传→对话+引用→图表→存 Dashboard→SQL→Trace/Canvas）。

## 1. AI Agent（AGENT-001…042，路由 `/p/:projectId/agent`）

- **AGENT-001** · composer 发送（thread.aui.tsx + use-official-runtime.tsx）· Enter/点击发送 → 用户气泡落定 + SSE逐token + URL自动adopt `?thread=`。API: POST /api/ai-chat/stream-v2（legacy备选POST /api/ai-chat/stream）。状态: loading/流式/空/error/中断；发送门控`GET /api/ai-chat/status`+已选模型；无角色差异（服务端鉴权待确认）。**测试: 已有E2E official-runtime-smoke**。P0
- **AGENT-002** · composer附件上传（gateway-attachments.ts）· 回形针/拖拽多文件并行XHR → 201后随下轮发送；图片canvas压缩，HEIC/超10MB/非法类型拒。API: POST/DELETE /api/ai-chat/files。状态: uploading/error/发送中吞Enter。无角色差异。测试: 未覆盖。P0
- **AGENT-003** · 附件移除与预览（attachment.aui.tsx）· 移除=未完成abort XHR/已完成调DELETE；图片预览拼content URL。API: DELETE/GET /api/ai-chat/files/:id(+/content)。状态: pending/complete/incomplete。测试: 未覆盖。P1
- **AGENT-004** · 听写（thread.aui.tsx ComposerAction，capability门控）· 麦克风→POST转写回填composer。API: POST /api/ai-chat/transcribe。无角色差异。测试: 未覆盖。P2
- **AGENT-005** · @mention（mention-picker/context-bar）· @按钮+cmdk列表(files/knowledge/tables逐级钻取）→ chip+resolveMentions随包发送。API: workspace/files/recent/知识库/explorer三源+stream-v2 mentions[]。状态: 各源loading/empty。测试: 仅resolve逻辑有单测。P1。**待确认**: 键入@是否触发；编辑掉@名后不误pin已确认不误。
- **AGENT-006** · 停止生成（发送按钮变停止块）· abort SSE → cancelled+thinking interrupted+pending tool标Stopped。API: AbortController/runtime.thread.cancel。测试: 未覆盖（smoke不断言cancel）。P0
- **AGENT-007** · 重试（Retry按钮+trace行内重试）· official按userMessageId reload；legacy按keepMessageCount截断重发。API: 复用stream-v2。状态: error/interrupted/stall超时。测试: 未覆盖。P0
- **AGENT-008** · 用户消息编辑（Edit→Update/Cancel）· 截断该轮后重发。API: 同上。状态: 流式禁编辑。测试: 未覆盖。P1
- **AGENT-009** · 复制（消息footer+代码块+SQL块）· clipboard写文本，失败降级。无后端。测试: 未覆盖。P2。**待确认**: 长文本有无折叠。
- **AGENT-010** · 导出Markdown（…菜单/面板头）· 全thread转md下载。无后端。**待确认**: 面板头入口是否保留；空thread菜单是否禁用。测试: 未覆盖。P2
- **AGENT-011** · 跟进建议chips（follow-up-suggestions.aui.tsx）· 按上轮形态生成≤3条，点击即发。无后端。测试: 未覆盖。P1
- **AGENT-012** · 空thread欢迎区（ThreadWelcome）· 整页干净欢迎；停靠面板自带prompts（**待确认条目**）。测试: 未覆盖。P2
- **AGENT-013** · 模型选择器（model-context.tsx）· 分组菜单切换modelId下轮生效。API: GET /api/ai-chat/models。状态: loading/空禁用。**待确认**: 服务端是否按权限裁剪列表（代码无角色分支）。测试: 未覆盖。P0
- **AGENT-014** · thinking强度（variant-picker）· localStorage持久化，default不传effort。API: 同上。测试: 未覆盖。P2
- **AGENT-015** · 新建会话（3处New chat）· threadId置空+URL清除；official懒创建首发才mint。API: legacy首发POST threads；official服务端mint。**测试: 已有E2E（smoke不断言预创建）**。P0
- **AGENT-016** · 历史栏（thread-list分页+搜索+折叠/resize）· 切换remount+seed，切走旧流先abort。API: GET threads(分页/q)+GET threads/:id。状态: 骨架/空/翻页中。测试: 仅截图。P0
- **AGENT-017** · 重命名（行内Input/面板头）· PATCH title，空改跳过。API: PATCH threads/:id。测试: 仅截图。P1
- **AGENT-018** · Pin/Unpin · PATCH pinned（服务端保留updated_at不重排）。API: 同上。测试: 未覆盖。P2
- **AGENT-019** · 删除thread（ConfirmDeleteDialog L2，无requireText）· DELETE后剔除缓存/删当前则新建。API: DELETE threads/:id。测试: 仅截图。P1
- **AGENT-020** · 分享对话框（有效期/复制/列表/Revoke）· 创建得shareUrl。API: POST/GET/DELETE sessions/:id/shares。**待确认**: 创建权限服务端校验。测试: 未覆盖。P1
- **AGENT-021** · 分享打开页/ shared只读流 · 登录+同org才渲染；无效/撤销/过期/跨org一律vague 404防枚举。API: GET sessions/shared/:token。状态: loading/error/空。测试: 未覆盖。P1
- **AGENT-022** · 面板Expand全屏 · prime缓存后跳整页防闪烁。**待确认**: prime失败路径。测试: 未覆盖。P1
- **AGENT-023** · Ask AI入口（rail/页头/手机）· push-panel开关；agent页自动收起。**待确认**: AI disabled时面板可开输入是否应禁。测试: 未覆盖。P1
- **AGENT-024** · 历史栏折叠/resize（⌘/Ctrl+\）· localStorage持久。测试: 未覆盖。P2
- **AGENT-025** · Workspace Files面板（400px rail/detail/拖柄/全屏/空态上传）· welcome强制关；有消息自动开（手动优先）。API: GET threads/:id/workspace（3s轮询）+上传。**待确认**: query error专用UI。测试: 未覆盖。P1
- **AGENT-026** · 文件卡（预览/OCR/digest重试/in-context/存知识库/下载/删除/过期pill）· API: files/:id preview|content+POST ocr+workspace ops+知识库保存。状态: index/ocr queued/running/ready/failed。测试: 仅URL拼串单测。P1
- **AGENT-027** · pin对话框（知识库/最近/表）· 生成mention写workspace。**待确认**: 无可用项空态文案。测试: 未覆盖。P2
- **AGENT-028** · trace时间线（自动开合+手动接管+计数）· 由stream parts驱动。**测试: 归约逻辑有单测，UI无**。P0
- **AGENT-029** · tool行（展开/args/result/SQL行Copy+View in Data Explorer/失败Retry/导航badge）· 默认全折叠。API: POST queries/:id/rerun_in_editor。状态: pending/complete/failed+耗时；超长滚动。**待确认**: approval/question类交互网关是否下发。测试: 未覆盖。P0
- **AGENT-030** · 消息内图表（chart-data→ECharts，主题跟随；非法spec render null）· dashboard宿主可crossfilter联动。API: 数据随stream；刷新走queries/run或metric-queries/run。**测试: 注册/一致性单测有，渲染无**。P0
- **AGENT-031** · 图表卡…菜单（Save/Rebuild/View source/Edit/Refresh/Ask）· Save开dashboard-save-dialog。**待确认**: canMutate门控在目标板侧。测试: 未覆盖。P0
- **AGENT-032** · 图表编辑器（chart/results页签，SQL/metric模式，Run preview，Save需x/y）· API: POST metric-queries/run + queries/:id/run。**待确认**: SQL模式执行路径。测试: 部分草稿逻辑单测。P1
- **AGENT-033** · render_dashboard摘要卡（点击View board开workspace只读整板；旧版superseded折叠）· dsl随tool下发，非法render null。测试: 未覆盖。P0
- **AGENT-034** · patch_dashboard卡Undo（inverseOps回滚→save→invalidate）· 可Undo条件ok+inverse+未undone+有板。**待确认**: stale baseVersion语义；canMutate无板时。测试: 间接覆盖。P1
- **AGENT-035** · WorkspaceDetail仪表板详情（Back/Edit/Save草稿/Publish/Versions/chart-file切换）· canEdit=isV2&&有板&&canMutate!==false。API: dsl save/publish/versions/rollback/filter+维度值。**待确认**: 长板虚拟化。测试: 未覆盖。P1
- **AGENT-036** · “canvas”（概念项=WorkspacePanel+WorkspaceDetail，无独立组件）· 见025/033/035。测试: 未覆盖。P1
- **AGENT-037** · 旧trace抽屉（遗留形态；collapsible-regression明确跳过其回归）· 默认开规则：有SQL/queryId或语义层写工具auto-expand。测试: 未覆盖。P1
- **AGENT-038** · 时延badge（TTFT/总耗时/token，hover详情）· usage另触发轮询GET sessions/:id/usage。**待确认**: official timing同源；无数据不渲染。测试: 未覆盖。P2
- **AGENT-039** · 发送门控+vision hint（附件busy双禁；无vision降级toast）· API: GET ai-chat/status+模型modalities。测试: 未覆盖。P2
- **AGENT-040** · 停靠面板头（改名/历史popover/New/Expand/Close/Delete/Share/导出/上下文冲突条）· **待确认**: 空thread时删/分享/导出是disabled还是隐藏。测试: 未覆盖。P1
- **AGENT-041** · create_notebook（Agent mint notebook 文档）· 无 notebook id 时先 mint 再 write；title/sources/cells（≤50，缺 id 自动 mint）；只建不执行不发布。API: gateway agent tool create_notebook → POST /api/notebooks。**测试: gateway tools.test.ts 5 单测有；E2E notebook-agent-tools.spec（mock SSE，CI 跑）**。P0
- **AGENT-042** · publish_notebook（notebook 即 pipeline 发布）· 编译 sql cells（`;` 连接，validation/markdown/output 不进发布）→ preview 门禁（失败零副作用、无 version）→ 已关联出新版本/未关联建新数据集 → 版本行持久化 lineage（notebook_id + cellHashes + metricId，gateway 0070），发布同时回链 notebook.datasetId（console 的 PATCH 保留为幂等兼容）；Catalog 数据集详情优先读服务端 lineage，localStorage 仅作旧版本回退。外部数据源 cell 禁止进发布（validator external-cell）。API: 同上 + publish/datasets/:id/versions（notebookId/cellHashes/metricId）+ PATCH notebooks/:id。**测试: gateway datasets.test.ts lineage 2 单测有；console paths/validator 单测 + i18n-guard 通过；E2E 同上**。P0。**待确认**: 对话框是否展示 preview 行数（本批未做）。
- **CONN-001** · Data Sources 直列画廊（DataBuddy 式）· 分类 chips（全部/关系型/OLAP·数仓/搜索/本地文件）+ 搜索 + 卡片（simple-icons 彩色品牌标 + 缺失 5 种手绘 + VendorBadge 兜底；不可用类型隐藏）；无连接卡点直达该类型配置表单，有连接卡内联展开管理（编辑/删除走 dialog 高亮行）；文件上传卡跳 catalog volume。P0
- **AGENT-043** · Notebooks 独立入口（MotherDuck 式列表 + cell 级数据源切换）· 左导航 Notebooks（engineering 组，/w/:id/notebooks 列表：Title/Updated/Created + Open/Run/Rename/Duplicate/Delete；详情路由不变）；cell 右上角数据源选择器（Pipeline sources=DuckDB dry-run，或任一外部连接，经 /api/query/execute-stream 执行并适配为同 shape 结果表）；connectionId 随 cell 文档持久化；外部 cell 禁止发布。Data Prep 保持 pipeline 视图不变。P0

## 2. Knowledge/文件/Models（KNOW-001…036，路由 `/p/:projectId/knowledge`、`/models`）

- **KNOW-001** · Upload按钮（hidden input多选）· 进上传队列。API: POST /api/knowledge/files。**待确认**: Knowledge页无前端类型/大小校验（composer侧有）。测试: 未覆盖。P0
- **KNOW-002** · 全页拖拽上传（DropHint遮罩，dragDepth计数）· 前20个（MAX_QUEUE_FILES）。API: 同上。测试: 未覆盖。P0
- **KNOW-003** · 上传队列面板（进度/对勾/error内联/关闭abort进行中）· API: POST check+files。状态: checking/uploading/error；idle 10分钟abort。测试: 未覆盖。P0
- **KNOW-004** · 去重确认（Replace/Keep both/Cancel）· replace带replaceFileId重索引；keep-both生成“(2)”；探针失败服务端UPSERT兜底。API: POST check+files。测试: 未覆盖。P0
- **KNOW-005** · 搜索框（300ms防抖）· 重查q=。API: GET files。状态: 无匹配/无文件两套空态。测试: 未覆盖。P1
- **KNOW-006** · kind Tabs（All/Document/Table/Image）· audio/other仅All可见（**待确认是否预期**）。API: GET files?kind=。测试: 未覆盖。P1
- **KNOW-007** · 状态过滤（All/Processing/Failed/Ready）· failed计数可点快捷跳。API: GET files?status=。测试: 未覆盖。P1
- **KNOW-008** · 表头排序（Name/Size/Updated三态循环）· keepPreviousData防闪。API: GET files?sort&order。测试: 未覆盖。P2
- **KNOW-009** · 行点击开Drawer（URL ?file=同步）· processing 3s轮询。API: GET files/:id。测试: 未覆盖。P0
- **KNOW-010** · 状态cell（spinner+Parsing·n/3+行底进度；failed tooltip+Retry）· API: 列表字段；Retry→POST reindex。状态: processing/ready/failed/ephemeral/空chunks。测试: 未覆盖。P0
- **KNOW-011** · 行…菜单（Open/Download/Re-index/Query in SQL editor仅table/Delete）· API: content下载+reindex+by-table+DELETE。测试: 未覆盖。P1
- **KNOW-012** · 批量条（Re-index/Delete/Clear，全选indeterminate）· batch POST；单删走DELETE。**待确认**: 删除权限控制。API: POST batch+DELETE。测试: 未覆盖。P1
- **KNOW-013** · 删除确认（ConfirmDeleteDialog L2命名资源）· toast+invalidate。测试: 未覆盖。P1
- **KNOW-014** · 下载（window.open content URL）· API: GET /api/ai-chat/files/:id/content。**待确认**: 失败前端无专态。测试: 未覆盖。P2
- **KNOW-015** · 文件页Ask Agent（预设提问跳面板）· 后续走ai-chat。测试: 未覆盖。P0
- **KNOW-016** · Drawer工具条（Ask/Open SQL/Download/Reindex/Expand/Delete）· Expand跳全页路由。状态: loading骨架/failed横幅。测试: 未覆盖。P1
- **KNOW-017** · Preview Tab（iframe/图片/表格行数提示）· API: GET preview blob。**待确认**: 大文件渲染性能。测试: 未覆盖。P1
- **KNOW-018** · Content Tab（前50 chunk+seq/page/tokens；图片caption卡）· API: GET content。状态: processing中/failed两态。测试: 未覆盖。P0
- **KNOW-019** · 表格sheet采样+列描述编辑（优先DuckDB sample，回退5行预览；PATCH保存）· API: explorer sample+PATCH files/:id columns。测试: 未覆盖。P1
- **KNOW-020** · Details编辑（改名255/Visibility/ Tags）· 空名禁保存。**待确认**: visibility org选项是否需Org Admin。API: PATCH files/:id。测试: 未覆盖。P2
- **KNOW-021** · Details只读分组（类型/大小/上传人恒为“You”/解析器版本/checksum前12位）· **待确认**: 多人协作上传人显示。测试: 未覆盖。P2
- **KNOW-022** · Activity Tab（引用thread链接）· API: GET usages。**待确认**: usagesQuery error无专态。测试: 未覆盖。P2
- **KNOW-023** · 列表loading/error/empty三态（error Retry；空态带Upload）· 测试: 未覆盖。P1
- **KNOW-024** · 类型支持（accept含png/jpeg/pdf/docx/csv/xlsx/audio；HEIC拒；.doc **待确认是否漏配**）· composer侧25MB拦截；服务端另有更宽白名单。**待确认**: connector侧png MIME（本仓无源码）+ Knowledge页picker无拦截。测试: 未覆盖。P0
- **KNOW-025** · 图片压缩（GIF直通；png<5MB直通；大图转JPEG长边2048；失败回退原文件）· 纯前端。测试: 未覆盖。P2
- **KNOW-026** · 扫描件OCR（needsOcr→“Extract text”→POST ocr→轮询→done）· API: POST files/:id/ocr+workspace轮询。状态: idle/working/done/error。测试: 未覆盖。P0
- **KNOW-027** · Add Data Source对话框（browse/search/configure/edit四视图）· 非Org Admin可见adminOnly不可进表单。API: connectors/types+popular+data-connections。**测试: 已有冒烟spec（DOM+无错，mock10种连接器）**。P1
- **KNOW-028** · UploadFilesRow（关框跳knowledge?upload=1）· **待确认**: 跳转逻辑spec只验存在未断言行为。测试: 部分。P1
- **KNOW-029** · Connected行菜单（Edit仅Org Admin/Share全员/Delete）· API: PATCH data-connections+shared-with+DELETE+scope+dependent-projects。测试: 存在性冒烟，行为未覆盖。P1
- **KNOW-030** · Configure/Edit表单（动态字段+Test+Save；org共享仅Org Admin）· API: POST connectors/test+POST/PATCH data-connections。测试: 渲染冒烟，校验/失败路径未覆盖。P1
- **KNOW-031** · 模型列表（New/行进详情/?q=?source=URL同步；metrics分组计数防N+1）· API: GET models+metrics。测试: 未覆盖（lineage fixture smoke仅mock）。P1
- **KNOW-032** · 模型新建表单（projectId有则绑定项目，否则org-wide仅Org Admin**待确认拦截位置**）· API: POST models。测试: 未覆盖。P1
- **KNOW-033** · 模型字段校验（name/source/baseTable/≥1有效维度；edit source禁用）· API: POST/PATCH models+data-connections下拉（滤uploads）。测试: 未覆盖。P1
- **KNOW-034** · 模型详情（header+Overview维度表+Metrics/Relationships/Semantic/Dependents/Lineage页签；编辑/删除入口）· API: GET models/:id+dependents+metrics+relationships。测试: `e2e/slayer-phase34.spec.ts` relationships tab + `e2e/batch3-model-delete.spec.ts`。P1
- **KNOW-035** · 模型删除（L2 typed confirm；级联关系）· API: DELETE models/:id。测试: `e2e/batch3-model-delete.spec.ts`。P1
- **KNOW-036** · 模型Metrics页签（New/Edit/Delete/Build chart→Save to Dashboard）· API: metrics CRUD+query+图表/看板。测试: `e2e/slayer-phase34.spec.ts`。P1
- **KNOW-037** · Model view 画布（`/models/canvas`；React Flow+dagre；表卡片/列/度量/关系线/属性面板）· API: GET models+metrics+relationships。测试: `e2e/model-canvas.spec.ts`（1280/768/390 mock）。P1
- **KNOW-038** · 关系 CRUD（新建/编辑/删除/激活；同源、列白名单、active 冲突、命名）· API: `/api/relationships`。测试: `semantic-relationships.test.ts` + e2e。P1
- **KNOW-039** · 拖拽建关系（列 Handle → 对话框；自连接/跨源提示）· 测试: `e2e/model-canvas.spec.ts`。P1
- **KNOW-040** · 关系管理与属性面板（Manage relationships；cardinality/cross-filter/active/name/description；L1 删除）· 测试: e2e。P1
- **KNOW-041** · Agent 关系工具（`define_relationship` / `list_relationships`；prompt 注入；`slayer_inspect` joinedFields；`slayer_query` dotted path）· 测试: `tools.test.ts` / `system-prompt.test.ts` / `slayer.test.ts`。P1
- **KNOW-042** · 移动端只读降级（390 模型卡片 + 关系列表，不挂载 React Flow）· 测试: `e2e/model-canvas.spec.ts` 390。P1
- **KNOW-043** · 模型详情 Relationships 页签（方向/关联模型/列对/基数/状态/打开画布；`?tab=relationships` 深链）· API: GET relationships?modelId=。测试: `e2e/slayer-phase34.spec.ts`。P1
- **KNOW-044** · Related fields（Metric expression 下拉 + Semantic tab 维度/度量 chips；使用 `slayer_inspect.joinedFields.path`）· API: GET slayer/models/:id + POST slayer/query。测试: `e2e/slayer-phase34.spec.ts`。P1
- **KNOW-045** · 复合键关系 UI（有序列对、增删、重复列校验；提交 `sourceColumns[]`/`targetColumns[]`）· 测试: `e2e/model-canvas.spec.ts` composite。P1
- **KNOW-046** · Dashboard filter joined-field 绑定（dotted path / related model + bare dimension / label；bundle 不可用降级）· 测试: gateway `dashboard-filters.test.ts`。P1

## 3. Data Explorer/SQL（DATA-001…034，路由 `/p/:projectId/sql-editor`）

- **DATA-001** · 连接切换器（connection-switcher-trigger）· 切换改写activeTab.connectionId；无连接禁用。API: GET data-connections。**测试: screenshots.spec部分mock**。P0
- **DATA-002** · Add Data Source（空态+header）· 开对话框。**测试: data-sources-dialog.spec覆盖**。P1
- **DATA-003** · Refresh schema · refetch+toast。测试: 未覆盖。P2
- **DATA-004** · 左栏搜索（本地过滤，search下自动展开）· 无请求。测试: 未覆盖。P2
- **DATA-005** · Data/Pinned/Recent/Saved页签（Saved走接口，Pinned/Recent走localStorage）· API: GET saved-queries。测试: 未覆盖。P2
- **DATA-006** · 连接分组折叠/StatusDot(ok/idle/error) · API: GET explorer/databases扇出。**测试: screenshots mock**。P0
- **DATA-007/008** · 库/schema树懒加载（chevron展开；search强制展开）· API: GET explorer/databases/:db/schemas 与 tables。测试: 未覆盖。P0
- **DATA-009** · 表行单击（右侧metadata面板切到该表；stale置灰）· API: GET explorer/table/:db/:table+sample。**测试: 部分（verify-review-fixes ?tab=table-info）**。P0
- **DATA-010** · 表行菜单/拖拽/hover插入表名（NewQuery生成方言引号SELECT LIMIT 100）· API: 方言quote.ts+自定义事件。**测试: quote/query-tab单测有**。P1
- **DATA-011** · Files/Workbook组（Knowledge驱动；无连接且空则整组隐藏）· API: knowledge list kind=table。测试: 未覆盖。P2
- **DATA-012** · Pin/Unpin/Recent（localStorage；stale表行为待确认）· 无gateway。测试: 未覆盖。P2
- **DATA-013** · Saved打开/删除/搜索（open开tab恢复sql+连接；删除DELETE+toast）· API: GET/DELETE saved-queries。**测试: screenshots mock**。P1
- **DATA-014** · Home tab（New SQL query；pinned行快捷进入）· 本地建tab。测试: 未覆盖。P2
- **DATA-015** · 页签管理（切换/关闭/新建/横向滚动；运行中关闭abort；刷新恢复slim tab）· API: GET saved-queries/:id（?saved=重开）。**测试: query-tab复用逻辑单测**。P1
- **DATA-016** · SQL textarea编辑（行号+方言高亮叠层；运行中仍可编辑）· 无API。测试: 未覆盖。P0
- **DATA-017** · Run/Stop（选中跑选中否则全文；空禁用；运行中变Stop abort+history记cancelled；Ctrl/⌘+Enter）· API: POST /api/query/execute-stream（fallback /api/data-explorer/query）流式。**测试: screenshots mock query**。P0
- **DATA-018** · 框选Run Selected（工具条变Run Selected；切换tab清空）· 无API。测试: 未覆盖。P0
- **DATA-019** · Limit菜单（10/100/1k/10k/100k/1M，随下次执行生效）· API: 随execute maxResultRows。测试: 未覆盖。P0
- **DATA-020** · Format（Ctrl/⌘+Shift+F；失败toast）· API: POST /api/query/format。**测试: screenshots mock**。P2
- **DATA-021** · 保存查询对话框（name必填；org共享：非Admin走promotion request）· API: POST/PATCH saved-queries+shared-with+promotion。测试: 未覆盖。P1
- **DATA-022** · 结果分页/统计（客户端分页；elapsed/rowsReturned/rowsRead；大数据量前端切片）· 随流事件。测试: 未覆盖。P0
- **DATA-023** · 结果empty/loading/receivingRows（无列emptyRunTitle+快捷键hint；流式receivingRows；**待确认**: 无导出CSV/下载）。测试: 未覆盖。P1
- **DATA-024** · 错误横幅（结构化ConnectorError；host/connection可点开对话框；网络中断合成；无连接回退）· **测试: focus-error/focus-smoke覆盖**。P0
- **DATA-025/026** · Results/History页签+History页（Rerun开新tab自动跑/Copy/状态图标/分页）· API: GET /api/queries?projectId&limit=200。测试: 未覆盖。P1
- **DATA-027** · 表详情Overview/Schema/Sample/Lineage（sample激活才取limit100；lineage点击跳资产）· API: table/sample/lineage。**测试: verify-review-fixes lineage**。P1
- **DATA-028** · DDL折叠/Copy（自动format展示，复制原始create语句）· API: POST format+tableDetails。测试: 未覆盖。P2
- **DATA-029** · 库详情（engine/rows/bytes/table_count；mini版+Open in Explorer）· API: GET explorer/database/:db。**测试: screenshots mock**。P2
- **DATA-030/031** · 自动补全（FROM/JOIN库表；列+函数≥2字符才给函数；≤8条去重；db.table.前缀列；列缓存）· API: tables/列/intellisense。失败静默空。测试: 未覆盖。P0/P1
- **DATA-032** · 方言驱动（高亮/关键字/补全/引号；uploads按duckdb；**待确认**: 执行仍传clickhouse硬编码）· **测试: dialects/quote单测**。P2
- **DATA-033** · 拖拽表名到编辑器（text/plain光标处插入；失败静默）· 测试: 未覆盖。P2
- **DATA-034** · 选中浮条Ask/Explain/Optimize/Fix error（空选区不显示；Fix带error文本）· 经Agent panel本地context。**测试: header-supa截图**。P2

## 4. Dashboards（DASH-001…032，路由 `/p/:projectId/dashboards`、`/charts/:chartId`）

- **DASH-001** · 卡片点击进详情（拖拽>4px取消导航；**待确认**阈值外行为）· API: GET dashboards(+filters)。状态: 骨架/横幅/空；shared_with_me/my_drafts过滤。测试: e2e无。P1
- **DASH-002** · 卡片…菜单（重命名/移至根目录/删除）· API: PATCH dashboards/:id(+/move)+DELETE+folders。**待确认**: 403无mutate。测试: e2e无。P1
- **DASH-003** · 卡片内联重命名（Enter/Esc/blur；**待确认**空标题400文案）· API: PATCH title。测试: e2e无。P2
- **DASH-004** · 删除确认（ConfirmDeleteDialog L2命名+toast）· API: DELETE。测试: e2e无。P1
- **DASH-005/006** · 新建文件夹+Folder卡片/breadcrumb（未知folder显示unknownFolder）· API: folders CRUD。测试: 仅folder-depth单测。P2
- **DASH-007** · 侧栏树（展开持久化localStorage；hover菜单；shared_with_me无菜单；400搬入后代原文展示）· API: folders/dashboard move。测试: folder-depth单测。P2
- **DASH-008** · 侧栏New Dashboard（**待确认**: 经Agent还是空建，看handleNewDashboard）· API: POST dashboards。测试: e2e无。P1
- **DASH-009** · 跨sidebar↔listing拖拽（dnd-kit懒加载；optimistic+rollback；特殊桶拒绝；**待确认**跨project）· API: PATCH move。403 toast。测试: e2e无。P2
- **DASH-010** · 详情Refresh All+Edit Layout/Done+Back（一调多刷部分成功warning）· API: POST refresh+PATCH layout。状态: 骨架/红框/空charts禁刷/403 toast。测试: e2e无。P0
- **DASH-011** · GridLayout拖拽/resize（仅编辑态；窄屏lg→md/sm自适应）· API: PATCH layout。测试: e2e无。P0
- **DASH-012** · 单卡Refresh（仅有sourceSql；重播冻结SQL保留layout）· API: POST charts/:chartId/refresh。403/失败toast。测试: e2e无。P0
- **DASH-013** · Rebuild from metric（仅metric-backed；409原文；同步同asset多实例）· API: POST charts/:id/refresh。测试: 仅chart-spec-upgrade单测。P1
- **DASH-014** · 卡片Ask AI（**待确认**: 无queryId时refs为空行为）· 经Agent上下文。测试: e2e无。P2
- **DASH-015** · 图表点击crossfilter（首个dimension_filter/text变量；二次清空）· API: POST variables/:name/apply。**测试: crossfilter单测**。P1
- **DASH-016** · 变量控件（date_range双date+presets/dimension/text，300ms防抖即apply）· API: 同上。**待确认**: resolveOptions端点。**测试: filter-presets单测**。P1
- **DASH-017/018** · 变量增改（VariableFormDialog校验+invalidate）/绑定图表（仅PATCH变更卡片；legacy/no_metric黄警告）· API: variables POST/PATCH+GET charts/metrics/models。测试: e2e无。P1
- **DASH-019** · 变量删除确认（含boundCount解绑说明；**待确认**L1/L2分级）· API: DELETE variables/:name。测试: e2e无。P2
- **DASH-020** · Save to dashboard对话框（new首卡建表/既有addChart；folder失败降级Unfiled不阻塞；成功跳详情）· API: GET dashboards/folders+POST dashboards+POST charts。测试: e2e无。P0
- **DASH-021** · Org-wide开关（OrgAdmin直scope=org；否则project建+自动promotion request；角色差异核心）· API: POST dashboards{scope}+promotionRequest。**测试: dashboard-scope单测（仅normalize）**。P1
- **DASH-022** · 独立图表页（metric存在才Refresh；fixedQuery快照徽标无按钮）· API: GET/POST charts/:id(+/refresh)。测试: chart-spec-upgrade单测。P1
- **DASH-023** · Build chart向导（metric/groupBy/filter/grain/chartType/映射/预览/Save；CREATABLE_TYPES过滤）· API: POST metric-queries/run+POST charts。**待确认**: draftValid/预览loading。测试: e2e无。P0
- **DASH-024** · ECharts渲染（bar/line/pie/scatter；ResizeObserver；grid拖拽后resize；click仅crossfilter绑定）· 纯前端。测试: e2e无（screenshots仅截壳）。P1
- **DASH-025** · 图表类型切换+字段映射（**待确认**: 可用范围+compatibleChartTypes过滤+POST chartType CHECK约束）· 测试: e2e无。P2
- **DASH-026** · v2 Editor保存（saveDashboardSpec PATCH全量；**待确认**toast+版本校验在网关）· API: PATCH dsl。测试: e2e无。P0
- **DASH-027** · AI补丁Apply（get后save应用；**待确认**冲突/失败toast）· API: GET+PATCH dsl。测试: e2e无。P2
- **DASH-028/029** · Publish（note+新versionNo）/版本历史查看+Rollback（仅view权限可看历史；**待确认**spec解析失败+canMutate）· API: publish/versions/rollback。测试: e2e无。P2
- **DASH-030** · v2筛选服务端应用（前端无直接按钮，经Agent工具触发；**待确认**）· API: POST dsl+v2/filter。测试: e2e无。P2
- **DASH-031** · 权限共享API（shared_with全量替换null保持；scope直改非Admin 403走提权；**待确认**前端按钮位置疑为权限面板）· API: PATCH shared-with+scope。**测试: dashboard-scope单测**。P1
- **DASH-032** · shared_with_me/my_drafts虚拟视图（?view=过滤；拖入拒绝；空态nothingSharedWithYou）· API: GET dashboards?view=。测试: e2e无。P2

## 5. Settings/组织/账号（SET-001…040）

- **SET-001** · 组织列表（搜索+排序+New；卡片点击细节待确认）· API: GET /api/orgs/mine。创建服务端canCreateOrg把关。测试: e2e/test无。P2
- **SET-002** · 组织卡片Open（setActiveOrg+路由；**待确认**跨org是否保留project上下文）· 本地store。测试: 无。P2
- **SET-003** · 新建组织（空名toast；成功写缓存+setActive+toast+push；**待确认**403文案）· API: POST /api/orgs。测试: 无。P1
- **SET-004** · 组织改名+OrgID复制（admin可改PATCH；member只读+note）· API: PATCH orgs/:id。测试: 无。P1
- **SET-005** · 删除组织（手写Dialog输org名确认；非admin不渲染；isOnlyOrg禁用；**违规**: 未走共享ConfirmDeleteDialog；L3语义typed合规）· API: DELETE orgs/:id。测试: 无。P1
- **SET-006/007/008/009** · Team（搜索本地过滤；Invite表单既有Zitadel用户才可**待确认501文案**；角色Select；删除X自组AlertDialog**违规**未走共享件；L1/L2分级**待确认口径**）· API: GET/POST/PATCH/DELETE members。测试: 无。P1
- **SET-010** · 组织MFA开关（free整块替换升级横幅跳billing；Switch PATCH；仅admin可点）· API: GET/PATCH security+plan。测试: 无。P1
- **SET-011** · MFA墙（Set up MFA跳/account/security；Done重查enforcement）· API: mfa-enforcement-status。测试: 无。P1
- **SET-012** · 组织审计日志（admin全量/member仅self网关定scope；Refresh/Retry）· API: GET audit-log。测试: 无。P1
- **SET-013/014/015** · SSO/审计drain/documents三占位（无按钮；**待确认**上线时间）· 无API。测试: 无。P2
- **SET-016** · 计费/Plan（Upgrade跳billing；仅读Zitadel metadata；**待确认**billing页内容）· API: GET plan。测试: 无。P2
- **SET-017** · Usage统计卡（自然月窗口；**待确认**member可见性）· API: GET /api/org/usage。测试: 仅mock字串。P2
- **SET-018/019/020** · Logs（Inference/API页签，API为占位**待确认上线时间**；7d/30d+Model/Status筛+Refresh+CSV导出；错误行展开；Load more）· API: GET invocations+cursor。测试: 无。P2
- **SET-021/022/023** · 通知（All/Unread/Read/Archived页签计数；Mark all；单卡已读/归档/Action；铃铛Popover前5条+SSE流；通知L1未走ConfirmDeleteDialog**待确认可接受**）· API: notifications+unread-count+SSE。测试: 无。P2
- **SET-024** · 个人资料（必填校验；AvatarUploader仅展示canEdit=false）· API: GET/PUT profile。测试: 旧版spec覆盖字样（重构后**待确认**）。P2
- **SET-025** · 邮箱换绑（发码→验证→徽标；Resend/Cancel）· API: PUT email+POST verify。测试: 无。P2
- **SET-026** · Google绑定（Connect取authUrl全页跳；回调一次性toast；Disconnect自组AlertDialog**违规**）· API: connected-accounts start/complete/DELETE。测试: 旧版spec覆盖旧路径。P1
- **SET-027** · Tokens占位（无创建/撤销；**待确认**PAT计划）· 无API。测试: 无。P2
- **SET-028** · 改密（空/不一致前端toast；INVALID友好文案）· API: PUT password。测试: 旧版spec覆盖旧label。P2
- **SET-029/030** · TOTP（enroll本地二维码+Verify；移除自组AlertDialog**违规**；step-up引导重登）/Passkey（popup+双轮询；移除自组AlertDialog**违规**）· API: mfa factors/totp/passkey+sessions。测试: 无。P1
- **SET-031** · 会话（单条直接撤销；全部AlertDialog确认**违规壳**但L1语义合；step-up引导）· API: sessions+revoke-all。测试: 无。P1
- **SET-032** · 个人审计（本人事件；org级见SET-012）· API: GET profile/activity。测试: 无。P2
- **SET-033** · 注销账号（手写Dialog输DELETE；30天grace；L3 typed合规但**壳违规**未走共享件）· API: GET/POST/DELETE profile/delete。测试: 无。P1
- **SET-034** · OAuth回调页（自动处理+sessionStorage一次性结果；**待确认**边界）· API: POST complete。测试: 无。P2
- **SET-035** · 项目列表（搜索/排序pinned置顶显示层；admin/member空态文案不同；New/Manage/Pin限projectAdmin）· API: GET projects。测试: smoke覆盖列表渲染+switcher。P1
- **SET-036** · 新建项目（member选org permAlert且Create禁用；切换org同步activeOrg）· API: POST projects。测试: 无。P1
- **SET-037** · 项目设置（Save/Copy projectId/Pin Switch限admin）· API: GET/PATCH projects/:id。测试: 旧spec覆盖旧SettingsDialog版（现独立页**待确认**）。P1
- **SET-038** · 删除项目（共享ConfirmDeleteDialog typed=requireText project名；**合规**；成功跳组织项目页）· API: DELETE projects/:id。测试: 未覆盖删除执行。P1
- **SET-039** · 旧ProjectsSettingsCard（遗留入口；**待确认**是否仍挂载；L2走共享件合规）· API: 同上。测试: settings-list-rows覆盖行菜单。P1
- **SET-040** · AI Connections（表单/Dialog；**待确认**admin/计费门槛与完整API清单）· API: ai-settings/orgs。测试: 仅mock为空。P1

## 6. 导航/总览（NAV-001…025）

- **NAV-001** · Rail折叠/展开（208/48px持久化；平板强制48）· 本地store。测试: smoke间接。P0
- **NAV-002** · 项目Rail 7项（resolver跳/p/:id/*；access字段当前未用**无可见性差异**；手机BottomNav替代）· 测试: 仅截图。P0
- **NAV-003** · Org Home Rail 6项（projects/team/usage/logs/billing/general；orgId空回退）· 测试: 无。P0
- **NAV-004** · Brand logo（跳org项目页或/organizations；**待确认**new页纯文本）· 测试: smoke覆盖。P0
- **NAV-005** · 组织切换器（搜索+保持section跳转+All/New）· API: GET orgs/mine。状态: loading/empty/无匹配。测试: 无。P0
- **NAV-006** · 项目切换器（保持子路由；写lastProjectId；New跳新建）· API: projects。状态: loading/empty/无项目。测试: 无。P0
- **NAV-007** · 面包屑资产切换器（thread/dashboard/model；**待确认**；欢迎页/非项目页隐藏；手机隐藏）· 测试: smoke部分。P1
- **NAV-008/009/010** · 搜索按钮+Ctrl+K kbar（懒挂载；回车跳转；access RBAC过滤隐藏**待确认明细**；主题切换d d）· **测试: search-toggle覆盖触发**。P0/P2
- **NAV-011/012/013** · 账户菜单（主题System/Dark/Light；语言en/zh即时；Account/Switch/SignOut；Zitadel登出**待确认**）· API: GET profile。测试: settings-list-rows/diag部分。P1
- **NAV-014** · 通知铃铛（见SET-023；**待确认**）· 测试: 无。P2
- **NAV-015** · Ask AI抽屉开关（有project且非agent页；<1280 overlay否则push）· 测试: smoke截图开合。P1
- **NAV-016/017/018/019** · Overview（Jump back in 4行无历史则CTA；Recent activity query统一跳home无prefill；Platform overview+Security audit只读；Your dashboards前6空隐藏）· API: home/jump-back-in+activity+overview+dashboards。测试: 无。P0/P1/P2
- **NAV-020/021/022/023** · 血缘图（拖拽/缩放0.5-2/hover高亮/点击回调用方路由；LR/TB布局本地dagre；边界节点钻取depth=1合并；Copy JSON）· API: GET /api/lineage。状态: 遮罩/error/空；暗色边切换。**测试: lineage两smoke覆盖**。P1/P2。**待确认**: 窄屏溢出；5跳钳制；大数据量复制
- **NAV-024** · 手机底部导航（4 Tab+More bottom-sheet；Org/项目各前4）· 测试: 无。P0
- **NAV-025** · Tier2树边栏（宽拖拽270-400持久；窄屏overlay；home/org/chat模式null）· 测试: collapsible/resize-hotzone部分。P1

## 7. P0 核心链路条目（48 条，见 yaml priority=P0）

AGENT-001/002/006/007/013/015/016/028/029/030/031/033；KNOW-001/002/003/004/009/010/015/018/024/026；
DATA-001/006/007/008/009/016/017/018/019/022/024/030；DASH-010/011/012/020/023/026；
NAV-001/002/003/004/005/006/008/016/024。

## 8. 待确认汇总（交你确认；yaml needs_confirm=true 共 71 处，确认前不写断言）

**AI Agent**: 005键入@触发；009长文本折叠；010面板头导出入口+空thread禁用形态；012停靠面板欢迎条目；013模型列表服务端裁剪；022 prime失败；023 AI disabled可开输入；025 query error UI；027 pin空态；029 approval下发；032 SQL模式路径；034 stale语义+无板canMutate；035长板虚拟化；037遗留抽屉保留；038 timing同源/无数据；040空thread禁用vs隐藏。
**Knowledge**: 001页级类型/大小校验；006 audio/other仅All；012删除权限；014下载失败；017大文件性能；020 visibility org门槛；021上传人多人显示；022 usages error；024 connector侧png MIME+页级picker拦截+`.doc`漏配；028跳转断言；035模型删除缺口；036 metric删除。
**Explorer**: 023导出CSV；032执行clickhouse硬编码。
**Dashboard**: 001拖拽阈值；003空标题400；007/009 loading与跨project；008创建路径；014无queryId；016 resolveOptions；019变量删除分级；025类型切换范围；026 toast+版本校验；027冲突toast；028/029解析失败+canMutate+仅view看历史；030触发路径；031共享按钮位置。
**Settings**: 001卡片点击细节；002跨org上下文；003/008/016/018/019/025/027/034各文案与上线时间；009 L1/L2口径；022通知L1壳；024/028/037重构后覆盖；031全部撤销壳；033 grace细节；036/039挂载与鉴权；040 admin/计费门槛与API清单；005/007/026/029/030/031各删除确认未走共享ConfirmDeleteDialog（6处违规）。
**导航**: 004 new页品牌；007切换器；009 RBAC明细；011语言持久键；013 Zitadel登出；014铃铛；022/023窄屏/大数据；024 More内容。
