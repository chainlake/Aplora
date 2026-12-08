import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { visualizer } from 'rollup-plugin-visualizer';

const SENTRY_PLUGIN_MODULE = '@sentry/vite-plugin';

/**
 * Sentry sourcemap upload — CI only. Activated when SENTRY_UPLOAD_SOURCEMAPS=1
 * (set in the CI build job with SENTRY_AUTH_TOKEN/ORG/PROJECT secrets):
 * hidden sourcemaps are generated, uploaded, then deleted from dist/ so
 * nginx never serves them. Locally and in all other builds `sourcemap`
 * stays false and the plugin is never loaded (dynamic import keeps the
 * config loadable with the package absent).
 */
async function sentrySourcemapPlugin(): Promise<unknown[]> {
  if (process.env.SENTRY_UPLOAD_SOURCEMAPS !== '1') return [];
  const mod = (await import(/* @vite-ignore */ SENTRY_PLUGIN_MODULE)) as unknown as {
    sentryVitePlugin: (options: Record<string, unknown>) => unknown;
  };
  return [
    mod.sentryVitePlugin({
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      sourcemaps: {
        assets: 'dist/**',
        filesToDeleteAfterUpload: ['dist/**/*.map']
      }
    })
  ];
}

export default defineConfig(async ({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const gatewayBaseUrl =
    process.env.VITE_GATEWAY_BASE_URL ??
    env.VITE_GATEWAY_BASE_URL ??
    // Neutral default: empty means same-origin `/api` (see gatewayApiUrl).
    // Local development sets VITE_GATEWAY_BASE_URL in `.env.local`;
    // production resolves the Gateway at runtime behind the same origin.
    '';

  const isAnalyze = process.env.ANALYZE === '1';
  const sentryPlugins = (await sentrySourcemapPlugin()) as never[];

  return {
    plugins: [
      react(),
      // Tailwind v4 via the Vite plugin (replaces @tailwindcss/postcss):
      // same utility output, no postcss round-trip. postcss.config.js is
      // removed; plain `postcss` stays as a dependency for other tooling.
      tailwindcss(),
      ...sentryPlugins,
      ...(isAnalyze
        ? [
            visualizer({
              filename: 'dist/bundle-visualizer.html',
              gzipSize: true,
              brotliSize: true,
              template: 'treemap'
            })
          ]
        : [])
    ],
    define: {
      'import.meta.env.VITE_GATEWAY_BASE_URL': JSON.stringify(gatewayBaseUrl)
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src')
      }
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: process.env.SENTRY_UPLOAD_SOURCEMAPS === '1' ? 'hidden' : false,
      chunkSizeWarningLimit: 600
    }
  };
});
