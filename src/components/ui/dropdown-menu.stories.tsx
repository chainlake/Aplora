import type { Meta, StoryObj } from '@storybook/react-vite';
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { SUPPORTED_LANGUAGES } from '@/lib/i18n';
import { Icons } from '@/components/icons';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';

/**
 * Dropdown + nested submenu — the canonical Parent → Submenu → Selection
 * pattern (see UI-PATTERNS.md). Same components and density contract as the
 * account popup: rows `text-xs`, icons `size-3.5`, sub-flyouts `w-56`,
 * right-side placement, `shadow-lg`, chevron affordance, radio-check
 * selection, Base UI keyboard + Escape handling. Labels come from the real
 * locale bundles.
 */
function PatternMenu() {
  const { t } = useTranslation();
  const [theme, setTheme] = React.useState('system');
  const [language, setLanguage] = React.useState('en');
  const themeLabel =
    theme === 'dark' ? t('menu.darkMode') : theme === 'light' ? t('menu.lightMode') : t('menu.system');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant='outline'>{t('nav.settings')}</Button>} />
      <DropdownMenuContent className='w-56' side='bottom' align='start'>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className='cursor-pointer'>
            <Icons.sun className='size-3.5' />
            <span className='min-w-0 flex-1 truncate'>
              {t('menu.theme')} · {themeLabel}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className='w-56'>
            <DropdownMenuRadioGroup value={theme} onValueChange={setTheme}>
              <DropdownMenuRadioItem value='system' className='cursor-pointer' closeOnClick>
                <Icons.deviceDesktop className='size-3.5' />
                {t('menu.system')}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value='dark' className='cursor-pointer' closeOnClick>
                <Icons.moon className='size-3.5' />
                {t('menu.darkMode')}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value='light' className='cursor-pointer' closeOnClick>
                <Icons.sun className='size-3.5' />
                {t('menu.lightMode')}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className='cursor-pointer'>
            <Icons.globe className='size-3.5' />
            {t('menu.language')}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className='w-56'>
            <DropdownMenuRadioGroup value={language} onValueChange={setLanguage}>
              {SUPPORTED_LANGUAGES.map((lang) => (
                <DropdownMenuRadioItem key={lang.code} value={lang.code} className='cursor-pointer'>
                  {lang.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem className='cursor-pointer' onClick={() => undefined}>
          <Icons.logout className='size-3.5' />
          {t('menu.signOut')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const meta: Meta<typeof PatternMenu> = {
  title: 'Overlays/Dropdown Menu',
  component: PatternMenu,
  parameters: { layout: 'centered' }
};

export default meta;
type Story = StoryObj<typeof PatternMenu>;

export const NestedSubmenu: Story = {};
