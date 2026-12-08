# Phase E 交付（Agent 角色定义）

`.claude/agents/`（Claude Code subagent，frontmatter：name/description/tools/model/effort/maxTurns）：

| 文件 | 权限 | 说明 |
|---|---|---|
| `qa-agent.md` | 只读 + 浏览器 | 对照 inventory 逐条验证 + 探索式遍历 → `docs/audit/qa-*.md` |
| `design-reviewer.md` | 只读 + 截图 | DESIGN §9 清单 → `docs/audit/design-*.md` |
| `architect-reviewer.md` | 只读 | 分层/鉴权/流式/密钥/契约 → `docs/audit/arch-*.md` |
| `security-tenant-reviewer.md` | 只读 | 隔离矩阵/白名单/上传/脱敏 → `docs/audit/security-*.md` |
| `implementer.md` | 可改代码 | 分诊后一次一批，先失败测试再修；PR 含范围声明 |
| `verifier.md` | 只读 + 运行测试 | 独立重跑 + 复现 → 通过/打回（同一缺陷最多打回两次） |

统一输出：`ID | S1–S4 | 位置 | 现象 | 复现/证据 | 建议 | 是否需要产品决策`。
分诊模板：`docs/audit/TRIAGE.md`（修/不修/延后/需讨论）。
首份发现记录：`docs/audit/qa-20261026-p0.md`（S1 候选 + 2×S3）。
