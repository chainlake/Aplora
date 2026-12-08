# Themes

Chainlake Console themes are static CSS token sets consumed by the Vite SPA.
The active theme is stored in the `active_theme` browser cookie and applied as a
`data-theme` attribute on the document element.

## Add a theme

1. Create `src/styles/themes/<theme-name>.css` with tokens under
   `[data-theme='<theme-name>']` and `[data-theme='<theme-name>'].dark`.
2. Import the file from `src/styles/theme.css`.
3. Register the theme in `src/components/themes/theme.config.ts`.
4. Build with `npm run build` to verify the CSS is included in the SPA bundle.

Use the existing Chainlake, Vercel, and Claude themes as token references.

## Fonts

The SPA bundles the font faces declared in `src/spa/fonts.css`. A theme should
select from those faces through `--font-sans`, `--font-mono`, and
`--font-serif`; it must not rely on server-side font loading.

## Theme mode

`next-themes` manages the light/dark class. The account menu exposes the
light/dark control, while `ActiveThemeProvider` applies the selected Chainlake
theme token set.
