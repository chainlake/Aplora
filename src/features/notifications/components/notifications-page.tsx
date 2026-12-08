'use client';

import { useTranslation } from 'react-i18next';
import { Icons } from '@/components/icons';
import PageContainer from '@/components/layout/page-container';
import { Button } from '@/components/ui/button';
import { NotificationCard } from '@/components/ui/notification-card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  useNotificationList,
  useUnreadNotificationCount,
  useMarkNotificationRead,
  useMarkAllNotificationsRead,
  useDismissNotification,
  useNotificationActionHandler,
  type NotificationItem
} from '../utils/store';

export default function NotificationsPage() {
  const { t } = useTranslation();
  const { data, isLoading } = useNotificationList();
  const notifications = data?.notifications ?? [];
  // Separate fetch, not a client-side filter of the above -- the
  // gateway's default list response excludes archived rows entirely
  // (see store.ts's useNotificationList header comment), so Archived
  // needs its own query.
  const { data: archivedData, isLoading: archivedLoading } = useNotificationList('archived');
  const archivedNotifications = archivedData?.notifications ?? [];
  const count = useUnreadNotificationCount();
  const markAsRead = useMarkNotificationRead();
  const markAllAsRead = useMarkAllNotificationsRead();
  const dismiss = useDismissNotification();
  const { handleAction, isActionLoading } = useNotificationActionHandler();

  const unreadNotifications = notifications.filter((n) => n.status === 'unread');
  const readNotifications = notifications.filter((n) => n.status === 'read');

  const renderList = (items: NotificationItem[], loading: boolean) => {
    if (loading) {
      return (
        <div className='text-muted-foreground py-16 text-center text-sm'>{t('common.loading')}</div>
      );
    }
    if (items.length === 0) {
      return (
        <div className='flex flex-col items-center justify-center py-16'>
          <Icons.notification className='text-muted-foreground/40 mb-3 h-10 w-10' />
          <p className='text-muted-foreground text-sm'>{t('notifications.noNotifications')}</p>
        </div>
      );
    }

    return (
      <div className='flex flex-col gap-2'>
        {items.map((notification) => (
          <NotificationCard
            key={notification.id}
            id={notification.id}
            title={notification.title}
            body={notification.body}
            status={notification.status}
            createdAt={notification.createdAt}
            actions={notification.actions}
            superseded={notification.superseded}
            loadingActionId={
              notification.actions.find((a) => isActionLoading(notification.id, a.id))?.id
            }
            onMarkAsRead={(id) => markAsRead.mutate(id)}
            onDismiss={(id) => dismiss.mutate(id)}
            onAction={(_notifId, actionId, actionType) =>
              handleAction(notification, actionId, actionType)
            }
          />
        ))}
      </div>
    );
  };

  return (
    <PageContainer
      pageTitle={t('notifications.title')}
      pageDescription={t('notifications.desc')}
      pageHeaderAction={
        count > 0 ? (
          <Button variant='outline' size='sm' onClick={() => markAllAsRead.mutate()}>
            {t('notifications.markAllRead')}
          </Button>
        ) : undefined
      }
    >
      <Tabs defaultValue='all'>
        <TabsList>
          <TabsTrigger value='all'>
            {t('notifications.tabAll')} ({notifications.length})
          </TabsTrigger>
          <TabsTrigger value='unread'>
            {t('notifications.tabUnread')} ({unreadNotifications.length})
          </TabsTrigger>
          <TabsTrigger value='read'>
            {t('notifications.tabRead')} ({readNotifications.length})
          </TabsTrigger>
          <TabsTrigger value='archived'>
            {t('notifications.tabArchived')} ({archivedNotifications.length})
          </TabsTrigger>
        </TabsList>
        <TabsContent value='all' className='mt-4'>
          {renderList(notifications, isLoading)}
        </TabsContent>
        <TabsContent value='unread' className='mt-4'>
          {renderList(unreadNotifications, isLoading)}
        </TabsContent>
        <TabsContent value='read' className='mt-4'>
          {renderList(readNotifications, isLoading)}
        </TabsContent>
        <TabsContent value='archived' className='mt-4'>
          {renderList(archivedNotifications, archivedLoading)}
        </TabsContent>
      </Tabs>
    </PageContainer>
  );
}
