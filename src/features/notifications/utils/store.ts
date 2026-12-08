import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { i18n } from '@/lib/i18n';
import { toast } from 'sonner';
import { useRouter } from '@/spa/router';
import type { ActionType } from '@/components/ui/notification-card';
import {
  dismissNotification,
  executeNotificationAction,
  getUnreadNotificationCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  type NotificationItem
} from '@/features/notifications/notification-service';

/**
 * Notification Center Phase 1 -- real backend, replacing what used to be
 * a Zustand store seeded with `mockNotifications` (see git history: that
 * store never made a single network request). This is intentionally
 * React Query, not another client-side store -- notifications ARE server
 * state (another browser tab, or an event on the backend triggered by
 * someone else, can change them at any time), which is exactly the case
 * React Query is for and a hand-rolled store is not.
 *
 * Phase 3: real-time push now exists (see notification-stream.ts's
 * useNotificationStream, which invalidates the same query keys these
 * hooks use), so `refetchInterval` below is no longer the PRIMARY
 * refresh mechanism -- it's a degraded fallback for whatever fraction of
 * networks/proxies don't tolerate the long-lived SSE connection well
 * (confirmed with Mike: keep polling, just widen the interval, rather
 * than removing it entirely -- see notification-sse-design.md section
 * 2.3's tradeoff). Widened from the original 45s (which WAS the primary
 * mechanism) to 3 minutes now that it's just a safety net.
 */

export type { NotificationItem };

const POLL_INTERVAL_MS = 3 * 60 * 1000;

/**
 * Query key scheme: every notification-related query key starts with the
 * literal 'notifications', so `invalidateNotificationQueries` below can
 * invalidate all of them (the default list, the archived list, and the
 * unread count) with a single partial-match call, rather than needing
 * one invalidate call per variant kept in sync by hand.
 */
const listQueryKey = (status?: 'archived') =>
  ['notifications', 'list', status ?? 'default'] as const;
const UNREAD_COUNT_QUERY_KEY = ['notifications', 'unread-count'] as const;
const DEFAULT_LIST_QUERY_KEY = listQueryKey();

/**
 * @param status Omit for the default view (unread + read, excludes
 *   archived -- matches the gateway's own default). Pass 'archived' for
 *   the Archived tab -- that's a genuinely separate fetch, not a
 *   client-side filter of the default list, because the gateway
 *   excludes archived rows from the default response entirely (see
 *   notification-center-backend-design.md section 3's list endpoint).
 */
export function useNotificationList(status?: 'archived') {
  return useQuery({
    queryKey: listQueryKey(status),
    queryFn: () => listNotifications(status),
    refetchInterval: POLL_INTERVAL_MS,
    refetchOnWindowFocus: true
  });
}

/** Separate, cheap query for the bell badge -- deliberately NOT derived
 *  from useNotificationList()'s already-fetched page, which may not even
 *  be fetched yet when only the badge is visible (see design doc section
 *  5: the badge shouldn't depend on the user having opened the popover
 *  first). Same polling cadence so the badge and the open list can't
 *  drift far apart. */
export function useUnreadNotificationCount() {
  const query = useQuery({
    queryKey: UNREAD_COUNT_QUERY_KEY,
    queryFn: () => getUnreadNotificationCount(),
    refetchInterval: POLL_INTERVAL_MS,
    refetchOnWindowFocus: true
  });
  return query.data?.count ?? 0;
}

function invalidateNotificationQueries(queryClient: ReturnType<typeof useQueryClient>) {
  // Partial match (React Query's default for array keys) -- catches the
  // default list, the archived list, and the unread count in one call,
  // since all three keys start with 'notifications'.
  queryClient.invalidateQueries({ queryKey: ['notifications'] });
}

export function useMarkNotificationRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => markNotificationRead(id),
    // Optimistic: flip the one row to 'read' immediately so the click
    // feels instant, then reconcile with the server on settle regardless
    // of success/failure -- a failed mark-as-read isn't worth rolling
    // back visually for (worst case it silently retries as unread on the
    // next poll), and reconciling either way keeps this simple.
    //
    // Only patches the DEFAULT list's cache -- mark-as-read is only ever
    // offered from All/Unread/Read (all three views over the default
    // query), never from the Archived tab (see NotificationCard's
    // `canDismiss`/mark-as-read visibility rules), so there is no other
    // cache entry that needs an optimistic patch here.
    onMutate: async (id: string) => {
      await queryClient.cancelQueries({ queryKey: DEFAULT_LIST_QUERY_KEY });
      const previous = queryClient.getQueryData<{ notifications: NotificationItem[] }>(
        DEFAULT_LIST_QUERY_KEY
      );
      queryClient.setQueryData<{ notifications: NotificationItem[] } | undefined>(
        DEFAULT_LIST_QUERY_KEY,
        (data) =>
          data
            ? {
                notifications: data.notifications.map((n) =>
                  n.id === id ? { ...n, status: 'read' as const } : n
                )
              }
            : data
      );
      return { previous };
    },
    onSettled: () => invalidateNotificationQueries(queryClient)
  });
}

export function useMarkAllNotificationsRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => markAllNotificationsRead(),
    onSettled: () => invalidateNotificationQueries(queryClient)
  });
}

export function useDismissNotification() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => dismissNotification(id),
    // Same "only the default list's cache" reasoning as
    // useMarkNotificationRead above -- dismiss is only ever offered from
    // a default-list view. The archived list will pick the newly
    // dismissed row up on its own via the onSettled invalidate below
    // (not optimistically -- there's no open Archived-tab row to patch
    // in place the moment this fires from a different tab).
    onMutate: async (id: string) => {
      await queryClient.cancelQueries({ queryKey: DEFAULT_LIST_QUERY_KEY });
      queryClient.setQueryData<{ notifications: NotificationItem[] } | undefined>(
        DEFAULT_LIST_QUERY_KEY,
        (data) => (data ? { notifications: data.notifications.filter((n) => n.id !== id) } : data)
      );
    },
    onSettled: () => invalidateNotificationQueries(queryClient)
  });
}

/**
 * Phase 2 -- executes an `api_call` action (e.g. Approve/Reject). NOT
 * optimistic -- unlike mark-read/dismiss, the actual outcome is decided
 * server-side (see chainlake-gateway's notifications/actions.ts) and can
 * genuinely fail in a way the user needs to see (e.g. "This has already
 * been handled" if another admin got there first) -- guessing the
 * result client-side and rolling back on failure would flash a wrong
 * state first. `mutationKey` is what lets multiple cards on screen each
 * independently know whether THEY are the one currently loading (see
 * useNotificationActionHandler below's `isActionLoading`).
 */
export function useExecuteNotificationAction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['notifications', 'execute-action'],
    mutationFn: ({ recipientId, actionId }: { recipientId: string; actionId: string }) =>
      executeNotificationAction(recipientId, actionId),
    onSettled: () => invalidateNotificationQueries(queryClient)
  });
}

/**
 * Shared onAction handler for both NotificationCenter (popover) and
 * NotificationsPage (full page) -- both need the exact same branching
 * (redirect navigates client-side, api_call hits the real backend,
 * modal/workflow are no-ops here since nothing produces them yet, see
 * notification-card.tsx's ActionType comment), so this exists once
 * rather than being copy-pasted into both.
 */
export function useNotificationActionHandler() {
  const router = useRouter();
  const markAsRead = useMarkNotificationRead();
  const executeAction = useExecuteNotificationAction();

  function handleAction(
    notification: NotificationItem,
    actionId: string,
    actionType: ActionType
  ): void {
    if (actionType === 'redirect') {
      const action = notification.actions.find((a) => a.id === actionId);
      if (action?.href) {
        markAsRead.mutate(notification.id);
        router.push(action.href);
      }
      return;
    }
    if (actionType === 'api_call') {
      executeAction.mutate(
        { recipientId: notification.id, actionId },
        {
          onError: (error) => {
            toast.error(
              error instanceof Error ? error.message : i18n.t('notifications.actionFailed')
            );
          }
        }
      );
    }
    // modal/workflow: nothing to do yet -- no Phase 1/2 trigger sends
    // either, this is here so a future one doesn't need to touch this
    // switch's shape, only add a branch.
  }

  function isActionLoading(notificationId: string, actionId: string): boolean {
    return (
      executeAction.isPending &&
      executeAction.variables?.recipientId === notificationId &&
      executeAction.variables?.actionId === actionId
    );
  }

  return { handleAction, isActionLoading };
}
