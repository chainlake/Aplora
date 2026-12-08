'use client';

// v1-style welcome greeting for the agent welcome screen ("Good afternoon,
// <name>"), refreshed every minute. Mirrors `AiAgentEmptyState`'s logic so
// both surfaces read identically.

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { useAuthUser } from '@/lib/auth/use-auth-user';

function greetingFor(date: Date, t: (key: string) => string): string {
  const hour = date.getHours();
  if (hour < 5) return t('agent.goodNight');
  if (hour < 12) return t('agent.goodMorning');
  if (hour < 18) return t('agent.goodAfternoon');
  return t('agent.goodEvening');
}

export function useWelcomeGreeting(): string {
  const { t } = useTranslation();
  const { user } = useAuthUser();
  const [now, setNow] = React.useState(() => new Date());

  React.useEffect(() => {
    const timerId = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timerId);
  }, []);

  return `${greetingFor(now, t)}, ${user?.fullName || 'there'}`;
}
