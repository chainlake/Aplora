# Gateway local operations

Console no longer uses the Chouse UI service. Data Explorer and AI Agent call
`gateway.example.com`; ClickHouse remains private behind Gateway's VPC Service.

 # disable http proxy temporary
 - `env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy npm install`

 # 登录Postgresql
```bash
export PGPASSWORD="$POSTGRES_PASSWORD"
psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"

# 等价于
psql -U admin -d postgres

# 密码由集群的 secret 管理注入 Pod，本文档只记录用法，不记录任何真实凭据
```
