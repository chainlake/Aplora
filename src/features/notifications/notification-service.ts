import { gatewayFetch } from '@/lib/gateway-client';
import type { NotificationAction, NotificationStatus } from '@/components/ui/notification-card';

/**
 * Client for chainlake-gateway's Notification Center Phase 1 API
 * (src/api/notifications.ts). Every endpoint is scoped to the calling
 * user's own recipient rows server-side (WHERE user_id = ctx.sub) -- see
 * that file's header comment -- so there's no org/permission context to
 * pass from here, unlike org-admin-service.ts.
 */

interface GatewayEnvelope<T> {
  success: boolean;
  data: T;
  error?: { message?: string };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await gatewayFetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers }
  });
  const payload = (await response.json()) as GatewayEnvelope<T>;
  if (!response.ok || !payload.success) {
    throw new Error(payload.error?.message || 'Request failed.');
  }
  return payload.data;
}

export interface NotificationItem {
  id: string;
  type: string;
  title: string;
  body: string;
  status: NotificationStatus;
  createdAt: string;
  superseded: boolean;
  actions: NotificationAction[];
}

export function listNotifications(
  status?: 'unread' | 'read' | 'archived'
): Promise<{ notifications: NotificationItem[] }> {
  const query = status ? `?status=${status}` : '';
  return request(`/api/notifications${query}`);
}

export function getUnreadNotificationCount(): Promise<{ count: number }> {
  return request('/api/notifications/unread-count');
}

export function markNotificationRead(id: string): Promise<{ id: string }> {
  return request(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' });
}

export function markAllNotificationsRead(): Promise<void> {
  return request('/api/notifications/read-all', { method: 'POST' });
}

export function dismissNotification(id: string): Promise<{ id: string }> {
  return request(`/api/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * Phase 2 -- executes an `api_call`-type action button (e.g. Approve/
 * Reject on a permission-promotion notification). What actually runs
 * server-side is decided entirely by chainlake-gateway's
 * NOTIFICATION_ACTION_HANDLERS registry (src/notifications/actions.ts),
 * keyed by (notification type, actionId) -- this call never says what
 * operation it wants, only which notification/action pair to invoke.
 */
export function executeNotificationAction(recipientId: string, actionId: string): Promise<void> {
  return request(
    `/api/notifications/${encodeURIComponent(recipientId)}/actions/${encodeURIComponent(actionId)}`,
    { method: 'POST' }
  );
}
