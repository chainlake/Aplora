'use client';

import { useAuiState } from '@assistant-ui/react';

import { DashboardDSLSchema } from '../dashboard/dsl';
import { DashboardOpenCard } from '../dashboard/dashboard-summary-card';
import { selectTerminalDashboardDsl } from '../utils/dashboard-card-select';

/**
 * One terminal dashboard card per assistant message, rendered at the BOTTOM
 * of the reply — always visible (never inside the collapsed trace group) and
 * always after the closing summary text.
 *
 * Source of truth is the LIVE runtime parts, not the persisted AgentMessage
 * round: the persisted transcript only refreshes when a turn settles, so a
 * round-based lookup left the card invisible until a page reload. Both
 * carriers are read (seeded `data/dashboard` parts and live
 * `render_dashboard` tool calls), latest valid render wins.
 */
export function AssistantDashboardCard() {
  // JSON snapshot keeps the selector's identity stable across store updates
  // (a fresh object every render would loop the runtime's snapshot store).
  const snapshot = useAuiState((s) =>
    JSON.stringify(selectTerminalDashboardDsl(s.message.parts ?? []) ?? null)
  );
  const parsed = DashboardDSLSchema.safeParse(JSON.parse(snapshot) as unknown);
  if (!parsed.success) return null;
  return <DashboardOpenCard dsl={parsed.data} />;
}
