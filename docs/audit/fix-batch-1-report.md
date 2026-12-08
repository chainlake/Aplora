# fix-batch-1 交付报告（分支 fix/batch-1，未合并，待 Verifier 复核）

## 基线前后对比

| 检查项 | 改动前 | 改动后 | 结论 |
|---|---|---|---|
| console tsc | 16 | 16 | 无新增 |
| oxlint | warn 级既有 | 同左（改动文件干净，个别既有 warning 未动） | 持平 |
| lint:tokens | M1=8/M2=330/M3=0 | M1=0/M2=319/M3=0 | 只降不升（基线已同步） |
| console build | 通过 | 通过 | — |
| gateway bun test | 953/1（agent-stream 旧失败） | 同左（st такие же） | 无新增 |
| 租户隔离矩阵 | 5/5（66/0） | 同左 | 绿 |
| connector pytest | 149 pass | 同左 | 绿 |
| P0 E2E 三视口 | 5/5（1280×3） | 13/13（1280+768+390 一遍）+ 1280×3 历史 | 绿 |
| test:unit | — | 114 pass / 0 fail（含新增 guard） | 绿 |
| 新 E2E（qa-2601/qa-2602/qa-2603/ui-001） | — | 8/8（各 ≥3 次） | 绿 |
| axe | 2/0 | 未重跑（页面未动区除外；settings/account 页有改动，Verifier 补跑） | 待补 |

## 逐项（根因/改动/证据/未验证风险）

- QA-2601（S1候选）：panel Thread 无 Provider → assistant 消息抛错白屏。
  改动 `agent-panel-conversation.tsx`（面板级 Provider + rounds/retry 接线；
  open-dashboard 在面板无 workspace，fail-closed noop）。证据：结构测试
  （去 Provider 必红）+ E2E 空白页复现→修复后 3×绿。未验证：tool 调用/
  dashboard 卡在面板的渲染、重试跳转（需 Verifier 手动）。
- UI-001：7 处自组确认框 → 共享 ConfirmDeleteDialog（L1×5/L3×2，文案回调不变）。
  证据：结构测试 7/7 + E2E（team 全流程、org typed 门）。安全相关变更
  （人工复核点）：仅确认壳迁移，权限判定/删除语义零改动。
- UI-002/003/004/007/012/013/015：token 收敛（图表色沿用 text 色映射；
  logo 绿/紫→emerald/violet；付费徽章 oklch→amber；阴影→sm/ring/transparent；
  12px→xs；rounded 12→xl/2→xs；SQL 栈→font-mono）。证据：各 grep/字面断言
  测试（先红后绿）+ tokens 计数下降。未验证：各处视觉截图（Verifier）。
- UI-005（A）：light 图表走 --chart-*（readChartToken 解析，hex 只留 fallback）。
  证据：palette 测试 + 现有 chart/spec 单测全绿。接受 trade-off：区分度低于旧高饱和。
- UI-006：品牌色单源 `provider-brand-colors.ts`（A1 豁免继承）。测试 3/3。
- UI-008：default/sm 去重为单 const（sm 为 deprecated 别名，调用处不动）。
- UI-016：9 文件补 DESIGN 2.4 注记。测试 9/9。
- QA-2602：未就绪回车吞字 → 同 attachments-busy 模式 toast 提示。
  证据：慢 status E2E（toast+留字+零 POST，先红后绿 3×）。未验证：AI-disabled 同路径。
- QA-2603：无法复现（dev HMR 瞬断），无产品改动，留回归锁。
- UI-009/010/011：未做（与 §5 不批量替换冲突，排 batch-2，待明确指示）。

## TRIAGE 状态

已修待验证：QA-2601/2602、UI-001~008、UI-012/013/015/016；回归已加：QA-2603；
未动（batch-2 候选）：UI-009/010/011。

## 新发现（未修，只记录）

无新增产品缺陷。调查中出现过的两次白屏经举证均为 mock 形状问题
（threads 分页信封、detail 空消息），非产品 bug：
- `AuiThreadList` 对 `data.threads` 为空数组的裸返回会 `reading 'id'` 崩溃——
  后端真实返回分页信封，不触发；但前端缺容错，记为健壮性建议（S4，未立项）。
