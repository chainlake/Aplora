'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useRouter } from '@/spa/router';
import { useQueryClient } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { toast } from 'sonner';
import type { AgentChartSpec } from '@/features/ai-agent/utils/types';

import { addChartToDashboard, createDashboard, listDashboards } from '../api/service';
import { listFolders } from '../api/folders-service';
import { dashboardKeys } from '../api/queries';
import type { DashboardFolder, DashboardSummary } from '../api/types';
import { createPromotionRequest } from '@/components/data-sources/permissions';
import { useIsActiveOrgAdmin } from '@/lib/auth/use-active-org-role';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { userFacingError } from '@/lib/user-error';
import { NativeSelect } from '@/components/ui/native-select';

interface DashboardSaveDialogProps {
  chart: AgentChartSpec;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function DashboardSaveDialog({ chart, open, onOpenChange }: DashboardSaveDialogProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const queryClient = useQueryClient();
  const organizationAdmin = useIsActiveOrgAdmin();
  const projectRoutes = useWorkspaceRoutes();
  const [dashboards, setDashboards] = useState<DashboardSummary[]>([]);
  const [folders, setFolders] = useState<DashboardFolder[]>([]);
  const [selectedId, setSelectedId] = useState('new');
  const [folderId, setFolderId] = useState('');
  const [title, setTitle] = useState(chart.title?.trim() || t('dashboard.untitledDashboard'));
  const [isPublic, setIsPublic] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(chart.title?.trim() || t('dashboard.untitledDashboard'));
    setSelectedId('new');
    setFolderId('');
    setError(null);
    void listDashboards()
      .then(setDashboards)
      .catch((reason: unknown) => {
        setError(userFacingError(reason, t('dashboard.unableToLoadDashboards')));
      });
    void listFolders()
      .then(setFolders)
      .catch(() => {
        // Folder list is a convenience in this dialog; a failure here must not
        // block saving a chart. The folder dropdown simply stays empty
        // (defaulting to Unfiled).
      });
  }, [chart.title, open, t]);

  // Build the folder dropdown options with one level of hierarchy indentation.
  // Root folders render as-is; sub-folders get a "— " prefix. Use parent name
  // to label the sub-folder's lineage where helpful.
  const folderOptions = useMemo(() => {
    const childrenByParent = new Map<string, DashboardFolder[]>();
    const roots: DashboardFolder[] = [];
    for (const folder of folders) {
      if (folder.parentFolderId) {
        const list = childrenByParent.get(folder.parentFolderId) ?? [];
        list.push(folder);
        childrenByParent.set(folder.parentFolderId, list);
      } else {
        roots.push(folder);
      }
    }
    const byName = (a: DashboardFolder, b: DashboardFolder) => a.name.localeCompare(b.name);
    roots.sort(byName);
    for (const list of childrenByParent.values()) list.sort(byName);

    const options: { value: string; label: string }[] = [];
    for (const root of roots) {
      options.push({ value: root.id, label: root.name });
      for (const child of childrenByParent.get(root.id) ?? []) {
        options.push({ value: child.id, label: `— ${child.name}` });
      }
    }
    return options;
  }, [folders]);

  async function handleSave() {
    setIsLoading(true);
    setError(null);
    try {
      if (selectedId === 'new') {
        // Batch 4 split (mirrors Data Source / Saved Query): Org Admins can
        // create at org scope directly; everyone else who ticks the switch gets
        // the project-scope create + an auto promotion request, so the intent
        // is not silently dropped.
        const saved = await createDashboard({
          title: title.trim() || t('dashboard.untitledDashboard'),
          isPublic,
          chart,
          folderId: folderId || undefined,
          scope: isPublic && organizationAdmin ? 'org' : undefined
        });
        if (isPublic && !organizationAdmin) {
          try {
            await createPromotionRequest({
              resourceType: 'dashboard',
              resourceId: saved.id,
              requestedScope: 'org',
              reason: 'Dashboard requested org-wide visibility.'
            });
            toast.success(t('dashboard.orgShareRequested'));
          } catch (reqErr) {
            toast.warning(
              t('dashboard.orgShareRequestFailed', {
                message: userFacingError(reqErr)
              })
            );
          }
        } else if (isPublic) {
          toast.success(t('dashboard.orgShareSaved'));
        }
        await queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
        onOpenChange(false);
        router.push(projectRoutes?.dashboard(saved.id) ?? '/');
        return;
      }

      const target = dashboards.find((item) => item.id === selectedId)!;
      await addChartToDashboard(selectedId, chart);
      await queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
      onOpenChange(false);
      router.push(projectRoutes?.dashboard(target.id) ?? '/');
    } catch (reason) {
      setError(userFacingError(reason, t('dashboard.unableToSaveChart')));
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>{t('dashboard.saveChartToDashboard')}</DialogTitle>
          <DialogDescription>{t('dashboard.saveDesc')}</DialogDescription>
        </DialogHeader>
        <div className='space-y-4 py-2'>
          <div className='space-y-2'>
            <Label htmlFor='dashboard-target'>{t('dashboard.destination')}</Label>
            <NativeSelect
              id='dashboard-target'
              className='border-input bg-background h-9 w-full rounded-md border px-3 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring'
              value={selectedId}
              onChange={(event) => setSelectedId(event.target.value)}
            >
              <option value='new'>{t('dashboard.newDashboardOption')}</option>
              {dashboards.map((dashboard) => (
                <option key={dashboard.id} value={dashboard.id}>
                  {dashboard.title}
                </option>
              ))}
            </NativeSelect>
          </div>
          {selectedId === 'new' ? (
            <>
              <div className='space-y-2'>
                <Label htmlFor='dashboard-title'>{t('dashboard.dashboardName')}</Label>
                <Input
                  id='dashboard-title'
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={255}
                />
              </div>
              <div className='space-y-2'>
                <Label htmlFor='dashboard-folder'>{t('dashboard.folder')}</Label>
                <NativeSelect
                  id='dashboard-folder'
                  className='border-input bg-background h-9 w-full rounded-md border px-3 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring'
                  value={folderId}
                  onChange={(event) => setFolderId(event.target.value)}
                >
                  <option value=''>{t('dashboard.unfiled')}</option>
                  {folderOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </NativeSelect>
                <p className='text-muted-foreground text-xs'>{t('dashboard.folderHint')}</p>
              </div>
              <div className='flex items-center justify-between rounded-lg border border-border/60 px-3 py-2.5'>
                <div className='space-y-0.5'>
                  <Label htmlFor='dashboard-share'>{t('dashboard.shareOrgWide')}</Label>
                  <p className='text-muted-foreground text-xs'>
                    {organizationAdmin ? t('dashboard.orgView') : t('dashboard.orgViewApproval')}
                  </p>
                </div>
                <Switch id='dashboard-share' checked={isPublic} onCheckedChange={setIsPublic} />
              </div>
            </>
          ) : (
            <p className='text-muted-foreground text-sm'>{t('dashboard.chartAppended')}</p>
          )}
          {error ? <p className='text-destructive text-sm'>{error}</p> : null}
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button onClick={handleSave} isLoading={isLoading}>
            {t('dashboard.saveChart')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
