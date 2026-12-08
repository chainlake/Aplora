import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { gatewayFetch } from '@/lib/gateway-client';
import { orgListQueryKey } from '@/lib/auth/use-org-list';

/**
 * Notification Center Phase 3 (SSE) -- long-lived connection to
 * GET /api/notifications/stream (chainlake-gateway), replacing polling
 * as the PRIMARY refresh mechanism. See notification-sse-design.md for
 * the full architecture.
 *
 * Deliberately `fetch()` + `response.body.getReader()`, NOT the native
 * `EventSource` API -- same reason the AI Agent's own streaming client
 * (features/ai-agent/utils/api.ts) already made this choice: native
 * `EventSource` cannot attach a custom `Authorization` header, and this
 * app's auth is a Bearer token (`gatewayFetch` attaches it automatically).
 * Unlike the Agent's stream, which is one-shot and ends naturally, THIS
 * stream is meant to live for the whole session -- reconnect-with-backoff
 * is new logic that stream had no reason to need.
 *
 * Payload discipline: the only notification shape this ever expects is
 * `{"type":"refresh"}` -- it carries no notification content (see
 * chainlake-gateway's stream-registry.ts for why). P3 additionally accepts
 * the gateway's `workspace_item_updated` event (same stream, different
 * concern) to invalidate workspace queries. On receiving one,
 * this just invalidates the same React Query keys the existing
 * mutations already invalidate (store.ts's `invalidateNotificationQueries`)
 * -- the actual data still comes from the normal REST endpoints, SSE is
 * only ever the "go check now" signal.
 *
 * ALSO invalidates the org list (use-org-list.ts's orgListQueryKey) on
 * every refresh signal, not just the notification queries -- found live
 * by Mike: a member invited to a new org got the real-time notification
 * within a second, but "Your Organizations" never updated even minutes
 * later with zero page interaction (no refresh, no tab switch, nothing
 * -- React Query's staleTime alone does NOT proactively refetch
 * anything; it only affects whether some OTHER trigger treats cached
 * data as fresh enough to skip a refetch, and there was no other
 * trigger at all here). The org list has no relationship to the
 * notification list's own query keys, so nothing was ever telling it to
 * recheck. Rather than teach this stream to parse notification TYPES
 * and selectively invalidate only for org-membership-shaped ones
 * (org.invite.received, org.member.role_changed, org.member.removed --
 * which would mean enriching the SSE payload beyond the deliberately
 * minimal {type:"refresh"} signal, see stream-registry.ts's payload
 * discipline), this treats "something changed for me" as reason enough
 * to recheck org membership too, same as it already does for
 * notifications -- org membership changes are rare enough that
 * invalidating this alongside every notification refresh costs nothing
 * meaningful.
 */

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000];

function parseSseFrame(frame: string): { type: string } | null {
  // Ignore comment lines (heartbeats: `: heartbeat`) -- only a `data:`
  // line is a real event for this stream.
  const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
  if (!dataLine) return null;
  try {
    return JSON.parse(dataLine.slice('data:'.length).trim());
  } catch {
    return null;
  }
}

export function useNotificationStream(): void {
  const queryClient = useQueryClient();

  React.useEffect(() => {
    let stopped = false;
    let abortController: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    async function connect(): Promise<void> {
      if (stopped) return;
      abortController = new AbortController();

      let response: Response;
      try {
        response = await gatewayFetch('/api/notifications/stream', {
          signal: abortController.signal
        });
      } catch (error) {
        if (stopped) return;
        scheduleReconnect(error);
        return;
      }

      if (!response.ok || !response.body) {
        if (stopped) return;
        scheduleReconnect(new Error(`Notification stream failed with status ${response.status}.`));
        return;
      }

      // Connected -- reset backoff so a LATER disconnect starts counting
      // from the beginning again, rather than staying maxed out forever
      // after one bad stretch.
      attempt = 0;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      try {
        // `stopped` IS reassigned, just from the effect's cleanup
        // closure (below), not from inside this loop body -- that's the
        // whole point: unmounting needs to interrupt a read() loop
        // that's currently blocked awaiting network data.
        // oxlint-disable-next-line no-unmodified-loop-condition
        while (!stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let separatorIndex = buffer.indexOf('\n\n');
          while (separatorIndex !== -1) {
            const frame = buffer.slice(0, separatorIndex);
            buffer = buffer.slice(separatorIndex + 2);
            const event = parseSseFrame(frame);
            if (event?.type === 'refresh') {
              queryClient.invalidateQueries({ queryKey: ['notifications'] });
              queryClient.invalidateQueries({ queryKey: orgListQueryKey });
            } else if (event?.type === 'workspace_item_updated') {
              // P3 session OCR (or any workspace mutation) completed: the
              // workspace panel polls while busy, but this is the prompt
              // signal. Unknown future workspace types are ignored safely.
              queryClient.invalidateQueries({ queryKey: ['ai-agent', 'workspace'] });
            }
            separatorIndex = buffer.indexOf('\n\n');
          }
        }
      } catch (error) {
        if (stopped) return;
        scheduleReconnect(error);
        return;
      }

      // Server ended the stream cleanly (e.g. Pod restart/rolling
      // deploy) -- still reconnect, same as any other disconnect. A
      // long-lived stream ending is never itself the desired steady
      // state.
      if (!stopped) scheduleReconnect(null);
    }

    function scheduleReconnect(_reason: unknown): void {
      if (stopped) return;
      const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
      attempt += 1;
      reconnectTimer = setTimeout(() => void connect(), delay);
    }

    void connect();

    return () => {
      stopped = true;
      abortController?.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
    // queryClient is stable for the app's lifetime (useQueryClient()
    // always returns the same instance), so including it here doesn't
    // cause any re-connect churn -- it's just correct to list it.
  }, [queryClient]);
}
