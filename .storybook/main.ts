import type { StorybookConfig } from '@storybook/react-vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const config: StorybookConfig = {
  stories: ['../src/**/*.stories.@(ts|tsx)'],
  addons: ['@storybook/addon-docs', '@storybook/addon-a11y'],
  framework: {
    name: '@storybook/react-vite',
    options: {}
  },
  viteFinal: async (viteConfig) => {
    // Keep the app's path alias; strip the Sentry plugin ( deploy-only,
    // needs project credentials) so stories build anywhere.
    const { mergeConfig } = await import('vite');
    return mergeConfig(viteConfig, {
      resolve: {
        alias: {
          '@': path.resolve(here, '../src')
        }
      },
      plugins: (viteConfig.plugins ?? []).filter(
        (plugin) => !(plugin && (plugin as { name?: string }).name?.includes('sentry'))
      )
    });
  }
};

export default config;
