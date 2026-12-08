'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';

import type { OutgoingMention } from '../../utils/workspace';
import { registerMention, unregisterMention } from './mention-registry';

export interface MentionChip {
  key: string;
  label: string;
  target: OutgoingMention;
}

interface MentionContextValue {
  mentions: MentionChip[];
  addMention: (label: string, target: OutgoingMention) => void;
  removeMention: (key: string) => void;
  clearMentions: () => void;
}

const MentionContext = React.createContext<MentionContextValue | null>(null);

export function MentionProvider({ children }: { children: React.ReactNode }) {
  const [mentions, setMentions] = React.useState<MentionChip[]>([]);
  const value = React.useMemo<MentionContextValue>(
    () => ({
      mentions,
      addMention: (label, target) => {
        registerMention(label, target);
        setMentions((prev) => {
          if (prev.some((m) => m.label === label)) return prev;
          return [...prev.slice(-9), { key: `${label}-${Date.now()}`, label, target }];
        });
      },
      removeMention: (key) => {
        setMentions((prev) => {
          const found = prev.find((m) => m.key === key);
          if (found) unregisterMention(found.label);
          return prev.filter((m) => m.key !== key);
        });
      },
      clearMentions: () => {
        setMentions((prev) => {
          for (const m of prev) unregisterMention(m.label);
          return [];
        });
      }
    }),
    [mentions]
  );
  return <MentionContext.Provider value={value}>{children}</MentionContext.Provider>;
}

export function useMentions(): MentionContextValue {
  const ctx = React.useContext(MentionContext);
  if (!ctx) throw new Error('useMentions must be used inside MentionProvider');
  return ctx;
}

export function useOptionalMentions(): MentionContextValue | null {
  return React.useContext(MentionContext);
}

/** Display label for a mention target (shared by picker + chips). */
export function MentionLabel({ target, label }: { target: OutgoingMention; label: string }) {
  const { t } = useTranslation();
  const kind =
    target.type === 'db_table'
      ? t('workspace.mentionTable')
      : target.type === 'knowledge_doc'
        ? t('workspace.mentionDoc')
        : t('workspace.mentionFile');
  return (
    <span className='inline-flex min-w-0 items-center gap-1'>
      <span className='shrink-0 rounded bg-primary/10 px-1 py-px text-xs font-medium text-primary-strong'>
        {kind}
      </span>
      <span className='truncate'>{label}</span>
    </span>
  );
}
