# Chainlake Connector

Lightweight database connector bridge, called only by the Gateway. Never exposed to browsers: every endpoint except `/health` requires `X-Internal-Token` (`CONNECTOR_INTERNAL_TOKEN`).

## Run

```bash
uv sync --extra postgres --extra mysql
uv run uvicorn chainlake_connector.main:app --port 8000
```

Or via compose from the repo root: `docker compose up --build`.

## API

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Health check (no auth) |
| `GET` | `/connectors/types` | Supported DB types with parameter schemas |
| `POST` | `/connectors/test` | Test a database connection |
| `POST` | `/connectors/execute` | Execute a read-only SQL query |
| `GET` | `/connectors/metadata/tables` | List tables in a database |
| `GET` | `/connectors/metadata/columns` | List columns for a table |

## Image flavors

The [Dockerfile](./Dockerfile) parameterizes cost:

```bash
# Slim (compose default): relational drivers only, no Office/fonts/Chromium
docker build --build-arg EXTRAS="postgres,mysql" --build-arg INSTALL_OFFICE=0 .
# Full: document parsing (docling), web fetch, headless browser
docker build .
```

Available extras: `postgres mysql clickhouse sqlite duckdb mssql oracle snowflake redshift databricks files web browser docling` (see `pyproject.toml`). `DOCLING_ENABLED=1` additionally requires the `docling` extra at runtime.

## Adding a connector

1. Create `src/chainlake_connector/connectors/conn_oracle.py` with an `OracleConnector(RDBMSConnector)` class.
2. Set `db_type = "oracle"` and the SQLAlchemy driver.
3. Add the parameter schema to `PARAM_SCHEMA` in `registry.py` and register it.
