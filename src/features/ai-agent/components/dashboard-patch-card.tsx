'use client';

// Batch 5: chat card for `patch_dashboard` tool calls. Shows "applied N
// changes" with a human-readable summary plus a console-local Undo button
// (fresh draft → applyOps(inverse) → save), so the user never reads JSON.
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Icons } from '@/components/icons';
import { useInlineTraceContext } from './inline-trace-context';
import { getDashboard, saveDashboardSpec } from '@/features/dashboards/api/service';
import { DashboardSpecV2Schema } from '../dashboard/spec-v2';
import { PatchOpSchema, applyOps } from '../dashboard/spec-ops';
import { userFacingError } from '@/lib/user-error';

interface PatchResult {
  ok?: boolean;
  appliedCount?: number;
  summary?: string[];
  inverseOps?: unknown;
  baseVersion?: number;
  error?: string;
  stale?: boolean;
  failures?: Array<{ cardId?: string; title?: string; error?: string }>;
}

function parseArgs(argsText: string | undefined): { dashboardId?: string } {
  try {
    const parsed: unknown = argsText ? JSON.parse(argsText) : undefined;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const id = (parsed as Record<string, unknown>).dashboardId;
      return typeof id === 'string' ? { dashboardId: id } : {};
    }
  } catch {
    // Fall through: no dashboard id, card renders the result only.
  }
  return {};
}

export function DashboardPatchCard({ argsText, result }: { argsText?: string; result?: unknown }) {
  const { t } = useTranslation();
  const { workspaceId } = useInlineTraceContext();
  const queryClient = useQueryClient();
  const [undoing, setUndoing] = React.useState(false);
  const [undone, setUndone] = React.useState(false);

  const { dashboardId } = parseArgs(argsText);
  const parsed = (result ?? null) as PatchResult | null;
  const ok = parsed?.ok === true;
  const summary = Array.isArray(parsed?.summary)
    ? parsed.summary.filter((s) => typeof s === 'string')
    : [];
  const shown = summary.slice(0, 5);
  const hidden = summary.length - shown.length;
  const inverse = PatchOpSchema.array().safeParse(parsed?.inverseOps);
  const canUndo =
    ok && inverse.success && inverse.data.length > 0 && !undone && Boolean(dashboardId);

  const handleUndo = async () => {
    if (!canUndo || !dashboardId || !inverse.success) return;
    setUndoing(true);
    try {
      const detail = await getDashboard(dashboardId);
      const draft = DashboardSpecV2Schema.safeParse((detail as { dsl?: unknown }).dsl);
      if (!draft.success) throw new Error(t('dashboard.patchUndoNoDraft'));
      const applied = applyOps(draft.data, inverse.data);
      await saveDashboardSpec(dashboardId, applied.spec);
      await queryClient.invalidateQueries({
        queryKey: ['dashboards', 'detail', workspaceId, dashboardId]
      });
      setUndone(true);
      toast.success(t('dashboard.patchUndone'));
    } catch (error) {
      toast.error(userFacingError(error, t('dashboard.patchUndoFailed')));
    } finally {
      setUndoing(false);
    }
  };

  return (
    <div className='border-border/60 bg-card min-w-0 rounded-xl border px-3 py-2.5'>
      <div className='flex min-w-0 items-center gap-2'>
        {ok ? (
          <Icons.check className='size-3.5 shrink-0 text-green-600 dark:text-green-500' />
        ) : (
          <Icons.alertCircle className='size-3.5 shrink-0 text-amber-600 dark:text-amber-500' />
        )}
        <p className='min-w-0 flex-1 truncate text-xs font-medium'>
          {ok
            ? t('dashboard.patchApplied', { count: parsed?.appliedCount ?? summary.length })
            : t('dashboard.patchFailed')}
        </p>
        {canUndo ? (
          <Button
            type='button'
            size='sm'
            variant='outline'
            className='h-7 shrink-0 gap-1 px-2 text-xs'
            disabled={undoing}
            onClick={() => void handleUndo()}
          >
            {undoing ? (
              <Icons.spinner className='size-3.5 animate-spin' />
            ) : (
              <Icons.undo className='size-3.5' />
            )}
            {t('dashboard.undo')}
          </Button>
        ) : null}
        {undone ? (
          <span className='text-muted-foreground shrink-0 text-dense'>
            {t('dashboard.patchUndone')}
          </span>
        ) : null}
      </div>
      {ok && shown.length > 0 ? (
        <ul className='text-muted-foreground mt-1.5 flex min-w-0 flex-col gap-0.5'>
          {shown.map((line, index) => (
            <li key={index} className='truncate text-dense'>
              {line}
            </li>
          ))}
          {hidden > 0 ? (
            <li className='text-dense'>{t('dashboard.patchMoreChanges', { count: hidden })}</li>
          ) : null}
        </ul>
      ) : null}
      {!ok && typeof parsed?.error === 'string' ? (
        <p className='text-muted-foreground mt-1.5 text-dense leading-relaxed'>{parsed.error}</p>
      ) : null}
      {!ok && Array.isArray(parsed?.failures) && parsed.failures.length > 0 ? (
        <ul className='text-muted-foreground mt-1 flex min-w-0 flex-col gap-0.5'>
          {parsed.failures.slice(0, 3).map((failure, index) => (
            <li key={index} className='truncate text-dense'>
              {typeof failure.title === 'string' && failure.title
                ? `${failure.title}: ${failure.error ?? ''}`
                : (failure.error ?? '')}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
