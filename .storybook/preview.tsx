import type { Preview } from '@storybook/react-vite';
import * as React from 'react';
import { ThemeProvider } from 'next-themes';
import { I18nextProvider } from 'react-i18next';
import { i18n } from '@/lib/i18n';

// Real design tokens + fonts (same pipeline as the app).
import '../src/spa/styles.css';

const preview: Preview = {
  globalTypes: {
    theme: {
      name: 'Theme',
      description: 'Light / dark (next-themes class strategy, same as the app)',
      defaultValue: 'light',
      toolbar: {
        icon: 'circlehollow',
        items: [
          { value: 'light', title: 'Light' },
          { value: 'dark', title: 'Dark' }
        ],
        dynamicTitle: true
      }
    },
    locale: {
      name: 'Locale',
      description: 'Copy language (real en + zh bundles)',
      defaultValue: 'en',
      toolbar: {
        icon: 'globe',
        items: [
          { value: 'en', title: 'English' },
          { value: 'zh', title: '中文' }
        ],
        dynamicTitle: true
      }
    }
  },
  decorators: [
    (Story, context) => {
      const theme = context.globals.theme as string;
      const locale = context.globals.locale as string;
      React.useEffect(() => {
        if (i18n.language?.split('-')[0] !== locale) void i18n.changeLanguage(locale);
      }, [locale]);
      return (
        <ThemeProvider attribute='class' defaultTheme={theme} forcedTheme={theme}>
          <I18nextProvider i18n={i18n}>
            <div className='bg-background text-foreground min-h-[50vh] p-6'>{Story()}</div>
          </I18nextProvider>
        </ThemeProvider>
      );
    }
  ],
  parameters: {
    controls: { matchers: { color: /(background|color)$/i, date: /Date$/i } },
    a11y: {
      // Same posture as e2e/axe-core.spec.ts: WCAG AA, color-contrast included.
      options: { runOnly: ['wcag2a', 'wcag2aa'] }
    }
  }
};

export default preview;
