'use client';

import * as React from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDeleteDialog } from '@/components/confirm-delete-dialog';
import { useSignOut } from '@/lib/auth/use-sign-out';
import {
  getMyPasskeys,
  isStepUpAuthError,
  notifyPasskeyAdded,
  removePasskey,
  requestPasskeyRegistrationLink,
  type MyPasskey
} from '@/features/settings/self-service';
import { userFacingError } from '@/lib/user-error';

/**
 * Passkey / WebAuthn MFA. Batch 2b -- see chainlake-gateway's
 * src/api/self-service.ts for the proxied Zitadel endpoints
 * (ListMyPasswordless/RemoveMyPasswordless for list/remove --
 * "Passwordless" at the API layer, "Passkey" as the product name).
 *
 * Supports multiple passkeys (Zitadel allows this, unlike TOTP which is
 * capped at one) -- list + add + remove-per-item, not a single
 * enabled/disabled toggle like MfaTotpCard.
 *
 * Reuses the AUTHZ-Kl3p0 step-up-auth handling established in
 * MfaTotpCard/SessionsCard -- auth-factor management right after another
 * recent security change can hit the same "sign in again" wall.
 *
 * ADDING a passkey does NOT do the WebAuthn ceremony in this page anymore
 * -- two direct approaches were tried and conclusively ruled out via real
 * testing:
 *   - X-Forwarded-Host + an Instance Trusted Domain: Zitadel uses that
 *     header for INSTANCE RESOLUTION first, which needs a registered
 *     Custom Domain, not a Trusted Domain -- failed with "Instance not
 *     found" before WebAuthn options were even generated.
 *   - Related Origin Requests (a static .well-known/webauthn file on
 *     auth.example.com): the browser accepted this and the ceremony
 *     completed (Windows Hello prompted, credential created) -- but
 *     Zitadel's own SERVER-SIDE verification independently rejected it
 *     (WEBAU-3Vb9s), since ROR is a browser-only mechanism that Zitadel's
 *     own webauthn verification code has no concept of.
 * Both failures trace back to the same cause: the actual
 * navigator.credentials.create() call happens on app.example.com, a
 * different origin than the RP ID (auth.example.com) Zitadel computes
 * from server-to-server calls.
 *
 * Now uses Zitadel's own registration-link flow instead (confirmed
 * working end to end via manual testing in Zitadel's own console before
 * this was wired up here): clicking "Add passkey" opens Zitadel's own
 * hosted setup page directly (gateway uses `returnCode` rather than
 * `sendLink`, so no email round-trip is needed), and the actual
 * ceremony runs entirely on auth.example.com -- the one domain already
 * proven to work, since it's both the RP ID and the page origin at
 * once. Listing and removing existing passkeys (regardless of where
 * they were added) still works exactly as before -- this only changes
 * how a NEW one gets added.
 *
 * Opens as a small popup (not a full tab) and auto-refreshes once it
 * closes, matching the feel of Supabase's OAuth-connect popups (Mike
 * asked directly, comparing screenshots). One real difference from that
 * comparison worth being explicit about: Supabase's GitHub flow redirects
 * back to a callback URL Supabase itself controls, letting them inject a
 * postMessage + window.close() the moment the flow finishes. This popup
 * opens ZITADEL'S OWN hosted page directly -- no Chainlake code runs on
 * it, so there's no way to be told the exact instant the ceremony
 * completes. What's used instead: polling `popup.closed` on an interval.
 * That's reliable regardless of what happens inside the popup (Zitadel
 * showing its own success screen, the user manually closing it,
 * whatever) -- the moment the window is gone, refetch automatically. The
 * manual "Refresh" button stays as a fallback for the rare case someone
 * closes the popup before actually finishing, or the poll somehow misses
 * the close event.
 *
 * Follow-up fix (Mike, testing live after the first version shipped):
 * the popup opened in the corner of the screen instead of centered, a
 * false "browser blocked the popup" toast showed even on a genuinely
 * successful open, and -- because that false-positive branch returns
 * early -- the auto-refresh-on-close polling above never even got set
 * up, so the list also silently failed to refresh after manually
 * closing the popup. All three traced back to one thing: `noopener` on
 * a cross-origin target (auth.example.com from app.example.com)
 * made window.open() return null in at least one real browser even on
 * success -- documented, spec-permitted behavior. Dropped `noopener`
 * (this popup is Zitadel's own trusted first-party page, not untrusted
 * third-party content, so not handing it a window.opener reference was
 * only ever a defense-in-depth nicety, not a real requirement here),
 * added explicit centering via screenX/screenY + outerWidth/outerHeight
 * (not window.screen.width/height, which centers on the primary monitor
 * regardless of which one the browser is actually on), and made the
 * manual Refresh button's icon spin while a fetch is in flight.
 *
 * Second follow-up (Mike, after confirming the fix above worked): asked
 * whether auto-closing the popup on success was only possible by
 * forking Zitadel's Login V2 source and running a custom image. It
 * isn't -- same-origin policy blocks READING a cross-origin window's
 * content, not CLOSING a window this page holds a reference to, which
 * is allowed regardless of what origin that window has since navigated
 * to. So instead of needing cooperation from code running inside the
 * popup (which would require patching Zitadel's own page), handleSendLink
 * now runs a second poll alongside the existing popup.closed one: it
 * snapshots this user's current passkey ids before opening the popup,
 * then periodically checks Chainlake's OWN passkey list (a request this
 * app already fully controls) for an id that wasn't in that snapshot.
 * The moment one shows up, that's unambiguous proof registration
 * succeeded, and the popup gets closed programmatically via
 * `opened.close()`. Polled less often than the popup.closed check
 * (1.5s vs 500ms) since this one is a real backend call, not a free
 * client-side property read.
 */
export function PasskeyCard() {
  const { t } = useTranslation();
  const [passkeys, setPasskeys] = React.useState<MyPasskey[] | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [sendingLink, setSendingLink] = React.useState(false);
  const [waitingForPopup, setWaitingForPopup] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [removingId, setRemovingId] = React.useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = React.useState<string | null>(null);
  const signOut = useSignOut();
  const pollRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  // See handleSendLink's own comment for what this second poll does and
  // why it's the real mechanism behind auto-closing the popup.
  const successPollRef = React.useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = React.useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    if (successPollRef.current) {
      clearInterval(successPollRef.current);
      successPollRef.current = null;
    }
  }, []);

  const refetch = React.useCallback(() => {
    setLoadError(null);
    setRefreshing(true);
    getMyPasskeys()
      .then((data) => setPasskeys(data.passkeys))
      .catch((error) => {
        const message = userFacingError(error);
        console.error('Failed to load passkeys.', error);
        setPasskeys(null);
        setLoadError(message);
      })
      .finally(() => setRefreshing(false));
  }, []);

  React.useEffect(() => {
    refetch();
  }, [refetch]);

  // Stop polling if the component unmounts (e.g. navigating away from
  // Security) while a popup is still open -- otherwise the interval
  // keeps firing and eventually calls setState on an unmounted component.
  React.useEffect(() => {
    return () => stopPolling();
  }, [stopPolling]);

  async function handleSendLink() {
    setSendingLink(true);
    try {
      const { url } = await requestPasskeyRegistrationLink();
      // A named target (not "_blank") means clicking "Add passkey" again
      // while one is already open re-focuses the same window instead of
      // spawning a second one. Sized to feel like an auth popup
      // (Supabase's own GitHub-connect flow, which Mike compared this
      // to), not a full tab, and explicitly centered on the CURRENT
      // browser window (not just the primary monitor -- screenX/screenY
      // + outerWidth/outerHeight, not window.screen.width/height, so
      // this centers correctly on whichever monitor the browser actually
      // is on in a multi-monitor setup) -- browsers otherwise default an
      // unpositioned popup to the corner, found live (Mike).
      //
      // Deliberately NOT using `noopener` anymore, despite the original
      // intent (the popup is Zitadel's own hosted page -- a trusted
      // first-party domain, not third-party content -- so not handing it
      // a window.opener reference back was a defense-in-depth nicety,
      // not a real security requirement here). Found live: `noopener`
      // combined with a cross-origin target (auth.example.com from
      // app.example.com) made window.open() return null in at
      // least one real browser even on a genuinely successful open --
      // documented, spec-permitted behavior, not a bug in this specific
      // browser -- which meant EVERY popup open showed a false "browser
      // blocked the popup" toast, AND (since that branch returns early)
      // silently skipped setting up the close-polling below entirely --
      // the same root cause was why the passkey list also never
      // auto-refreshed after closing the popup manually. Fixing the
      // false-positive detection fixes both symptoms at once, not two
      // separate bugs.
      const popupWidth = 480;
      const popupHeight = 640;
      const left = window.screenX + Math.max(0, (window.outerWidth - popupWidth) / 2);
      const top = window.screenY + Math.max(0, (window.outerHeight - popupHeight) / 2);
      const opened = window.open(
        url,
        'chainlake-passkey-setup',
        `width=${popupWidth},height=${popupHeight},left=${left},top=${top}`
      );
      // A real popup blocker still returns null/undefined, or hands back
      // a window that's immediately closed -- checked all three rather
      // than trusting a bare `!opened`, since that alone was exactly the
      // false-positive surface that caused this bug in the first place.
      if (!opened || opened.closed) {
        toast.error(t('passkey.popupBlocked'));
        return;
      }
      toast.info(t('passkey.popupInfo'));

      // Snapshot which passkey ids exist right now, before the user does
      // anything in the popup -- the success poll below compares against
      // this to detect a genuinely NEW passkey, not just re-fetching the
      // same list.
      const priorIds = new Set((passkeys ?? []).map((passkey) => passkey.id).filter(Boolean));

      stopPolling();
      setWaitingForPopup(true);

      const finishWaiting = () => {
        stopPolling();
        setWaitingForPopup(false);
        refetch();
      };

      // Poll #1: did the user close the popup manually? (e.g. gave up,
      // or Zitadel's own success screen doesn't auto-close itself)
      pollRef.current = setInterval(() => {
        if (opened.closed) finishWaiting();
      }, 500);

      // Poll #2: has a NEW passkey actually shown up? This is what
      // auto-closes the popup, and it does NOT require forking Zitadel's
      // Login V2 source or running a custom image (Mike asked directly
      // whether that was the only way) -- calling `.close()` on a window
      // THIS PAGE opened is allowed regardless of what origin that
      // window has since navigated to; same-origin policy blocks READING
      // a cross-origin window's content, not closing a window you hold a
      // reference to. So instead of needing Zitadel's own page to tell
      // us it's done (which would require patching it), this just asks
      // Chainlake's OWN passkey list -- a request we already fully
      // control -- and closes the popup ourselves the moment a passkey
      // id shows up that wasn't in the snapshot above. Polled less
      // often than the popup.closed check (1.5s vs 500ms) since this one
      // is a real backend call, not a free client-side property read.
      successPollRef.current = setInterval(() => {
        getMyPasskeys()
          .then((data) => {
            const hasNewPasskey = data.passkeys.some(
              (passkey) => passkey.id && !priorIds.has(passkey.id)
            );
            if (!hasNewPasskey) return;
            if (!opened.closed) opened.close();
            finishWaiting();
            // Fires the "a passkey was added" notification -- see
            // self-service.ts's notifyPasskeyAdded and
            // chainlake-gateway's handleNotifyPasskeyAdded for why this
            // has to be a separate, explicit call from here: adding a
            // passkey runs no gateway code at all anymore (the whole
            // ceremony happens on Zitadel's own hosted page), so this
            // detection right here is the only place that can know it
            // happened. Best-effort, matching every other notification
            // trigger in this app -- a failure here must never surface
            // as an error to the user who just successfully added a
            // real passkey.
            notifyPasskeyAdded().catch((error) => {
              console.error('Failed to send passkey-added notification.', error);
            });
          })
          .catch(() => {
            // Transient failure here is fine to ignore -- the
            // popup.closed poll above is still running as a fallback,
            // and the manual Refresh button always works regardless.
          });
      }, 1500);
    } catch (error) {
      const message = userFacingError(error);
      toast.error(isStepUpAuthError(message) ? t('passkey.stepUpRetry') : message);
    } finally {
      setSendingLink(false);
    }
  }

  async function handleRemove(id: string) {
    setRemovingId(id);
    try {
      await removePasskey(id);
      toast.success(t('passkey.removed'));
      setPasskeys((current) => current?.filter((passkey) => passkey.id !== id) ?? null);
    } catch (error) {
      const message = userFacingError(error);
      toast.error(isStepUpAuthError(message) ? t('passkey.stepUpRetry') : message);
    } finally {
      setRemovingId(null);
      setConfirmRemoveId(null);
    }
  }

  const stepUp = loadError && isStepUpAuthError(loadError);

  return (
    <Card className='border-0 bg-transparent shadow-none'>
      <CardHeader className='flex-row items-start justify-between space-y-0 px-0 pt-0'>
        <div>
          <CardTitle>{t('passkey.title')}</CardTitle>
          <CardDescription className='mt-1'>{t('passkey.desc')}</CardDescription>
        </div>
        <div className='flex shrink-0 items-center gap-1.5'>
          <Button type='button' variant='outline' size='sm' disabled={refreshing} onClick={refetch}>
            <Icons.refresh className={`mr-1.5 size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? t('common.refreshing') : t('common.refresh')}
          </Button>
          <Button
            type='button'
            size='sm'
            disabled={sendingLink || waitingForPopup}
            onClick={handleSendLink}
          >
            {sendingLink || waitingForPopup ? (
              <Icons.spinner className='mr-1.5 size-3.5 animate-spin' />
            ) : null}
            {sendingLink
              ? t('passkey.opening')
              : waitingForPopup
                ? t('passkey.waiting')
                : t('passkey.addPasskey')}
          </Button>
        </div>
      </CardHeader>
      <CardContent className='space-y-3 px-0'>
        <p className='text-muted-foreground text-body leading-relaxed'>{t('passkey.hint')}</p>
        {stepUp ? (
          <div className='border-border bg-muted/40 flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-sm font-medium'>{t('passkey.stepUpTitle')}</p>
              <p className='text-muted-foreground text-body'>{t('passkey.stepUpDesc')}</p>
            </div>
            <Button type='button' variant='outline' size='sm' onClick={() => void signOut()}>
              {t('common.signOut')}
            </Button>
          </div>
        ) : loadError ? (
          <div className='border-destructive/30 bg-destructive/5 flex items-center justify-between rounded-lg border p-4'>
            <div>
              <p className='text-destructive text-sm font-medium'>{t('passkey.errorTitle')}</p>
              <p className='text-muted-foreground text-body'>{loadError}</p>
            </div>
            <Button type='button' variant='outline' size='sm' onClick={refetch}>
              {t('common.retry')}
            </Button>
          </div>
        ) : passkeys === null ? (
          <p className='text-muted-foreground text-body'>{t('common.loading')}</p>
        ) : passkeys.length === 0 ? (
          <p className='text-muted-foreground text-body'>{t('passkey.noPasskeys')}</p>
        ) : (
          <div className='divide-border border-border divide-y rounded-lg border'>
            {passkeys.map((passkey) => (
              <div key={passkey.id} className='flex items-center justify-between gap-4 p-4'>
                <div className='flex items-center gap-3 min-w-0'>
                  <Icons.circleCheck className='text-primary-strong size-5 shrink-0' />
                  <p className='truncate text-body font-normal'>{passkey.name || 'Passkey'}</p>
                </div>
                <Button
                  type='button'
                  variant='outline'
                  size='sm'
                  disabled={removingId === passkey.id || !passkey.id}
                  onClick={() => passkey.id && setConfirmRemoveId(passkey.id)}
                >
                  {removingId === passkey.id ? t('passkey.removing') : t('common.remove')}
                </Button>
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <ConfirmDeleteDialog
        open={confirmRemoveId !== null}
        onOpenChange={(open) => !open && setConfirmRemoveId(null)}
        title={t('passkey.confirmRemoveTitle')}
        description={t('passkey.confirmRemoveDesc')}
        confirmLabel={t('common.remove')}
        loadingLabel={t('passkey.removing')}
        loading={removingId !== null}
        onConfirm={() => {
          if (confirmRemoveId) void handleRemove(confirmRemoveId);
        }}
      />
    </Card>
  );
}
