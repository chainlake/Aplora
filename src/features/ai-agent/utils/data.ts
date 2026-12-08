import { Icons, type Icon } from '@/components/icons';

export interface AgentPrompt {
  title: string;
  description: string;
  prompt: string;
  Icon: Icon;
}

export interface AgentPromptCategory {
  id: string;
  label: string;
  description: string;
  Icon: Icon;
  prompts: AgentPrompt[];
}

export const promptCategories = [
  {
    id: 'discover',
    label: 'agent.promptDiscover',
    description: 'agent.promptDiscoverDesc',
    Icon: Icons.database,
    prompts: [
      {
        title: 'agent.promptLargestTables',
        description: 'agent.promptLargestTablesDesc',
        prompt: 'Show the largest ClickHouse tables by disk usage',
        Icon: Icons.table
      },
      {
        title: 'agent.promptSchemaOverview',
        description: 'agent.promptSchemaOverviewDesc',
        prompt: 'Give me an overview of the database schema',
        Icon: Icons.database
      },
      {
        title: 'agent.promptFindColumn',
        description: 'agent.promptFindColumnDesc',
        prompt: 'Search for columns named "user" or "email" across all tables',
        Icon: Icons.search
      },
      {
        title: 'agent.promptMostActiveTable',
        description: 'agent.promptMostActiveTableDesc',
        prompt: 'Explain the schema of the most active table',
        Icon: Icons.trendingUp
      }
    ]
  },
  {
    id: 'sql',
    label: 'agent.promptSql',
    description: 'agent.promptSqlDesc',
    Icon: Icons.code,
    prompts: [
      {
        title: 'agent.promptWriteQuery',
        description: 'agent.promptWriteQueryDesc',
        prompt: 'Help me write a query to count rows grouped by date',
        Icon: Icons.code
      },
      {
        title: 'agent.promptExplainSql',
        description: 'agent.promptExplainSqlDesc',
        prompt: 'Explain what this ClickHouse query does and where it may be expensive',
        Icon: Icons.page
      },
      {
        title: 'agent.promptAddFilters',
        description: 'agent.promptAddFiltersDesc',
        prompt: 'Rewrite this query with a last 30 days filter and sensible ClickHouse limits',
        Icon: Icons.adjustments
      },
      {
        title: 'agent.promptOptimizeQuery',
        description: 'agent.promptOptimizeQueryDesc',
        prompt: 'Analyze and optimize this query: SELECT * FROM system.query_log LIMIT 100',
        Icon: Icons.sparkles
      }
    ]
  },
  {
    id: 'performance',
    label: 'agent.promptPerformance',
    description: 'agent.promptPerformanceDesc',
    Icon: Icons.trendingUp,
    prompts: [
      {
        title: 'agent.promptSlowQueries',
        description: 'agent.promptSlowQueriesDesc',
        prompt: 'Find slow queries from the last hour',
        Icon: Icons.clock
      },
      {
        title: 'agent.promptRunningQueries',
        description: 'agent.promptRunningQueriesDesc',
        prompt: 'Show me all currently running queries',
        Icon: Icons.spinner
      },
      {
        title: 'agent.promptQueryStats',
        description: 'agent.promptQueryStatsDesc',
        prompt: 'What are the most common query types hitting the server?',
        Icon: Icons.chartBar
      },
      {
        title: 'agent.promptHeavyScans',
        description: 'agent.promptHeavyScansDesc',
        prompt:
          'Show queries with high rows read, bytes read, or memory usage from system.query_log',
        Icon: Icons.warning
      }
    ]
  },
  {
    id: 'charts',
    label: 'agent.promptCharts',
    description: 'agent.promptChartsDesc',
    Icon: Icons.chartBar,
    prompts: [
      {
        title: 'agent.promptQueryVolume',
        description: 'agent.promptQueryVolumeDesc',
        prompt: 'Create a chart of query volume by hour',
        Icon: Icons.chartLine
      },
      {
        title: 'agent.promptTableSizes',
        description: 'agent.promptTableSizesDesc',
        prompt: 'Show me a bar chart of disk usage by table, sorted by size descending',
        Icon: Icons.chartBar
      },
      {
        title: 'agent.promptEngineMix',
        description: 'agent.promptEngineMixDesc',
        prompt: 'Create a chart showing table engines used across all databases',
        Icon: Icons.dashboard
      },
      {
        title: 'agent.promptPerfScatter',
        description: 'agent.promptPerfScatterDesc',
        prompt: 'Scatter plot of query_duration_ms vs memory_usage from system.query_log LIMIT 200',
        Icon: Icons.trendingUp
      }
    ]
  },
  {
    id: 'operations',
    label: 'agent.promptOperations',
    description: 'agent.promptOperationsDesc',
    Icon: Icons.settings,
    prompts: [
      {
        title: 'agent.promptServerInfo',
        description: 'agent.promptServerInfoDesc',
        prompt: 'What ClickHouse version is running and what is the server uptime?',
        Icon: Icons.info
      },
      {
        title: 'agent.promptMerges',
        description: 'agent.promptMergesDesc',
        prompt: 'Check ClickHouse merges and identify any tables with merge pressure',
        Icon: Icons.settings
      },
      {
        title: 'agent.promptMutations',
        description: 'agent.promptMutationsDesc',
        prompt: 'Show pending or failed mutations and explain what needs attention',
        Icon: Icons.warning
      },
      {
        title: 'agent.promptStorageGrowth',
        description: 'agent.promptStorageGrowthDesc',
        prompt: 'Compare database sizes and highlight storage growth risks',
        Icon: Icons.database
      }
    ]
  }
] satisfies AgentPromptCategory[];
