'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { withAppSandboxRuntime } from './app-sandbox-runtime';

/**
 * Sandboxed App renderer (Batch App-4).
 *
 * Security model (mirrors Astonish's generative-ui sandbox):
 * - `sandbox="allow-scripts"` with NO `allow-same-origin`: the document
 *   runs in an opaque origin — no cookies, no localStorage, no parent DOM
 *   or API access. The ONLY channel is the initial srcDoc.
 * - `referrerPolicy="no-referrer"`: no origin leakage on subresource loads.
 * - No secrets ever enter the document: data arrives baked into the HTML
 *   snapshot; live queries go through the gateway proxy (future work).
 *
 * `fill` stretches the frame to its container (the workspace panel's app
 * view, which behaves like a phone-width viewport); otherwise the frame has a
 * fixed chat-card height. The App's own CSS media queries respond to the
 * frame width.
 *
 * DESIGN Appendix A exemption note: the fixed viewport height below is a
 * runtime layout value (same class as chart card viewports), not a design
 * token; the `sandbox` attribute is a security boundary, not styling.
 */
export function AppSandbox({
  source,
  title,
  fill = false
}: {
  source: string;
  title: string;
  fill?: boolean;
}) {
  const { t } = useTranslation();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [failed, setFailed] = useState(false);
  const srcDoc = useMemo(() => withAppSandboxRuntime(source), [source]);

  // Reset the failure flag when a new version is previewed.
  useEffect(() => {
    setFailed(false);
  }, [source]);

  if (failed) {
    return (
      <div
        data-slot='app-sandbox-fallback'
        className={
          fill
            ? 'text-muted-foreground flex h-full w-full flex-col items-center justify-center gap-2 bg-card text-sm'
            : 'text-muted-foreground flex h-[420px] w-full flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card text-sm'
        }
      >
        <span>{t('agent.appSandboxFailed')}</span>
      </div>
    );
  }

  return (
    <iframe
      ref={frameRef}
      data-slot='app-sandbox'
      title={title}
      sandbox='allow-scripts'
      referrerPolicy='no-referrer'
      srcDoc={srcDoc}
      onError={() => setFailed(true)}
      className={
        fill
          ? 'h-full w-full border-0 bg-card'
          : 'h-[420px] w-full rounded-xl border border-border bg-card'
      }
    />
  );
}
