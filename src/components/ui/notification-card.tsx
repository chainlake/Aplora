'use client';

import type { FC } from 'react';
import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';

export type NotificationStatus = 'unread' | 'read' | 'archived';
export type ActionType = 'redirect' | 'api_call' | 'workflow' | 'modal';
export type ActionStyle = 'primary' | 'danger' | 'default';

export interface NotificationAction {
  id: string;
  label: string;
  type: ActionType;
  style?: ActionStyle;
  executed?: boolean;
  /** Destination for `type: 'redirect'` actions, set by the backend
   *  (chainlake-gateway's notifications/write.ts) per notification --
   *  the frontend just navigates here, it doesn't maintain its own
   *  actionId -> route mapping. Unused for
   *  api_call/modal/workflow actions. */
  href?: string;
}

export interface NotificationCardProps {
  id: string;
  title: string;
  body: string;
  status?: NotificationStatus;
  createdAt?: string | Date;
  actions?: NotificationAction[];
  /** Phase 2 -- true when a DIFFERENT recipient of this same
   *  notification already resolved it (e.g. another org:admin already
   *  approved/rejected the permission request this card is about). This
   *  card's action buttons are no longer live -- clicking Approve here
   *  would just fail server-side with "already handled" -- so they're
   *  replaced with a plain status line instead of being left clickable
   *  and confusing. */
  superseded?: boolean;
  onMarkAsRead?: (id: string) => void;
  onDismiss?: (id: string) => void;
  onAction?: (notificationId: string, actionId: string, actionType: ActionType) => void;
  loadingActionId?: string;
  className?: string;
}

type TFn = (key: string, options?: Record<string, unknown>) => string;

const formatDate = (date: string | Date, t: TFn): string => {
  const d = new Date(date);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMins = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMins < 1) return t('notifications.justNow');
  if (diffMins < 60) return t('notifications.minutesAgo', { count: diffMins });
  if (diffHours < 24) return t('notifications.hoursAgo', { count: diffHours });
  if (diffDays < 7) return t('notifications.daysAgo', { count: diffDays });

  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric'
  });
};

const getActionIcon = (actionType: ActionType) => {
  const iconProps = { size: 12, strokeWidth: 2.5 };
  switch (actionType) {
    case 'redirect':
      return <Icons.externalLink {...iconProps} />;
    case 'api_call':
      return <Icons.check {...iconProps} />;
    case 'workflow':
      return <Icons.clock {...iconProps} />;
    case 'modal':
      return <Icons.alertCircle {...iconProps} />;
    default:
      return null;
  }
};

export const NotificationCard: FC<NotificationCardProps> = ({
  id,
  title,
  body,
  status = 'unread',
  createdAt,
  actions = [],
  superseded = false,
  onMarkAsRead,
  onDismiss,
  onAction,
  loadingActionId,
  className
}) => {
  const { t } = useTranslation();
  const isUnread = status === 'unread';
  // Archived is a dead end by design (Phase 1 has no "restore" action) --
  // an already-dismissed notification showing its own dismiss button
  // again would suggest an undo that doesn't exist yet.
  const canDismiss = status !== 'archived' && Boolean(onDismiss);

  return (
    <div
      className={cn(
        'group relative w-full rounded-lg transition-all',
        isUnread ? 'bg-muted' : 'bg-muted/40',
        className
      )}
    >
      <div className='px-4 py-3.5'>
        <div className='flex items-start justify-between gap-3'>
          {/* Main content */}
          <div className='min-w-0 flex-1 space-y-1'>
            {/* Title with unread indicator */}
            <div className='flex items-center gap-2'>
              <h3
                className={cn(
                  'text-base leading-tight font-semibold',
                  isUnread ? 'text-foreground' : 'text-muted-foreground'
                )}
              >
                {title}
              </h3>
              {isUnread && (
                <div className='h-1.5 w-1.5 flex-shrink-0 rounded-full bg-sky-500 dark:bg-sky-400' />
              )}
            </div>

            {/* Description */}
            <p
              className={cn(
                'mb-0 text-sm',
                isUnread ? 'text-muted-foreground' : 'text-muted-foreground/60'
              )}
            >
              {body}
            </p>
          </div>

          {/* Mark as read + dismiss -- dismiss only reveals itself on
              hover (via `group-hover`) so the card isn't cluttered with
              two icon buttons at rest; mark-as-read stays always-visible
              when unread since the unread dot is already drawing the eye
              there. */}
          <div className='flex shrink-0 items-center gap-1'>
            {isUnread && onMarkAsRead && (
              <button
                type='button'
                onClick={() => onMarkAsRead(id)}
                className={cn(
                  'rounded-lg p-1.5 transition-colors',
                  'text-muted-foreground hover:bg-accent hover:text-foreground'
                )}
                aria-label={t('notifications.markAsRead')}
              >
                <Icons.check size={16} />
              </button>
            )}
            {canDismiss && (
              <button
                type='button'
                onClick={() => onDismiss?.(id)}
                className={cn(
                  'rounded-lg p-1.5 opacity-0 transition-colors group-hover:opacity-100',
                  'text-muted-foreground hover:bg-accent hover:text-foreground'
                )}
                aria-label={t('notifications.dismiss')}
              >
                <Icons.close size={16} />
              </button>
            )}
          </div>
        </div>

        <div className='mt-3 flex items-end justify-between'>
          {/* Actions -- superseded takes priority over rendering live
              buttons: someone else already resolved whatever this
              notification was asking for a decision on (see this
              component's `superseded` prop doc). */}
          {superseded ? (
            <span className='text-muted-foreground/70 inline-flex items-center gap-1.5 text-xs'>
              <Icons.check size={12} strokeWidth={2.5} />
              {t('notifications.alreadyHandled')}
            </span>
          ) : (
            actions.length > 0 && (
              <div className={cn('flex flex-wrap items-center gap-2', !isUnread && 'opacity-60')}>
                {actions.map((action) => {
                  const isLoading = loadingActionId === action.id;
                  const isExecuted = action.executed || false;
                  const showLoading = isLoading && action.type !== 'modal';

                  return (
                    <button
                      key={action.id}
                      type='button'
                      disabled={isLoading || isExecuted}
                      onClick={() => onAction?.(id, action.id, action.type)}
                      className={cn(
                        'flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-normal transition',
                        action.style === 'primary'
                          ? 'bg-primary/10 text-primary-strong hover:bg-primary/20'
                          : action.style === 'danger'
                            ? 'bg-destructive/10 text-destructive hover:bg-destructive/20'
                            : 'bg-accent text-muted-foreground hover:bg-accent hover:text-foreground',
                        showLoading && 'opacity-50',
                        isExecuted && 'cursor-not-allowed opacity-60'
                      )}
                    >
                      {showLoading ? (
                        <Icons.spinner size={12} className='animate-spin' />
                      ) : (
                        <>
                          <span>{action.label}</span>
                          {isExecuted ? (
                            <Icons.check size={12} strokeWidth={2.5} />
                          ) : (
                            getActionIcon(action.type)
                          )}
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            )
          )}

          {/* Timestamp */}
          {createdAt && (
            <span className='text-muted-foreground/60 inline-block text-dense'>
              {formatDate(createdAt, t)}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
