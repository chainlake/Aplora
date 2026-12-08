'use client';

import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';

import { Spinner } from '@/components/ui/spinner';
import { ErrorState } from '@/components/ui/error-state';
import { useRouter } from '@/spa/router';
import { useWorkspaceRoutes } from '@/features/workspaces/hooks/use-workspace-routes';
import { getKnowledgeFile } from '@/features/knowledge/api/service';
import { getDataset } from '@/features/data-prep/api/service';
import { createNotebook } from '@/features/notebooks/api/service';
import { createCell } from '@/features/notebooks/lib/notebook-compile';
import type { DataPrepSourceRef } from '@/features/data-prep/api/types';

/**
 * Notebook creation handler for `/data-prep/new`. "New Pipeline" mints a
 * notebook document and lands in the Notebook workspace — the wizard is
 * gone; this route only exists to keep the deep links working:
 *
 *  - `?fileId=<knowledgeFileId>` — seed the pipeline with that Volume
 *    upload as a source (per-sheet refs for workbooks).
 *  - `?dataset=<datasetId>` — seed with the dataset's current version.
 */
export function DataPrepNewHandler() {
  const { t } = useTranslation();
  const routes = useWorkspaceRoutes();
  const router = useRouter();
  const [searchParams] = useSearchParams();
  const attemptedRef = React.useRef(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (attemptedRef.current) return;
    attemptedRef.current = true;
    void (async () => {
      try {
        const fileId = searchParams.get('fileId');
        const datasetId = searchParams.get('dataset');
        const sources: DataPrepSourceRef[] = [];
        let title = t('dataPrep.newPipelineTitle');

        if (fileId) {
          const file = await getKnowledgeFile(fileId);
          title = t('dataPrep.pipelineFromFile', { name: file.name });
          if (file.sheets.length > 0) {
            file.sheets.forEach((sheet, sheetIndex) => {
              sources.push({
                id: `upload_1_sheet_${sheetIndex + 1}`,
                kind: 'upload',
                fileId: file.fileId,
                sheet: sheet.name
              });
            });
          } else {
            sources.push({ id: 'upload_1', kind: 'upload', fileId: file.fileId });
          }
        } else if (datasetId) {
          const dataset = await getDataset(datasetId);
          if (!dataset.currentVersionId) {
            throw new Error(t('notebooks.sources.datasetNotReady'));
          }
          title = t('dataPrep.pipelineFromDataset', { name: dataset.name });
          sources.push({
            id: 'dataset_1_current',
            kind: 'dataset_version',
            datasetId: dataset.id,
            versionId: dataset.currentVersionId
          });
        }

        const cells = [
          createCell(
            'markdown',
            `${t('dataPrep.seedNoteHeading')}\n\n${t('dataPrep.seedNoteBody', { count: sources.length })}`
          ),
          createCell('sql', '')
        ];
        const notebook = await createNotebook({ title, sources, cells });
        router.replace(routes?.notebook(notebook.id) ?? '');
      } catch (createError) {
        setError(createError instanceof Error ? createError.message : t('notebooks.createFailed'));
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (error) {
    return (
      <div className='flex min-h-72 items-center justify-center p-6'>
        <ErrorState error={new Error(error)} onRetry={() => window.location.reload()} />
      </div>
    );
  }

  return (
    <div className='flex min-h-72 items-center justify-center gap-2 p-6 text-sm text-muted-foreground'>
      <Spinner className='size-4' />
      {t('dataPrep.creatingNotebook')}
    </div>
  );
}
