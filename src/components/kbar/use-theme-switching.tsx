import { useRegisterActions } from 'kbar';
import { useTheme } from 'next-themes';
import { useCallback, useMemo } from 'react';

const useThemeSwitching = () => {
  const { theme, setTheme } = useTheme();

  const toggleDarkLight = useCallback(() => {
    setTheme(theme === 'light' ? 'dark' : 'light');
  }, [setTheme, theme]);

  const themeActions = useMemo(
    () => [
      {
        id: 'toggleDarkLight',
        name: 'Toggle Dark/Light Mode',
        shortcut: ['d', 'd'],
        section: 'Theme',
        perform: toggleDarkLight
      }
    ],
    [toggleDarkLight]
  );

  useRegisterActions(themeActions, [themeActions]);
};

export default useThemeSwitching;
