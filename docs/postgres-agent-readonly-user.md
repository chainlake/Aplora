# AI Agent 只读数据库账号（agent_ro）配置

给 AI Agent 用的 PostgreSQL 只读账号：可读集群内所有数据库的表 / 视图 / 序列，
无任何写权限（只读）。

- 用户名：`agent_ro`
- 权限模型：`LOGIN` + `CONNECT`（全部 8 个库）+ `public` schema 的 `SELECT`（表 / 视图 / 物化视图 / 序列）
- 未来新表：通过 `ALTER DEFAULT PRIVILEGES` 自动继承只读，无需重复授权

---

## 集群拓扑（背景）

| 项 | 说明 |
|---|---|
| PostgreSQL | StatefulSet `postgres-0`，namespace `postgres`，超管用户 `admin`（**不是** `postgres`） |
| PgBouncer | service `pgbouncer.<namespace>.svc.cluster.local:6432`，`pool_mode = transaction` |
| PgBouncer 鉴权 | `auth_type = scram-sha-256` + `auth_query` 实时读 `pg_shadow` 校验密码，**新增角色无需改 pgbouncer 配置** |
| 数据库（8 个） | `airbyte chainlake chui lightdash polaris risingwave superset postgres`，均只有 `public` schema |

各库 owner：`airbyte→airbyte`、`chainlake→chainlake`、`chui→chui`、
`lightdash→lightdash`、`polaris→polaris`、`superset→superset`、
`risingwave→admin`、`postgres→admin`。

---

## 在 postgres-0 pod 内执行

```bash
# 进入 pod（若无交互终端）
kubectl exec -it -n postgres postgres-0 -- bash
```

### 1) 创建角色（幂等：已存在则改密码）

```bash
psql -U admin -d postgres <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_ro') THEN
    CREATE ROLE agent_ro LOGIN PASSWORD 'xq/cQWVi2cqaiTRc+CWgmmJRmf/1Zo62';
  ELSE
    ALTER ROLE agent_ro LOGIN PASSWORD 'xq/cQWVi2cqaiTRc+CWgmmJRmf/1Zo62';
  END IF;
END $$;
SQL
```

> 更换密码时只需改上面两处引号内的值，无需重新授权（权限绑定在角色上）。

### 2) 允许连接所有数据库

```bash
psql -U admin -d postgres <<'SQL'
GRANT CONNECT ON DATABASE airbyte TO agent_ro;
GRANT CONNECT ON DATABASE chainlake TO agent_ro;
GRANT CONNECT ON DATABASE chui TO agent_ro;
GRANT CONNECT ON DATABASE lightdash TO agent_ro;
GRANT CONNECT ON DATABASE polaris TO agent_ro;
GRANT CONNECT ON DATABASE risingwave TO agent_ro;
GRANT CONNECT ON DATABASE superset TO agent_ro;
GRANT CONNECT ON DATABASE postgres TO agent_ro;
SQL
```

### 3) 每个库：现有表 / 视图 / 序列授权

```bash
for db in airbyte chainlake chui lightdash polaris risingwave superset postgres; do
  psql -U admin -d "$db" <<'SQL'
GRANT USAGE ON SCHEMA public TO agent_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO agent_ro;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO agent_ro;
SQL
done
```

> `GRANT SELECT ON ALL TABLES` 同时覆盖表、视图、物化视图、外部表。

### 4) 每个库：默认权限（未来新建对象自动只读）

`ALTER DEFAULT PRIVILEGES` **一条语句只能指定一种对象类型**，`GRANT SELECT ON TABLES, SEQUENCES` 是非法语法，必须拆成两条。

```bash
for db in airbyte chainlake chui lightdash polaris risingwave superset postgres; do
  case "$db" in
    risingwave|postgres) owner=admin ;;
    *) owner=$db ;;
  esac
  psql -U admin -d "$db" -c "ALTER DEFAULT PRIVILEGES FOR ROLE $owner IN SCHEMA public GRANT SELECT ON TABLES TO agent_ro;"
  psql -U admin -d "$db" -c "ALTER DEFAULT PRIVILEGES FOR ROLE $owner IN SCHEMA public GRANT SELECT ON SEQUENCES TO agent_ro;"
done
```

> 注意：默认权限只对**指定 owner 角色**（`FOR ROLE ...`）未来创建的对象生效。
> 若日后某库改由其他角色建表，需要补一条对应 `FOR ROLE <该角色>` 的语句。

---

## 验证

密码含 `/`、`+`，**不能直接放进 URL 连接串**（psql 会把密码里的 `/` 当作 URL 路径分隔，
报 `invalid integer value "xq" for connection option "port"`）。用 `PGPASSWORD` 环境变量避免 URL 解析：

```bash
# 只读连接 + 查询（应成功）
PGPASSWORD='xq/cQWVi2cqaiTRc+CWgmmJRmf/1Zo62' \
  psql -h pgbouncer -p 6432 -U agent_ro -d chainlake \
  -c "SELECT current_user, count(*) FROM pg_tables;"

# 写权限（应被拒绝）
PGPASSWORD='xq/cQWVi2cqaiTRc+CWgmmJRmf/1Zo62' \
  psql -h pgbouncer -p 6432 -U agent_ro -d chainlake \
  -c "CREATE TABLE t(x int);"   # 预期：permission denied
```

---

## Console 数据源配置

在 Add data source → PostgreSQL 里填入（Agent 通过 connector 跨命名空间访问）：

| 字段 | 值 |
|---|---|
| Host | `pgbouncer.<namespace>.svc.cluster.local` |
| Port | `6432` |
| Username | `agent_ro` |
| Password | `xq/cQWVi2cqaiTRc+CWgmmJRmf/1Zo62` |
| Database | 要访问的库（如 `chainlake`） |

---

## 备注

- 若对象（表 / 函数等）由非 owner 角色创建，默认权限不会自动生效，需按角色补 `ALTER DEFAULT PRIVILEGES FOR ROLE ...`。
- 本账号**未授予任何函数 EXECUTE**：只读原则下避免执行可能产生写入的函数。若 Agent 需要调用只读函数，再单独授权。
- 该密码若泄露，改密码即可（见第 1 步），授权无需重做。
