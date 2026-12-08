'use client';

import * as React from 'react';
import { ActivityLogCard } from '@/features/settings/components/activity-log-card';

/**
 * /account/audit — account activity log. Moved here from the Preferences
 * page (profile-card.tsx), which is exactly the move this page's own
 * former placeholder text said would happen -- see that file's git
 * history for the original comment. No behavior change to
 * ActivityLogCard itself, only which page renders it.
 */
export default function AccountAuditPage(): React.ReactElement {
  return <ActivityLogCard />;
}
