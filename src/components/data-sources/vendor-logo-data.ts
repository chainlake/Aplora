import {
  siApachecassandra,
  siApachedoris,
  siApachedruid,
  siApachehive,
  siApachekafka,
  siApachespark,
  siClickhouse,
  siCockroachlabs,
  siCratedb,
  siDatabricks,
  siDuckdb,
  siElasticsearch,
  siGooglebigquery,
  siMariadb,
  siMongodb,
  siMysql,
  siOceanbase,
  siOpensearch,
  siPostgresql,
  siPresto,
  siRedis,
  siSinglestore,
  siSnowflake,
  siSqlite,
  siTeradata,
  siTidb,
  siTimescale,
  siTrino
} from 'simple-icons';

/**
 * Vendor brand-mark data for the data-source gallery.
 *
 * Colors come from the simple-icons dataset (CC0, `hex` field — data, not
 * a hardcoded literal), so each mark renders in its real brand color
 * (DESIGN.md Appendix A1 exemption category: third-party brand colors).
 * Hand-drawn entries below carry their hex inline with the same exemption
 * noted. Only icons for types the connector can actually serve are
 * imported; anything else falls back to the neutral `VendorBadge`.
 */

export interface SimpleIconLike {
  title: string;
  hex: string;
  path: string;
}

export const SIMPLE_ICONS: Record<string, SimpleIconLike> = {
  postgresql: siPostgresql,
  mysql: siMysql,
  mariadb: siMariadb,
  sqlite: siSqlite,
  clickhouse: siClickhouse,
  bigquery: siGooglebigquery,
  snowflake: siSnowflake,
  databricks: siDatabricks,
  trino: siTrino,
  presto: siPresto,
  hive: siApachehive,
  spark: siApachespark,
  doris: siApachedoris,
  druid: siApachedruid,
  tidb: siTidb,
  oceanbase: siOceanbase,
  singlestore: siSinglestore,
  teradata: siTeradata,
  cratedb: siCratedb,
  elasticsearch: siElasticsearch,
  opensearch: siOpensearch,
  mongodb: siMongodb,
  redis: siRedis,
  duckdb: siDuckdb,
  timescaledb: siTimescale,
  cockroachdb: siCockroachlabs,
  kafka: siApachekafka,
  cassandra: siApachecassandra
};

export interface HandDrawnMark {
  /** Brand-adjacent hex (DESIGN.md Appendix A1: vendor brand colors). */
  hex: string;
  paths: string[];
}

/**
 * Simplified brand-adjacent marks for servable types with no simple-icons
 * coverage. Geometric approximations, not official artwork — replace with
 * vendor assets if they become available.
 */
export const HAND_DRAWN: Record<string, HandDrawnMark> = {
  // Map pin: Apache Pinot is a real-time OLAP store with geo roots.
  pinot: {
    hex: '#2E7CF6',
    paths: [
      'M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z'
    ]
  },
  // Five-point star: StarRocks brand mark is a star.
  starrocks: {
    hex: '#FF8A00',
    paths: ['M12 2l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.3 5.9 20.6l1.4-6.8L2.2 9.1l6.9-.8z']
  },
  // Plum disc + leaf: Greenplum brand color is green.
  greenplum: {
    hex: '#6BAE3F',
    paths: [
      'M12 5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15z',
      'M11.4 5.2c.2-2 1.3-3.6 3.2-4.4-.3 2-1.4 3.6-3.2 4.4z'
    ]
  },
  // Split disc, navy + orange: YugabyteDB brand colors.
  yugabytedb: {
    hex: '#20304A',
    paths: ['M12 2a10 10 0 0 0 0 20V2z', 'M12 2a10 10 0 0 1 0 20V2z']
  },
  // Triple wave: RisingWave brand mark is a wave.
  risingwave: {
    hex: '#4C6FFF',
    paths: [
      'M2 9c2.5 0 2.5 2 5 2s2.5-2 5-2 2.5 2 5 2 2.5-2 5-2v2.5c-2.5 0-2.5 2-5 2s-2.5-2-5-2-2.5 2-5 2-2.5-2-5-2V9z',
      'M2 14.5c2.5 0 2.5 2 5 2s2.5-2 5-2 2.5 2 5 2 2.5-2 5-2v2.5c-2.5 0-2.5 2-5 2s-2.5-2-5-2-2.5 2-5 2-2.5-2-5-2v-2.5z'
    ]
  }
};

/** YugabyteDB's second half renders in its orange; encoded as a two-mark pair. */
export const HAND_DRAWN_SECONDARY_HEX: Record<string, string> = {
  yugabytedb: '#F75829'
};

/** `true` when `dbType` has a real brand mark (not the lettermark fallback). */
export function hasBrandMark(dbType: string): boolean {
  const key = dbType.trim().toLowerCase();
  return key in SIMPLE_ICONS || key in HAND_DRAWN;
}
