import type { Meta, StoryObj } from '@storybook/react-vite';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';

const meta: Meta<typeof Button> = {
  title: 'Actions/Button',
  component: Button,
  args: { children: 'Button' },
  parameters: { layout: 'centered' }
};

export default meta;
type Story = StoryObj<typeof Button>;

export const Default: Story = { args: { variant: 'default' } };
export const Secondary: Story = { args: { variant: 'secondary' } };
export const Outline: Story = { args: { variant: 'outline' } };
export const Ghost: Story = { args: { variant: 'ghost' } };
export const Destructive: Story = { args: { variant: 'destructive' } };
export const Link: Story = { args: { variant: 'link' } };
export const Small: Story = { args: { size: 'sm' } };
export const Large: Story = { args: { size: 'lg' } };
export const Icon: Story = {
  args: {
    size: 'icon',
    'aria-label': 'Add',
    children: <Icons.add className='size-3.5' />
  }
};
export const Loading: Story = { args: { isLoading: true } };
export const Disabled: Story = { args: { disabled: true } };
