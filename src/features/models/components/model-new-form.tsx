'use client';

// `/models/new` page (Batch C). Replaces the Batch B placeholder with the real
// manual create form. On success it navigates to the new model's detail page
// so the Overview tab immediately reflects what was entered.

import { useTranslation } from 'react-i18next';
import { useRouter } from '@/spa/router';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { ModelForm } from './model-form';
import { modelKeys } from '../api/queries';
import type { ModelDetail } from '../api/types';

export function ModelNewForm() {
  const { t } = useTranslation();
  const router = useRouter();
  const queryClient = useQueryClient();

  return (
    <div className='mx-auto max-w-2xl'>
      <div className='space-y-1'>
        <h1 className='text-lg font-semibold'>{t('model.newModel')}</h1>
        <p className='text-muted-foreground text-sm'>{t('model.newDesc')}</p>
      </div>
      <div className='mt-5 rounded-xl border border-border/60 p-5'>
        <ModelForm
          mode='create'
          onSaved={(model: ModelDetail) => {
            void queryClient.invalidateQueries({ queryKey: modelKeys.list() });
            toast.success(t('model.created', { name: model.name }));
            router.push(`/models/${model.id}`);
          }}
        />
      </div>
    </div>
  );
}
