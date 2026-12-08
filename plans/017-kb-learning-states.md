# Plan 017: Knowledge learning states + Volume mental model in Console copy

> **Executor instructions**: Console display-only plan (matches 010's
> "display-only v1" precedent). No parsing/embedding work here — surface the
> Gateway's learning lifecycle and rename copy toward the
> Volume/Catalog/KB trichotomy. STOP on unconfirmed contracts. Update
> `plans/README.md` when done.
>
> **Drift check**: `git -C ~/repos/chainlake-console diff --stat 938a7862..HEAD -- src/features/knowledge src/features/data-prep src/locales`

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW — copy + status badges + links; no execution change
- **Depends on**: 014 (Catalog links)
- **Category**: direction
- **Planned at**: Console `938a7862`, 2026-11-12

## Why this matters

DataBuddy's clarifying rule: `Volume = raw bytes, Catalog = governance
container, KB = binding + auto learning (Learning/Learned/Failed)`; same
file dual identity; unbind ≠ delete. Our Console shows Knowledge files and
Data Prep uploads as two unrelated lists with only `needsPrepHint`
(`unreadable/empty`) — users cannot tell "stored but not learnable" from
"learning" from "retrievable", nor that binding is what makes a file
knowledge.

## Current state

- `src/features/knowledge/api/types.ts` — `KnowledgeFile` (`kind/status/
  sheets/rowCount/isEphemeral`); `prep-hint.ts:29-37` computes
  `needsPrepHint` from list metadata only.
- `data-prep-workspace.tsx:79-82` filters `!isEphemeral` uploads as sources;
  `FilesGroup` (`sql-editor-sidebar.tsx:708-810`) renders the same registry.
- `src/locales/en.json:1763` already hints `filesTooltip: DuckDB · managed
  in Knowledge`.
- Gateway owns parse/chunk/embed; Console must only render `status`.

## Commands you will need

| Purpose | Command | Expected |
|---|---|---|
| Build | `npm run build` | Exit 0 |
| Lint | `npm run lint` | Clean |
| Unit | `npm run test:unit` | All pass |
| Tokens | `npm run lint:tokens` | No growth |

## Scope

**In scope**:
- `src/features/knowledge/components/` — `LearningBadge` (`badge.tsx`
  variant, `text-dense`): `learning / learned / failed(+retry hint)`; file
  row shows storage location (`Volume catalog.schema` text) + `Bound to KB`
  chip when bound
- Copy pass: "Files live in Volume storage; binding to KB triggers learning;
  unbind keeps the file" in `knowledge` + `dataPrep` empty/state strings
- Deep-links: Knowledge file ⇄ Catalog ⇄ Data Prep (`?fileId=`) reuse
  existing `preselectFileId` pattern (`data-prep-workspace.tsx:54-114`)
- `src/locales/en.json`, `zh.json`; tests

**Out of scope**:
- Any parse/chunk/embed, retry execution, or Gateway schema change (if
  `learning` status absent from API, render from existing `status` with a
  documented mapping + TODO; do NOT guess server fields)
- New tokens/libs; destructive-flow changes

## Steps

### Step 1: Badge + mapping (no copy change)

Add `LearningBadge` mapping existing `KnowledgeFile.status` →
  badge (`processing→learning`, `ready→learned`, `failed→failed`), with a
  code comment citing the Gateway source of truth. Unit-test the mapping.

**Verify**: `npm run test:unit` green; badge renders in Storybook-less
component test with `badge` variants only.

### Step 2: Copy + links

Update empty/state/copy strings (both locales) to the trichotomy; add
`View in Catalog` / `Prepare in Data Prep` links using existing route
helpers. Keep `needsPrepHint` logic untouched.

**Verify**: `i18n-guard` green; `npm run build` exit 0.

### Step 3: Screenshots + gates

Self-check 1280/768/390 × light/dark for Knowledge list + Data Prep source
picker showing badges; ≤3 iterations.

**Verify**: gates pass; screenshots attached or manual steps recorded.

## Test plan

- `learning-badge.test.ts`: status mapping, failed retry hint presence.
- `prep-hint.test.ts` (existing, untouched) still green.
- E2E mocked: file in `learning` shows badge + disabled "Prepare" with
  explanation; `learned` file links to Catalog.

## Done criteria

- [ ] Users can distinguish stored vs learning vs retrievable vs failed.
- [ ] Copy states unbind-keeps-file; no claim of Console-side parsing.
- [ ] Gates pass; scope respected.

## STOP conditions

- Gateway file status enum differs and no mapping is defensible — stop and
  report instead of inventing states.
- Copy decisions need product wording — stop, list options, await choice.

## Maintenance notes

- When Gateway exposes `learnedAt`/`boundKbIds`, extend the badge here.
- Reviewer: verify no new fetching logic — presentation only.

## Execution review — 2026-11-12 (console `b1072c48`)

- Gates: build exit 0, lint exit 0, tsc clean, tokens unchanged,
  `node:test` learning-state 1/1 + i18n 4/4 green.
- `e2e/knowledge-prep-hint.spec.ts` 4/4 (incl. new View-in-Catalog +
  storage-note test) and `e2e/catalog.spec.ts` 1/1 (Learning badge +
  Manage-in-Knowledge link) on chromium-1280.
- Display-only held: no status-enum invention (maps existing
  `processing/ready/failed/ephemeral`), no fetch changes, no destructive
  flows touched.
