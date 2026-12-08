"""chainlake-connector — Lightweight DB connector bridge.

Supports 38 database types via a single unified API:
  GET  /connectors/types   → supported DBs + parameter schemas
  POST /connectors/test    → test a connection
  POST /connectors/execute → run a read-only SQL query
"""

from .connectors.registry import ConnectorRegistry, get_registry

__all__ = ["ConnectorRegistry", "get_registry"]
