import type { Meta, StoryObj } from '@storybook/react-vite';
import { Badge } from '@/components/ui/badge';
import { PlanBadge } from '@/components/layout/plan-badge';

const meta: Meta = {
  title: 'Data Display/Badges',
  parameters: { layout: 'centered' }
};

export default meta;

export const Variants: StoryObj = {
  render: () => (
    <div className='flex flex-wrap items-center gap-2'>
      <Badge>Default</Badge>
      <Badge variant='secondary'>Secondary</Badge>
      <Badge variant='outline'>Outline</Badge>
      <Badge variant='destructive'>Destructive</Badge>
    </div>
  )
};

export const PlanPills: StoryObj = {
  render: () => (
    <div className='flex flex-wrap items-center gap-2'>
      <PlanBadge plan='free' />
      <PlanBadge plan='pro' />
      <PlanBadge plan='team' />
    </div>
  )
};
