'use client';

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useActiveOrgStore } from '@/lib/auth/use-active-org';
import { useOrgList, type OrgSummary } from '@/lib/auth/use-org-list';
import PageContainer from '@/components/layout/page-container';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { ExpandingSearch } from '@/components/expanding-search';
import { Icons } from '@/components/icons';
import { useRouter } from '@/spa/router';
import { OrganizationCard } from '../components/organization-card';

// Fixed-direction sorts, same as the Projects list: no asc/desc picker,
// each option owns its natural direction (newest-first for timestamps,
// A→Z for names). Orgs without a known timestamp sort last.
type SortMode = 'updated' | 'created' | 'alpha';

function compareOrgs(a: OrgSummary, b: OrgSummary, sort: SortMode): number {
  switch (sort) {
    case 'created':
      return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
    case 'alpha':
      return a.name.localeCompare(b.name);
    case 'updated':
    default:
      return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
  }
}

/**
 * "All Organizations" — same page language as the Projects list
 * (the deleted projects-list-page.tsx): title on the left,
 * search / sort / New-organization actions on the right (via
 * PageContainer's pageHeaderAction), no description line, 3-column card
 * grid with a bottom-right human-friendly timestamp per card.
 */
export default function OrganizationsListPage() {
  const { t } = useTranslation();
  const router = useRouter();
  const orgId = useActiveOrgStore((state) => state.activeOrgId);
  const setActiveOrgId = useActiveOrgStore((state) => state.setActiveOrgId);
  const { isLoaded, organizations } = useOrgList();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortMode>('updated');

  const filtered = search.trim()
    ? organizations.filter((org) => org.name.toLowerCase().includes(search.trim().toLowerCase()))
    : organizations;
  const displayed = filtered.toSorted((a, b) => compareOrgs(a, b, sort));

  const SortIcon = sort === 'alpha' ? Icons.sortAsc : Icons.sortDesc;

  function handleOpen(targetOrgId: string) {
    if (targetOrgId !== orgId) setActiveOrgId(targetOrgId, { explicit: true });
    router.push(`/w/${targetOrgId}/agent`);
  }

  return (
    <PageContainer
      pageTitle={t('org.list.title')}
      pageDescription=''
      contained
      pageHeaderAction={
        isLoaded && organizations.length === 0 ? undefined : (
          <div className='flex items-center gap-2'>
            <ExpandingSearch
              value={search}
              onChange={setSearch}
              placeholder={t('org.list.search')}
              label={t('org.list.search')}
              tooltip={t('org.list.search')}
            />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant='ghost'
                    className='size-7'
                    aria-label={t('org.list.sortAction')}
                  />
                }
              >
                <SortIcon className='size-4' />
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end' className='w-44'>
                <DropdownMenuRadioGroup value={sort} onValueChange={(v) => setSort(v as SortMode)}>
                  <DropdownMenuRadioItem
                    value='updated'
                    className='cursor-pointer'
                    closeOnClick
                    onClick={() => setSort('updated')}
                  >
                    {t('org.list.sortUpdated')}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem
                    value='created'
                    className='cursor-pointer'
                    closeOnClick
                    onClick={() => setSort('created')}
                  >
                    {t('org.list.sortCreated')}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem
                    value='alpha'
                    className='cursor-pointer'
                    closeOnClick
                    onClick={() => setSort('alpha')}
                  >
                    {t('org.list.sortAlpha')}
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button className='ml-auto' onClick={() => router.push('/organizations/new')}>
              {t('switcher.newOrg')}
            </Button>
          </div>
        )
      }
    >
      {!isLoaded ? (
        <div className='text-muted-foreground text-body'>{t('common.loading')}</div>
      ) : displayed.length === 0 ? (
        <div className='rounded-lg border border-dashed p-8 text-center'>
          <Icons.buildingCommunity className='text-muted-foreground/50 mx-auto mb-3 size-10' />
          <h2 className='mb-1 text-body font-normal'>
            {search ? t('switcher.noMatchingOrgs') : t('org.list.empty')}
          </h2>
          {!search && (
            <p className='text-muted-foreground mb-4 text-body'>{t('org.list.emptyHint')}</p>
          )}
          {!search && (
            <Button onClick={() => router.push('/organizations/new')}>
              {t('switcher.createWorkspace')}
            </Button>
          )}
        </div>
      ) : (
        <div className='grid gap-4 md:grid-cols-2 lg:grid-cols-3'>
          {displayed.map((org) => (
            <OrganizationCard key={org.id} org={org} onOpen={handleOpen} />
          ))}
        </div>
      )}
    </PageContainer>
  );
}
