import type { Meta, StoryObj } from '@storybook/react-vite';
import { useTranslation } from 'react-i18next';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

function BasicTabs() {
  const { t } = useTranslation();
  return (
    <Tabs defaultValue='overview' className='w-[420px]'>
      <TabsList>
        <TabsTrigger value='overview'>{t('nav.overview')}</TabsTrigger>
        <TabsTrigger value='team'>{t('nav.team')}</TabsTrigger>
        <TabsTrigger value='billing'>{t('nav.billing')}</TabsTrigger>
      </TabsList>
      <TabsContent value='overview'>{t('nav.overview')}</TabsContent>
      <TabsContent value='team'>{t('nav.team')}</TabsContent>
      <TabsContent value='billing'>{t('nav.billing')}</TabsContent>
    </Tabs>
  );
}

const meta: Meta = {
  title: 'Navigation/Tabs',
  parameters: { layout: 'centered' }
};

export default meta;

export const Basic: StoryObj = { render: () => <BasicTabs /> };
