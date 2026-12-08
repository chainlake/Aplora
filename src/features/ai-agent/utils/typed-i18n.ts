import { useTranslation } from 'react-i18next';

import type { I18nKey } from '@/lib/i18n-keys';

/**
 * Typed translation wrapper for the ai-agent feature (item 4, incremental).
 *
 * Same runtime as `useTranslation` — only the key parameter is narrowed to
 * the generated `I18nKey` union, so a typo'd key becomes a `tsc --noEmit`
 * error instead of a silent raw-key render. Interpolation options keep the
 * i18next `{{var}}` shape (`Record<string, unknown>`); plural calls use the
 * stem key (`t('items', { count })`), which the generator includes.
 */
export type TypedTFunction = (key: I18nKey, options?: Record<string, unknown>) => string;

export function useTypedTranslation(): {
  t: TypedTFunction;
  i18n: ReturnType<typeof useTranslation>['i18n'];
} {
  const { t, i18n } = useTranslation();
  return { t: t as unknown as TypedTFunction, i18n };
}
