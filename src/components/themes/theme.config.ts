/**
 * Default theme that loads when no user preference is set
 * Change this value to set a different default theme
 */
export const DEFAULT_THEME = 'chainlake';

export const THEMES = [
  {
    // Display name only — `value` stays 'chainlake' because it is the theme
    // id persisted in localStorage / `data-theme`; changing it would reset
    // every user's saved theme.
    name: 'SemaQuery',
    value: 'chainlake'
  }
];
