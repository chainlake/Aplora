# Aplora — Product Definition

> Source of truth for product context. Describes the actual Aplora as
> implemented in this repository (`aplora`), not a generic BI tool.
> Technical design tokens and component rules live in `DESIGN.md` (summary)
> and `docs/design/DESIGN.md` (normative spec).

## 1. Positioning

Aplora is an **AI-powered Data App Platform** — turn business data and
knowledge into intelligent applications. Connect databases and knowledge
bases, build business context with semantic intelligence, and use AI to
explore, analyze, and create interactive data applications.

Three core capabilities:

1. **Connect & Understand** — connect structured and unstructured data
   sources and understand their business context.
2. **Analyze & Reason** — use semantic models, ontology and AI agents to
   produce grounded business insights.
3. **Build Data Apps** — transform insights into interactive, reusable data
   applications.

## 2. Users

- **Business users**: ask questions in natural language, consume dashboards,
  reports, and data apps.
- **Data engineers / analytics engineers**: integrate sources, manage catalog
  assets, build prep pipelines and notebooks.
- **Workspace admins / org owners**: manage team, billing, security, audit,
  AI provider connections.

## 3. Architecture

- **Frontend**: Vite + React 19 SPA, React Router (`src/spa/` helpers), Tailwind
  CSS v4, Base UI primitives (`src/components/ui/`), `assistant-ui` + Vercel AI
  SDK for chat, echarts + react-grid-layout for visualization, TanStack
  Query/Table/Form for data, `oidc-client-ts` for OIDC auth.
- **Backend**: Aplora Gateway is the backend-for-frontend — it owns OIDC
  session validation, data access, AI streaming, and provider configuration.
  This repo ships static `dist/` served by nginx (see `Dockerfile`); no server
  code lives here.
- **Auth**: OIDC via `oidc-client-ts`, provider resolved at runtime from
  `/api/public/auth-config` (`zitadel` or `logto`).
- **Routing**: workspace-first. A **Workspace** is one isolated working
  environment and maps 1:1 to an organization. All workspace pages live under
  `/w/:orgId/...`; `/organizations` lists workspaces; `/account/*` is the
  personal (My Account) section.

## 4. Modules

### AI Agents (primary entry)

Natural-language chat over workspace data: SQL generation, analysis,
visualization, assisted workflows. Surfaces: agent landing (`agent`), full chat
history (`chats`), per-page right-side assistant drawer (Ask AI), thread panels
with tool calls/traces, SQL blocks, chart cards, file context mentions.

### Data Engineering

| Area | Route | Notes |
|---|---|---|
| Data Integration | `data-sources` | Connect lakehouse / NoSQL / warehouse sources |
| Data Catalog | `catalog` | Structured + unstructured assets; volumes hold files that may exist **without** a knowledge base; knowledge processing is integrated into the catalog backend, not a separate primary nav destination |
| Data Preparation | `data-prep` | Pipeline management center over prep documents |
| Notebooks | `notebooks` | Standalone exploration workspace (list + cell detail), the unified SQL environment (legacy SQL editor retired) |
| Knowledge | `knowledge` | Knowledge bases over unstructured assets |
| Semantic Models | `models` | Metrics / semantic layer incl. canvas editor |

### Data Consumption

Dashboards (`dashboards`, grid + variables), chart
detail (`charts/:id`), inference Logs. Dashboards support dense analytical
workflows (variables, drill-down, SQL inspection).

### Platform

Workspace switching, team management, usage/billing, notifications (SSE
stream), org security/SSO/audit, AI provider connections, account preferences
(profile, security keys, connected accounts), theme (system/light/dark),
language (en/zh), kbar command menu.

## 5. Key domain concepts

- **Workspace = Organization**: one isolated environment; switching workspace
  preserves the current section (team → team of the new workspace).
- **Catalog duality**: structured assets and unstructured volumes coexist;
  knowledge bases are views over unstructured assets, not storage.
- **Prep ↔ Notebooks**: same underlying documents; Data Prep is the pipeline
  management view, Notebooks the interactive workspace.
- **Agent centrality**: Ask AI is reachable from the rail and every page
  toolbar (except the agent page itself); panel width persists, `<1280px`
  overlays, `≥1280px` pushes content.

## 6. Main workflows

1. Ask → Agent answers with SQL + chart → save as dashboard / data app.
2. Connect source → catalog asset → prep pipeline / notebook → semantic model
   → dashboard.
3. Admin: invite team → assign roles → monitor usage/billing → audit.
