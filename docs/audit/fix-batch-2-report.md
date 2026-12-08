# fix-batch-2 交付报告（分支 fix/batch-2，待 Verifier 复核）

## 基线前后对比

| 检查项 | 改动前（batch-1 合并后） | 改动后 | 结论 |
|---|---|---|---|
| console tsc | 16 | 16 | 无新增 |
| oxlint | warn 级既有 | 同左（改动文件干净） | 持平 |
| lint:tokens | M1=0/M2=319/M3=0 | M1=0/M2=0/M3=0 | 只降不升，基线已同步 |
| console build | 通过 | 通过 | — |
| gateway bun test | 953/1（旧失败） | 同左 | 无新增 |
| 租户隔离矩阵 | 5/5 | 同左 | 绿 |
| connector pytest | 149 | 同左 | 绿 |
| test:unit | 114/0 | 117/0 | 绿（含新增 guard） |
| E2E 全量 | — | 34 passed（p0 三视口 13 + qa/batch/ui/axe） | 绿 |

## 逐项

- UI-009/010/011（M2 存量 319 处）：13px→sm(+1px)、11px→text-dense(同尺寸)、
  10px→xs(+2px)。各一项一提交，各有 grep 守卫测试（先红后绿）。
  风险：10px→xs 在密集表 +2px；knowledge 密集表截图已验无挤压
  （docs/audit/screenshots/batch2-ui011-knowledge-dense.png）。
- Verifier 手动项转 E2E（全部绿 ≥2 次）：
  - AI-disabled：`batch2-verifier-followups` test 1（capture-phase 拦截，
    toast+留字+零 POST；失败复现：guard 去掉则静默发送）。
  - 面板 tool+retry：同文件 test 2（tool 行渲染 + retry 触发第二次 stream；
    覆盖 getRound/onRetryRound 面板接线）。
- UI-001/005/007 等截图：team-remove / org-delete（typed）对话框已截图归档；
  图表新配色未截（DSL 形状复杂，mock 成本过高，留 Verifier/人工）。

## TRIAGE 状态

全部"修"项均为已修待验证；UI-009/010/011 同步。batch-2 无新增发现
（调查中的白屏均证实为 mock 形状问题，非产品 bug；空模型/AI-disabled
组合已分别被 E2E 覆盖，不再单独立项）。
