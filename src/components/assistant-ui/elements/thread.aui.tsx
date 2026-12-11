'use client';

// Icon exception: assistant-ui fork, see DESIGN §2.4

import {
  ComposerAttachments,
  UserMessageAttachments
} from '@/components/assistant-ui/elements/attachment.aui';
import { MarkdownText } from '@/components/assistant-ui/elements/markdown-text';
import { ToolFallback, toolCallChips } from '@/components/assistant-ui/elements/tool-fallback.aui';
import { SqlBlock } from '@/features/ai-agent/components/sql-block';
import { InlineTraceContext } from '@/features/ai-agent/components/inline-trace-context';
import { TooltipIconButton } from '@/components/assistant-ui/elements/tooltip-icon-button';
import { ChartDataPart } from '@/features/ai-agent/aui/chart-part';
import { MessageTimingBadge } from '@/components/assistant-ui/elements/message-timing.aui';
import { clearRunStart, runElapsedMs } from '@/components/assistant-ui/elements/pending-run-timer';
import {
  COMPOSER_FOCUS_WINDOW_MS,
  clearComposerFocusRequest,
  composerFocusRequestAge
} from '@/components/assistant-ui/elements/composer-focus';
import { stripActivitySubject, thinkingSummary } from '@/features/ai-agent/utils/helpers';
import { DASHBOARD_RENDER_TOOL_NAMES } from '@/features/ai-agent/utils/dashboard-card-select';
import {
  buildRunActivityPlan,
  formatRunDuration,
  formatRunElapsed,
  type RunActivityPart
} from '@/features/ai-agent/utils/run-activity-plan';
import {
  RunActivity,
  type RunActivityStatus
} from '@/components/assistant-ui/elements/run-activity';
import { AssistantDashboardCard } from '@/features/ai-agent/components/dashboard-summary-card';
import { AssistantAppCard } from '@/features/ai-agent/components/app-summary-card';
import { APP_RENDER_TOOL_NAMES } from '@/features/ai-agent/utils/app-card-select';
import { DashboardPatchCard } from '@/features/ai-agent/components/dashboard-patch-card';
import { Button } from '@/components/ui/button';
import { Icons } from '@/components/icons';
import { cn } from '@/lib/utils';
import {
  ActionBarMorePrimitive,
  ActionBarPrimitive,
  AuiIf,
  type AssistantState,
  ComposerPrimitive,
  type DataMessagePartProps,
  ErrorPrimitive,
  MessagePrimitive,
  type ReasoningMessagePartProps,
  SuggestionPrimitive,
  ThreadPrimitive,
  type TextMessagePartComponent,
  type ToolCallMessagePartProps,
  useAui,
  useAuiState,
  useScrollLock
} from '@assistant-ui/react';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BrainIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  LoaderIcon,
  MicIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RefreshCwIcon,
  SquareIcon
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  type ComponentProps,
  type FC,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState
} from 'react';

/**
 * Ref callback that focuses the composer input on mount. Mirrors the
 * project-wide alternative to the `autoFocus` attribute (rejected by the
 * jsx-a11y linter) used in dashboard-listing.tsx.
 */
function focusOnMount(element: HTMLTextAreaElement | null): void {
  if (!element) return;
  // Never claim focus from a hidden surface: closed push panels stay mounted
  // (`inert` handles the rest), and a 0-width composer that steals the caret
  // leaves the user typing into nothing.
  const isVisible = () =>
    element.isConnected && element.offsetParent !== null && element.getClientRects().length > 0;
  if (typeof window !== 'undefined') {
    window.requestAnimationFrame(() => {
      if (isVisible()) element.focus();
    });
  } else if (isVisible()) {
    element.focus();
  }
}

// Empty thread -> centered welcome + composer. A switched thread still
// fetching history shows a skeleton instead of the welcome screen.
const isNewChatView = (s: AssistantState) =>
  s.thread.messages.length === 0 && (!s.thread.isLoading || s.threads.isLoading);

const isHistoryLoadingView = (s: AssistantState) =>
  s.thread.messages.length === 0 &&
  s.thread.isLoading &&
  !s.thread.isDisabled &&
  !s.threads.isLoading;

const ThreadHistorySkeleton: FC = () => {
  const { t } = useTranslation();
  return (
    <div
      data-slot='aui_thread-history-skeleton'
      role='status'
      className='animate-in fade-in fill-mode-both flex flex-col [animation-delay:150ms] [animation-duration:200ms]'
    >
      <span className='sr-only'>{t('agentV2.loadingConversation')}</span>
      <div className='flex animate-pulse flex-col gap-y-6 motion-reduce:animate-none'>
        <div className='bg-muted ml-auto h-9 w-2/5 rounded-xl' />
        <div className='flex flex-col gap-y-2'>
          <div className='bg-muted h-4 w-11/12 rounded-md' />
          <div className='bg-muted h-4 w-4/5 rounded-md' />
          <div className='bg-muted h-4 w-3/5 rounded-md' />
        </div>
        <div className='bg-muted ml-auto h-9 w-1/3 rounded-xl' />
        <div className='flex flex-col gap-y-2'>
          <div className='bg-muted h-4 w-10/12 rounded-md' />
          <div className='bg-muted h-4 w-2/3 rounded-md' />
        </div>
      </div>
    </div>
  );
};

export const Thread: FC<{
  welcomeTitle?: string;
  welcomeDescription?: string;
  composerTopSlot?: React.ReactNode;
  /** Trigger declarations rendered inside the composer's TriggerPopoverRoot
      (e.g. the @ mention popover) — they must share the Root with the Input. */
  composerTriggerSlot?: React.ReactNode;
  /** Extra controls in the composer action row (e.g. the model picker). */
  composerActionSlot?: React.ReactNode;
  /** Context meter rendered first in the send-side action row (left of Send). */
  composerMeterSlot?: React.ReactNode;
  /** Empty-thread composer placement. `centered` (default) anchors the
      welcome + composer block to the viewport middle (fullscreen page);
      `docked` keeps the welcome centered but docks the composer to the
      bottom (Databricks-style side panel). */
  emptyComposer?: 'centered' | 'docked';
}> = ({
  welcomeTitle,
  welcomeDescription,
  composerTopSlot,
  composerTriggerSlot,
  composerActionSlot,
  composerMeterSlot,
  emptyComposer = 'centered'
}) => {
  const isEmpty = useAuiState(isNewChatView);
  // Follow the bottom while a run streams so fresh trace rows stay visible
  // without manual scrolling. The viewport hook yields the moment the user
  // scrolls up; the scroll-to-bottom button remains for jumping back down.
  const isRunning = useAuiState((s) => s.thread.isRunning);
  // Keep following through the SETTLE re-layout. The live block (pending
  // placeholder + expanded reasoning/trace) is far taller than the settled
  // answer, so at the end of a turn the transcript collapses by hundreds of
  // px; with autoScroll already off, the viewport kept its old scrollTop,
  // the browser clamped it, and the thread visibly jumped up — briefly
  // re-painting the previous answer before the next stream started. The
  // trailing window keeps the bottom pinned while that collapse lands.
  const [followBottom, setFollowBottom] = useState(isRunning);
  useEffect(() => {
    if (isRunning) {
      setFollowBottom(true);
      return undefined;
    }
    // Run settled: drop the clock so the next send starts from zero (a
    // stale stamp made a brand-new chat open at "12s").
    clearRunStart();
    const timer = window.setTimeout(() => setFollowBottom(false), 1200);
    return () => window.clearTimeout(timer);
  }, [isRunning]);

  return (
    <ThreadPrimitive.Root
      // Composer surface: pure white in light mode, unchanged dark tint.
      // (Kept as classes, not inline style, so the dark: variant applies —
      // inline style would win over the stylesheet unconditionally.)
      // Body copy is `text-sm` (14px), matching the rest of the console
      // (user-confirmed 2026-11-03: 15px read one step too large in thread
      // bubbles and the composer). Scoped parts (badges, headers,
      // code blocks) keep their own sizes; the composer input below
      // repeats `text-sm` because assistant-ui sets its own base.
      className='aui-root aui-thread-root @container flex h-full flex-col text-sm [--composer-bg:white] dark:[--composer-bg:color-mix(in_oklab,var(--color-muted)_30%,transparent)]'
      style={{
        ['--thread-max-width' as string]: '768px',
        // 12px matches opencode's composer/panel radius (rounded-xl);
        // user bubbles, edit composer and the docked footer inherit it.
        ['--composer-radius' as string]: '0.75rem',
        ['--composer-padding' as string]: '8px'
      }}
    >
      <ThreadPrimitive.Viewport
        turnAnchor='top'
        autoScroll={followBottom}
        data-slot='aui_thread-viewport'
        // No `scroll-smooth`: on send the thread switches the footer from
        // centered-absolute to docked-sticky while inserting the user +
        // pending-assistant turn, which jumps scrollHeight/scrollTop. With
        // smooth scrolling the browser animates that anchoring correction,
        // so the pending blue dot visibly slides from the viewport top to
        // below the user bubble. Instant positioning paints it directly in
        // its final spot; explicit button scrolls still pass their own
        // behavior via the library.
        className='relative flex flex-1 flex-col overflow-x-auto overflow-y-scroll'
      >
        <div
          className={cn(
            // 768px total: the max-width variable names the composer width
            // and px-4 gutters sit outside it.
            'relative mx-auto flex w-full max-w-[calc(var(--thread-max-width)+2rem)] flex-1 flex-col px-4 pt-4'
          )}
        >
          <AuiIf condition={isHistoryLoadingView}>
            <ThreadHistorySkeleton />
          </AuiIf>

          <div data-slot='aui_message-group' className='mb-14 flex flex-col gap-y-6 empty:hidden'>
            <ThreadPrimitive.Messages>{() => <ThreadMessage />}</ThreadPrimitive.Messages>
          </div>

          {/* Docked empty state (side panel): the welcome stays vertically
              centered in the transcript area while the composer below docks
              to the bottom — Databricks layout. Centered mode (fullscreen)
              keeps the welcome + composer as one absolute block instead. */}
          <AuiIf condition={(s) => emptyComposer === 'docked' && isNewChatView(s)}>
            <div className='flex flex-1 flex-col justify-center'>
              <ThreadWelcome title={welcomeTitle} description={welcomeDescription} />
            </div>
          </AuiIf>

          <ThreadPrimitive.ViewportFooter
            className={cn(
              // Docked footer breathing room is 8px all round (opencode
              // parity): pb-2 under the pill, px-2 composer padding.
              // Solid card background (docked only): the sticky footer
              // overlaps scrolled turns, so it must be opaque — otherwise
              // content stays readable in the strip below the pill
              // instead of fading out above the composer like opencode's
              // timeline mask. Seamless because the thread column itself
              // sits on the same card white.
              'aui-thread-viewport-footer flex flex-col gap-4 overflow-visible',
              // Empty thread: the whole welcome block (title + composer)
              // centers on the BROWSER vertical center. Bottom edge sits
              // at 50dvh, then translate-y-1/2 (half of the footer's own
              // height, so it tracks title/composer size changes with no
              // magic numbers) drops the block center onto the middle
              // line. The thread area sits below the app top bar, so
              // anchoring to 50% of the thread area would land below the
              // viewport center; viewport units sidestep the header
              // height entirely and stay exact on every resolution.
              // Active thread (and docked empty state): normal flow.
              isEmpty && emptyComposer === 'centered'
                ? 'absolute inset-x-4 bottom-[50dvh] translate-y-1/2'
                : 'sticky bottom-0 mt-auto rounded-t-(--composer-radius) bg-card pb-2'
            )}
          >
            <AuiIf condition={(s) => emptyComposer === 'centered' && isNewChatView(s)}>
              <ThreadWelcome title={welcomeTitle} description={welcomeDescription} />
            </AuiIf>
            <ThreadScrollToBottom />
            {composerTopSlot}
            {/* The composer wrapper anchors the suggestions overlay: they
                float below the input (absolute, zero layout footprint), so
                typing — which hides them — never moves the composer. Only
                submitting (footer docks to the bottom) relocates it. */}
            <div className='relative'>
              {!isEmpty && (
                <div
                  aria-hidden='true'
                  className='thread-composer-fade pointer-events-none absolute inset-x-0 -top-8 z-10 h-8'
                />
              )}
              {/* z-20: the pill (ring + shadow) must paint ABOVE the fade
                  strip (z-10), which overlaps the box's top 2px — otherwise
                  the focused ring reads on three sides with an invisible
                  top edge, and the resting shadow clips asymmetrically.
                  Plain block hugging the pill (zero layout effect); the
                  suggestions overlay below never overlaps the box. */}
              <div className='relative z-20'>
                <Composer
                  actionSlot={composerActionSlot}
                  triggerSlot={composerTriggerSlot}
                  meterSlot={composerMeterSlot}
                />
              </div>
              <AuiIf condition={(s) => isNewChatView(s) && s.composer.isEmpty}>
                <div className='absolute inset-x-0 top-full z-10 max-h-56 overflow-y-auto pt-2'>
                  <ThreadSuggestions />
                </div>
              </AuiIf>
            </div>
          </ThreadPrimitive.ViewportFooter>
        </div>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
};

const ThreadMessage: FC = () => {
  const role = useAuiState((s) => s.message.role);
  const isEditing = useAuiState((s) => s.message.composer.isEditing);

  if (isEditing) return <EditComposer />;
  if (role === 'user') return <UserMessage />;
  return <AssistantMessage />;
};

const ThreadScrollToBottom: FC = () => {
  const { t } = useTranslation();
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <TooltipIconButton
        tooltip={t('agentV2.scrollToBottom')}
        variant='outline'
        className='aui-thread-scroll-to-bottom dark:border-border dark:bg-background dark:hover:bg-accent absolute -top-12 z-10 self-center rounded-full p-4 disabled:invisible'
      >
        <ArrowDownIcon />
      </TooltipIconButton>
    </ThreadPrimitive.ScrollToBottom>
  );
};

// Welcome header. The caller supplies the fully-composed title (the v2
// page passes the v1-style time greeting + user name; the docked panel
// passes its own); otherwise the generic welcome string is used.
const ThreadWelcome: FC<{ title?: string; description?: string }> = ({ title, description }) => {
  const { t } = useTranslation();
  return (
    <div className='aui-thread-welcome-root mb-6 flex flex-col px-2 text-center'>
      <p className='aui-thread-welcome-message-inner fade-in slide-in-from-bottom-1 animate-in fill-mode-both text-2xl font-medium tracking-tight duration-200 sm:text-3xl'>
        {title ?? t('agentV2.welcome')}
      </p>
      {description ? (
        <p className='text-muted-foreground mx-auto mt-1 max-w-60 text-xs'>{description}</p>
      ) : null}
    </div>
  );
};

const ThreadSuggestions: FC = () => {
  return (
    <div className='aui-thread-welcome-suggestions flex w-full flex-col'>
      <ThreadPrimitive.Suggestions>{() => <ThreadSuggestionItem />}</ThreadPrimitive.Suggestions>
    </div>
  );
};

const ThreadSuggestionItem: FC = () => {
  return (
    <div className='aui-thread-welcome-suggestion-display fade-in slide-in-from-bottom-2 animate-in fill-mode-both duration-200'>
      <SuggestionPrimitive.Trigger send asChild>
        <button
          type='button'
          className='aui-thread-welcome-suggestion group hover:bg-foreground/[0.03] focus-visible:ring-ring/30 flex w-full cursor-pointer items-baseline gap-2.5 rounded-md px-2 py-2 text-start text-sm transition-colors outline-none focus-visible:ring-[2px] motion-reduce:transition-none'
        >
          <span
            aria-hidden
            className='text-muted-foreground/60 group-hover:text-foreground font-mono text-xs transition-colors motion-reduce:transition-none'
          >
            {'>'}
          </span>
          <span className='min-w-0 flex-1 truncate'>
            <SuggestionPrimitive.Title className='aui-thread-welcome-suggestion-text-1 text-foreground text-body' />{' '}
            <SuggestionPrimitive.Description className='aui-thread-welcome-suggestion-text-2 text-muted-foreground empty:hidden' />
          </span>
        </button>
      </SuggestionPrimitive.Trigger>
    </div>
  );
};

const Composer: FC<{
  actionSlot?: React.ReactNode;
  triggerSlot?: React.ReactNode;
  meterSlot?: React.ReactNode;
}> = ({ actionSlot, triggerSlot, meterSlot }) => {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const attachmentCount = useAuiState((s) => s.composer.attachments.length);
  const uploadBusy = useAuiState((s) =>
    (s.composer.attachments ?? []).some(
      (attachment) =>
        attachment != null &&
        (attachment.status?.type === 'running' || attachment.status?.type === 'incomplete')
    )
  );
  const prevAttachmentCountRef = useRef(attachmentCount);
  const lastBusyToastRef = useRef(0);
  const lastNotReadyToastRef = useRef(0);
  // QA-2602: Enter before the runtime can send (no model yet / AI disabled)
  // is swallowed silently by the runtime gate. Mirror the attachments-busy
  // pattern: block the submit, say why, keep the typed text. Running turns
  // are excluded -- the runtime owns queue/cancel semantics mid-stream.
  const canSend = useAuiState((s) => s.composer.canSend);
  const composerText = useAuiState((s) => s.composer.text);
  const threadDisabled = useAuiState((s) => s.thread.isDisabled);
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  // Focus claim after an explicit "New chat" (or any composer focus request).
  //
  // The symptom this fixes (reported on Windows/Edge, every time): clicking
  // New chat briefly focuses the composer, then the caret vanishes to
  // `body` and typing does nothing until the user clicks. Root cause is a
  // mount race — the runtime scope remounts, the composer mounts once or
  // twice, and a mount-time `focus()` is silently dropped whenever that
  // mount lands while the input is still `disabled`. Nothing reclaims focus
  // afterwards.
  //
  // So the claim is driven by the request, not by the view: any composer
  // instance mounted within COMPOSER_FOCUS_WINDOW_MS keeps re-claiming
  // focus until it sticks (input enabled AND already focused for a frame).
  // A focused button/row does NOT count as user intent here — the user just
  // clicked New chat, and Edge parks focus on the clicked button. Only real
  // input (pointerdown/keydown) or a focused editable/popup cancels, so the
  // claim never fights the user.
  useEffect(() => {
    if (composerFocusRequestAge() > COMPOSER_FOCUS_WINDOW_MS) return;
    let cancelled = false;
    let frames = 0;
    let heldFrames = 0;
    const stop = () => {
      cancelled = true;
      window.removeEventListener('pointerdown', stop, true);
      window.removeEventListener('keydown', stop, true);
    };
    window.addEventListener('pointerdown', stop, true);
    window.addEventListener('keydown', stop, true);
    const tick = () => {
      if (cancelled) return;
      const el = inputRef.current;
      // Hidden composers (closed push panel: 0-width, pointer-events none)
      // must never claim: that is what stole the caret on New chat.
      const visible = el !== null && el.offsetParent !== null && el.getClientRects().length > 0;
      if (el && visible && !el.disabled) {
        if (document.activeElement === el) {
          if (++heldFrames >= 2) {
            clearComposerFocusRequest();
            stop();
            return;
          }
        } else {
          heldFrames = 0;
          const active = document.activeElement;
          const takenElsewhere =
            active instanceof HTMLElement &&
            active !== el &&
            active.closest(
              'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]'
            ) !== null;
          if (!takenElsewhere) el.focus({ preventScroll: true });
        }
      }
      if (++frames < 300 && !cancelled) requestAnimationFrame(tick);
      else stop();
    };
    const raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      stop();
    };
  }, []);
  useEffect(() => {
    const prev = prevAttachmentCountRef.current;
    prevAttachmentCountRef.current = attachmentCount;
    // Picking a file (or dropping one) moves focus out of the input — the
    // native file dialog parks it on the picker button, a drop parks it on
    // the dropzone — forcing an extra click before typing. Hand focus back
    // when an attachment lands. Only growth triggers (removal/progress
    // leave focus alone), and never steal it from dialogs, menus, or
    // another editable field.
    if (attachmentCount > prev) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== inputRef.current) {
        if (
          active.closest(
            '[role="dialog"], [role="menu"], [data-radix-popper-content-wrapper], input, textarea'
          )
        )
          return;
        inputRef.current?.focus({ preventScroll: true });
      }
    }
  }, [attachmentCount]);
  // QA-2602: Enter before the runtime can send (no model yet / AI disabled)
  // must surface a hint instead of dispatching into the void. Capture phase:
  // the runtime consumes the key on bubble, so form-level prevention would
  // be too late. Empty submits and mid-stream turns are untouched.
  const guardNotReadySubmit = (event: React.KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    if (uploadBusy || threadRunning || !composerText.trim()) return;
    if (threadDisabled || !canSend) {
      event.preventDefault();
      event.stopPropagation();
      const now = Date.now();
      if (now - lastNotReadyToastRef.current > 2500) {
        lastNotReadyToastRef.current = now;
        toast.info(t('agent.selectModelFirst'));
      }
    }
  };
  return (
    <ComposerPrimitive.Root
      className='aui-composer-root relative flex w-full flex-col'
      onKeyDownCapture={guardNotReadySubmit}
      onSubmit={(event) => {
        // Uploads in flight: swallow the form submit (Enter key) with an
        // explicit hint instead of dispatching a file-less turn. The runtime
        // also refuses via isSendDisabled — this is the visible half, plus a
        // guard for any submit path the runtime gate doesn't cover.
        // Throttled so holding Enter doesn't stack toasts.
        if (uploadBusy) {
          event.preventDefault();
          const now = Date.now();
          if (now - lastBusyToastRef.current > 2500) {
            lastBusyToastRef.current = now;
            toast.info(t('agentV2.uploadingAttachments'));
          }
          return;
        }
        // QA-2602 (fallback): non-keyboard submits landing here while the
        // runtime can't send are also swallowed. The primary guard lives
        // in onKeyDownCapture above.
        if (!threadRunning && (threadDisabled || !canSend) && composerText.trim()) {
          event.preventDefault();
        }
      }}
    >
      <ComposerPrimitive.AttachmentDropzone asChild>
        <div
          data-slot='aui_composer-shell'
          // Borderless floating card, opencode parity: the resting edge is
          // the raised shadow (shadow-md), not a hairline — focus shows
          // the tight ring instead of a border recolor. The transparent
          // border reserves layout so the drag-dashed state never shifts
          // content by a pixel.
          className='focus-within:ring-ring/30 data-[dragging=true]:border-ring relative flex w-full cursor-default flex-col gap-2 rounded-(--composer-radius) border border-transparent bg-(--composer-bg) p-(--composer-padding) shadow-md transition-[border-color,box-shadow] focus-within:ring-2 data-[dragging=true]:border-dashed data-[dragging=true]:bg-[color-mix(in_oklab,var(--color-accent)_50%,var(--color-background))]'
        >
          <ComposerAttachments />
          {/*
            Trigger declarations (e.g. the @ mention popover) MUST live
            inside this Root together with the Input: the Root provides the
            composer-input plugin registry that forwards cursor position
            and key handling from the Input to the triggers. A Root placed
            anywhere else (e.g. the action row) leaves the Input unwired
            and the trigger never activates.
          */}
          <ComposerPrimitive.TriggerPopoverRoot>
            <ComposerPrimitive.Input
              placeholder={t('agentV2.composerPlaceholder')}
              // Touch devices (WhatsApp/Slack/ChatGPT pattern): the soft
              // Return key inserts a newline, sending moves to the Send
              // button. Supported since @assistant-ui/react 0.15.
              unstable_insertNewlineOnTouchEnter
              className='aui-composer-input placeholder:text-muted-foreground text-body max-h-48 min-h-10 w-full resize-none bg-transparent px-2.5 py-1 leading-5 outline-none pointer-coarse:text-base'
              rows={1}
              ref={(element) => {
                inputRef.current = element;
                focusOnMount(element);
              }}
              aria-label={t('agentV2.composerAriaLabel')}
            />
            {triggerSlot}
          </ComposerPrimitive.TriggerPopoverRoot>
          <ComposerAction actionSlot={actionSlot} meterSlot={meterSlot} />
        </div>
      </ComposerPrimitive.AttachmentDropzone>
    </ComposerPrimitive.Root>
  );
};

const ComposerAction: FC<{ actionSlot?: React.ReactNode; meterSlot?: React.ReactNode }> = ({
  actionSlot,
  meterSlot
}) => {
  const { t } = useTranslation();
  const aui = useAui();
  // The stop control only cancels the send while no run it could stop is going.
  const isSending = useAuiState(
    (s) =>
      s.composer.submission !== undefined && !(s.thread.isRunning && s.thread.capabilities.cancel)
  );
  // Single send button for every state (the Send primitive renders null
  // when disabled, which previously forced a two-element placeholder
  // dance that could double-render). `sendDisabled` mirrors the
  // primitive's predicate exactly, so styling/tooltip/click always agree
  // with whether a send would actually go through.
  // Attachments still uploading (or failed) must not be sent: the gateway
  // needs a fileId, which only exists once the adapter reaches
  // `requires-action`. Sending early silently drops the file.
  const attachmentsBusy = useAuiState((s) =>
    (s.composer.attachments ?? []).some(
      (attachment) =>
        attachment != null &&
        (attachment.status?.type === 'running' || attachment.status?.type === 'incomplete')
    )
  );
  const sendDisabled =
    useAuiState(
      (s) =>
        s.thread.isDisabled ||
        !s.composer.canSend ||
        (s.thread.isRunning && !s.thread.capabilities.queue && s.thread.voice === undefined)
    ) || attachmentsBusy;
  // Anti-flicker: the moment Enter is pressed the text clears, so `canSend`
  // drops to false for a beat before the run starts and `cancelVisible`
  // takes over. Styling off that raw flag made the send button flash pale
  // ("Type a message") and then fade back to dark through its
  // transition-all before swapping to Stop. While a submission is in flight
  // the button keeps its active look and label.
  const submissionPending = useAuiState((s) => s.composer.submission !== undefined);
  const sendLooksDisabled = sendDisabled && !submissionPending;
  const threadDisabled = useAuiState((s) => s.thread.isDisabled);
  const cancelVisible = useAuiState(
    (s) =>
      s.composer.canCancel && (s.thread.voice === undefined || s.composer.submission !== undefined)
  );

  return (
    <div className='aui-composer-action-wrapper relative flex cursor-default items-center justify-between'>
      <div className='flex items-center gap-1.5'>{actionSlot}</div>
      <div className='flex items-center gap-1.5'>
        {meterSlot}
        <AuiIf condition={(s) => s.thread.capabilities.dictation}>
          <AuiIf condition={(s) => s.composer.dictation == null}>
            <ComposerPrimitive.Dictate asChild>
              <TooltipIconButton
                tooltip={t('agentV2.voiceInput')}
                side='bottom'
                type='button'
                variant='ghost'
                size='icon'
                className='aui-composer-dictate text-muted-foreground hover:text-foreground size-7 rounded-full pointer-coarse:size-11'
                aria-label={t('agentV2.voiceInput')}
              >
                <MicIcon className='aui-composer-dictate-icon size-4 pointer-coarse:size-5' />
              </TooltipIconButton>
            </ComposerPrimitive.Dictate>
          </AuiIf>
          <AuiIf condition={(s) => s.composer.dictation != null}>
            <ComposerPrimitive.StopDictation asChild>
              <TooltipIconButton
                tooltip={t('agentV2.stopDictation')}
                side='bottom'
                type='button'
                variant='ghost'
                size='icon'
                className='aui-composer-stop-dictation text-destructive size-7 rounded-full pointer-coarse:size-11'
                aria-label={t('agentV2.stopDictation')}
              >
                <SquareIcon className='aui-composer-stop-dictation-icon size-3.5 animate-pulse fill-current' />
              </TooltipIconButton>
            </ComposerPrimitive.StopDictation>
          </AuiIf>
        </AuiIf>
        <AuiIf
          condition={(s) =>
            !s.composer.canCancel ||
            (s.thread.voice !== undefined && s.composer.submission === undefined)
          }
        >
          {!cancelVisible && !threadDisabled && (
            <TooltipIconButton
              tooltip={
                attachmentsBusy
                  ? t('agentV2.uploadingAttachments')
                  : sendDisabled
                    ? t('agentV2.typeMessage')
                    : t('agentV2.sendMessage')
              }
              side='bottom'
              type='button'
              variant='default'
              size='icon'
              className={
                // `transition-none`: the armed/pale flip happens within one
                // frame of Enter (text clears before the submission lands),
                // and the base Button's transition-all animated that flip as
                // a 200ms pale->dark fade — the visible send-area flash.
                sendLooksDisabled
                  ? 'aui-composer-send size-7 cursor-default rounded-lg border-transparent bg-foreground/10 text-muted-foreground transition-none hover:border-transparent hover:bg-foreground/10 hover:text-muted-foreground pointer-coarse:size-11'
                  : 'aui-composer-send size-7 rounded-lg border-transparent bg-foreground text-background transition-none hover:border-transparent hover:bg-foreground/90 hover:text-background pointer-coarse:size-11'
              }
              aria-label={
                attachmentsBusy
                  ? t('agentV2.uploadingAttachments')
                  : sendLooksDisabled
                    ? t('agentV2.typeMessage')
                    : t('agentV2.sendMessage')
              }
              onClick={() => {
                if (!sendDisabled) aui.composer.send();
              }}
            >
              <ArrowUpIcon className='aui-composer-send-icon size-4 pointer-coarse:size-5' />
            </TooltipIconButton>
          )}
        </AuiIf>
        <AuiIf
          condition={(s) =>
            s.composer.canCancel &&
            (s.thread.voice === undefined || s.composer.submission !== undefined)
          }
        >
          <ComposerPrimitive.Cancel asChild>
            {/* Same fill as the send button (bg-foreground): the red
                destructive treatment read as an error state, not a stop
                control. Dark mode follows the same tokens. Touch targets grow to
                44px on coarse pointers (opencode touch bar parity). */}
            <TooltipIconButton
              tooltip={isSending ? t('agentV2.cancelSending') : t('agentV2.stopGenerating')}
              side='bottom'
              type='button'
              variant='default'
              size='icon'
              className='aui-composer-cancel size-7 rounded-lg border-transparent bg-foreground text-background hover:border-transparent hover:bg-foreground/90 hover:text-background pointer-coarse:size-11'
              aria-label={isSending ? t('agentV2.cancelSending') : t('agentV2.stopGenerating')}
            >
              <span
                aria-hidden
                className='aui-composer-cancel-icon block size-3 shrink-0 rounded-xs bg-current'
              />
            </TooltipIconButton>
          </ComposerPrimitive.Cancel>
        </AuiIf>
      </div>
    </div>
  );
};

const MessageError: FC = () => {
  return (
    <MessagePrimitive.Error>
      <ErrorPrimitive.Root className='aui-message-error-root border-destructive bg-destructive/10 text-destructive dark:bg-destructive/5 mt-2 rounded-md border p-3 text-sm dark:text-red-200'>
        <ErrorPrimitive.Message className='aui-message-error-message line-clamp-2' />
      </ErrorPrimitive.Root>
    </MessagePrimitive.Error>
  );
};

/**
 * Silent-cutoff notice: when the SSE stream dies mid-answer (worker
 * force-terminated, dropped connection) the runtime marks the message
 * interrupted but shows nothing — the reply just ends mid-sentence next to
 * an active-looking Retry button. This states what happened; Retry below
 * regenerates the answer.
 */
const AssistantInterruptedNotice: FC = () => {
  const { t } = useTranslation();
  const interrupted = useAuiState(
    (s) =>
      s.message.status?.type === 'incomplete' &&
      (s.message.status as { reason?: string }).reason === 'other'
  );
  if (!interrupted) return null;
  return (
    <div
      data-slot='aui_interrupted-notice'
      role='status'
      className='mt-2 flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300'
    >
      <Icons.warning aria-hidden className='size-3.5 shrink-0' />
      <span className='min-w-0 flex-1 leading-snug'>
        {t('agent.thinkingInterrupted', { defaultValue: 'Thinking interrupted' })} ·{' '}
        {t('agent.interruptedRetryHint', {
          defaultValue: 'The response was cut off — press Retry to continue.'
        })}
      </span>
    </div>
  );
};

/** Tool calls rendered with a frozen-SQL body instead of generic args. */
const SQL_TOOLS = new Set(['run_select_query', 'run_query']);

/**
 * SQL tool row: the standard ToolFallback trigger (status icon, name,
 * key-param chips, duration, chevron) with a SqlBlock body (formatted SQL
 * + Copy + Open in Explorer) instead of the generic args/result dump.
 * Falls back to the generic ToolFallback when the args carry no SQL.
 * Default collapsed, opened only by hand.
 */
const SqlToolCallRow: FC<ComponentProps<typeof ToolFallback>> = (props) => {
  const { toolName, argsText, result, status } = props;
  const [open, setOpen] = useState(false);
  const trace = useContext(InlineTraceContext);
  let sql: string | null = null;
  try {
    const parsed: unknown = argsText ? JSON.parse(argsText) : undefined;
    const candidate =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).sql
        : undefined;
    if (typeof candidate === 'string' && candidate.trim()) sql = candidate;
  } catch {
    sql = null;
  }
  if (!sql) return <ToolFallback {...props} />;
  const failed = status?.type === 'incomplete' && status.reason !== 'cancelled';
  return (
    <ToolFallback.Root open={open} onOpenChange={setOpen}>
      <ToolFallback.Trigger
        toolName={toolName}
        status={status}
        chips={toolCallChips(argsText, result)}
      />
      <ToolFallback.Content>
        <SqlBlock sql={sql} queryId={null} workspaceId={trace?.workspaceId ?? null} />
        <ToolFallback.Error status={status} />
        {failed ? <ToolFallback.Retry /> : null}
      </ToolFallback.Content>
    </ToolFallback.Root>
  );
};

/**
 * Commentary row inside a Run activity disclosure: one summary line, never
 * expandable — the same language as the official element's activity entries.
 * The model-provided summary wins; otherwise the first-sentence heuristic.
 */
const RunCommentaryRow: FC<ReasoningMessagePartProps> = ({ text, unstable_summary }) => {
  const modelTitle =
    typeof unstable_summary === 'string' && unstable_summary.trim()
      ? stripActivitySubject(unstable_summary)
      : null;
  const title =
    modelTitle ||
    stripActivitySubject(thinkingSummary(typeof text === 'string' ? text : '')) ||
    'Thinking';
  return (
    <div
      data-slot='run-activity-commentary'
      className='text-run-activity-foreground flex min-h-6 max-w-none items-center gap-2 text-body'
    >
      <BrainIcon aria-hidden className='size-3.5 shrink-0' />
      <span className='min-w-0 truncate'>{title}</span>
    </div>
  );
};

/**
 * Tool row inside the disclosure. SQL tools keep their frozen-SQL body, the
 * dashboard patch keeps its confirm card, and dashboard/app renders collapse
 * to nothing — they surface as the message's terminal card instead.
 */
const RunToolRow: FC<ToolCallMessagePartProps> = (props) => {
  if (SQL_TOOLS.has(props.toolName)) return <SqlToolCallRow {...props} />;
  if (props.toolName === 'patch_dashboard') {
    return <DashboardPatchCard argsText={props.argsText} result={props.result} />;
  }
  if (DASHBOARD_RENDER_TOOL_NAMES.has(props.toolName)) return null;
  if (APP_RENDER_TOOL_NAMES.has(props.toolName)) return null;
  return <ToolFallback {...props} />;
};

/**
 * Grouped tool row (opencode FileGroup pattern): consecutive same-family
 * calls fold behind one header ("Read N files" / "Ran N queries") that
 * expands to the regular per-tool rows. Members render through the same
 * `PartByIndex` + `RUN_PART_COMPONENTS` path as flat rows, so SQL bodies,
 * retry buttons and approval states behave identically.
 *
 * Auto-collapse: groups open while the turn runs and settle closed the
 * first time the run finishes — unless the user already toggled them,
 * which always wins.
 */
const RunToolGroupRow: FC<{
  family: 'read' | 'query';
  partIndices: number[];
  running: boolean;
}> = ({ family, partIndices, running }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(running);
  const touchedRef = useRef(false);
  const wasRunningRef = useRef(running);
  useEffect(() => {
    if (wasRunningRef.current && !running && !touchedRef.current) setOpen(false);
    wasRunningRef.current = running;
  }, [running]);
  const label =
    family === 'read'
      ? t('agentV2.readFiles', { count: partIndices.length })
      : t('agentV2.ranQueries', { count: partIndices.length });
  const FamilyIcon = family === 'read' ? Icons.report : Icons.database;
  return (
    <div data-slot='aui_run-tool-group' className='flex w-full flex-col'>
      <button
        type='button'
        onClick={() => {
          touchedRef.current = true;
          setOpen((current) => !current);
        }}
        aria-expanded={open}
        aria-label={label}
        className='group/grourow flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring'
      >
        {running ? (
          <LoaderIcon className='size-3.5 shrink-0 animate-spin [animation-duration:0.6s]' />
        ) : (
          <FamilyIcon className='text-muted-foreground size-3.5 shrink-0' />
        )}
        <span className='text-foreground min-w-0 flex-1 truncate text-sm'>{label}</span>
        <Icons.chevronDown
          className={cn(
            'text-muted-foreground size-3.5 shrink-0 transition-transform duration-200',
            open && 'rotate-180'
          )}
        />
      </button>
      {open ? (
        <div className='ms-1.5 flex flex-col gap-1 border-s border-border ps-3.5 pt-1'>
          {partIndices.map((partIndex) => (
            <MessagePrimitive.PartByIndex
              key={`run-group-part-${partIndex}`}
              index={partIndex}
              components={RUN_PART_COMPONENTS}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
};

/** `data/chart` stays visible outside the disclosure (existing ECharts card). */
const RunChartPart: FC<DataMessagePartProps> = ({ data }) => <ChartDataPart data={data} />;

/** `data/dashboard` renders through the terminal card, never inline. */
const RunDashboardPart: FC<DataMessagePartProps> = () => null;

/** `data/app` renders through the terminal app card, never inline. */
const RunAppPart: FC<DataMessagePartProps> = () => null;

const TextPart: TextMessagePartComponent = () => <MarkdownText />;

/**
 * Component map for `MessagePrimitive.PartByIndex`. Passing it to every
 * part keeps tool approval/resume wiring intact (the part scope supplies
 * `addResult` / `resume` / `respondToApproval` to ToolFallback).
 */
const RUN_PART_COMPONENTS = {
  Text: TextPart,
  Reasoning: RunCommentaryRow,
  tools: { Fallback: RunToolRow },
  data: { by_name: { chart: RunChartPart, dashboard: RunDashboardPart, app: RunAppPart } }
};

/** Collapse a prose block to one line for the collapsed activity summary. */
function firstLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  // Sentence ends: ASCII . ! ? plus CJK full stops expressed as escapes, so
  // the file stays free of raw CJK outside comments (i18n guard).
  const sentence = flat.split(/(?<=[.!?]|\u3002|\uFF01|\uFF1F)\s/)[0] ?? flat;
  return sentence.length > 80 ? `${sentence.slice(0, 77)}…` : sentence;
}

/** One-line label for an entry (also the collapsed "latest activity"). */
function runEntryLabel(part: RunActivityPart | undefined): string {
  if (!part) return '';
  if (part.type === 'reasoning') {
    const summary = typeof part.unstable_summary === 'string' ? part.unstable_summary.trim() : '';
    return summary
      ? stripActivitySubject(summary)
      : stripActivitySubject(firstLine(typeof part.text === 'string' ? part.text : ''));
  }
  if (part.type === 'text') return firstLine(typeof part.text === 'string' ? part.text : '');
  return typeof part.toolName === 'string' ? part.toolName : '';
}

/** Message status → the official element's lifecycle vocabulary. */
function runStatusPresentation(
  type: string | null,
  reason: string | null,
  hasDuration: boolean,
  t: (key: string) => string
): { status: RunActivityStatus; statusLabel: string } {
  if (type === 'running')
    return { status: 'running', statusLabel: t('agentV2.runActivity.working') };
  if (type === 'requires-action') {
    return { status: 'requires-action', statusLabel: t('agentV2.runActivity.needsInput') };
  }
  if (type === 'incomplete') {
    if (reason === 'cancelled') {
      return {
        status: 'cancelled',
        statusLabel: hasDuration
          ? t('agentV2.runActivity.stoppedAfter')
          : t('agentV2.runActivity.stopped')
      };
    }
    if (reason === 'error') {
      return {
        status: 'error',
        statusLabel: hasDuration
          ? t('agentV2.runActivity.failedAfter')
          : t('agentV2.runActivity.failed')
      };
    }
    return { status: 'incomplete', statusLabel: t('agentV2.runActivity.incomplete') };
  }
  return {
    status: 'complete',
    statusLabel: hasDuration
      ? t('agentV2.runActivity.workedFor')
      : t('agentV2.runActivity.completed')
  };
}

/**
 * Live "Working <1s / 2s / 3s…" label. The run clock is a module stamp taken
 * at send time (see pending-run-timer); this hook only re-renders the label
 * while the run is live, so a settled message never ticks.
 */
function useLiveRunElapsed(active: boolean): string | null {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => {
      setTick((value) => value + 1);
    }, 250);
    return () => window.clearInterval(timer);
  }, [active]);
  if (!active) return null;
  const elapsed = runElapsedMs();
  return elapsed === null ? null : formatRunElapsed(elapsed);
}

const AssistantMessage: FC = () => {
  const { t } = useTranslation();
  // One disclosure per turn (official Run activity): commentary + tools fold
  // away, the final answer and result cards stay visible. Open by default
  // (user-confirmed 2026-11-04) so the live "Working …" trace needs no
  // extra click; the user's toggle survives streaming (never force-closed).
  const [open, setOpen] = useState(true);
  const scrollLockRef = useRef<HTMLDivElement | null>(null);
  const lockScroll = useScrollLock(scrollLockRef, 200);

  const viewKey = useAuiState((s) => {
    const parts = (s.message.parts ?? []) as RunActivityPart[];
    const plan = buildRunActivityPlan(parts);
    const status = s.message.status as { type?: string; reason?: string } | undefined;
    const timing = (s.message.metadata as { timing?: { totalStreamTime?: number } } | undefined)
      ?.timing;
    return JSON.stringify({
      plan,
      labels: plan.entries.map((entry) => runEntryLabel(parts[entry.index])),
      statusType: status?.type ?? null,
      statusReason: status?.reason ?? null,
      totalStreamTime: typeof timing?.totalStreamTime === 'number' ? timing.totalStreamTime : null
    });
  });
  const view = JSON.parse(viewKey) as {
    plan: ReturnType<typeof buildRunActivityPlan>;
    labels: string[];
    statusType: string | null;
    statusReason: string | null;
    totalStreamTime: number | null;
  };

  const isRunningNow = view.statusType === 'running';
  const liveElapsed = useLiveRunElapsed(isRunningNow);
  // Running: ticking clock ("Working <1s", then 1s, 2s…). Settled: the
  // persisted stream time ("Worked for 42s"); history without timing shows
  // the plain "Completed" label.
  const durationLabel = isRunningNow
    ? liveElapsed
    : view.totalStreamTime !== null
      ? formatRunDuration(view.totalStreamTime)
      : null;
  const { status, statusLabel } = runStatusPresentation(
    view.statusType,
    view.statusReason,
    durationLabel !== null,
    t
  );

  const entries: Array<{
    id: string;
    kind: 'commentary' | 'tool';
    label: string;
    content: ReactNode;
  }> = [];
  {
    // Folded groups render one row for their first entry position and skip
    // the rest (opencode FileGroup pattern); flat entries render as before.
    const groupedPositions = new Set(view.plan.groups.flatMap((group) => group.entries));
    const groupByFirst = new Map(view.plan.groups.map((group) => [group.entries[0], group]));
    view.plan.entries.forEach((entry, listIndex) => {
      if (entry.kind !== 'tool' || !groupedPositions.has(listIndex)) {
        entries.push({
          id: `run-entry-${entry.index}`,
          kind: entry.kind,
          label: view.labels[listIndex] ?? '',
          content: (
            <MessagePrimitive.PartByIndex index={entry.index} components={RUN_PART_COMPONENTS} />
          )
        });
        return;
      }
      const group = groupByFirst.get(listIndex);
      if (group === undefined) return;
      const partIndices = group.entries.map((position) => view.plan.entries[position]?.index ?? -1);
      entries.push({
        id: `run-group-${entry.index}`,
        kind: 'tool',
        label:
          group.family === 'read'
            ? t('agentV2.readFiles', { count: partIndices.length })
            : t('agentV2.ranQueries', { count: partIndices.length }),
        content: (
          <RunToolGroupRow family={group.family} partIndices={partIndices} running={isRunningNow} />
        )
      });
    });
  }

  // Failed/approval-gated tools and confirm cards stay visible (official
  // "attention" slot) instead of hiding behind the collapsed disclosure.
  const attention =
    view.plan.attention.length > 0 ? (
      <div className='flex min-w-0 flex-col gap-1'>
        {view.plan.attention.map((index) => (
          <MessagePrimitive.PartByIndex
            key={`run-attention-${index}`}
            index={index}
            components={RUN_PART_COMPONENTS}
          />
        ))}
      </div>
    ) : undefined;

  const ACTION_BAR_PT = 'pt-1.5';
  const ACTION_BAR_HEIGHT = `min-h-7.5 ${ACTION_BAR_PT}`;
  return (
    <MessagePrimitive.Root
      data-slot='aui_assistant-message-root'
      data-role='assistant'
      // No `content-visibility:auto` here (nor on UserMessage): the upstream
      // fork shipped it for long-thread paint cost, but with an intrinsic-size
      // estimate it makes scrollHeight change as messages get measured. On
      // send, the auto-scroll's bottom anchor then re-measured the list and
      // the viewport snapped to the very top of the thread for a frame — the
      // "thread jumps up and briefly repaints the previous answer" flash.
      // Correctness over that optimisation; revisit only with a scroll
      // container that owns measurement (e.g. virtualization).
      //
      // No entrance animation either: the runtime swaps this message for a
      // new one (new id) when the response arrives, so `fade-in
      // slide-in-from-bottom-1 animate-in` replayed mid-turn — the visible
      // blink the thinking row inherited from its parent.
      className='relative -mb-7.5 pb-7.5'
    >
      <div
        data-slot='aui_assistant-message-content'
        className='text-foreground px-2 leading-relaxed wrap-break-word'
      >
        <div ref={scrollLockRef}>
          <RunActivity
            status={status}
            statusLabel={statusLabel}
            {...(durationLabel ? { durationLabel } : {})}
            entries={entries}
            open={open}
            onOpenChange={(next) => {
              lockScroll();
              setOpen(next);
            }}
            {...(attention ? { attention } : {})}
          >
            {view.plan.visible.length > 0 ? (
              <div className='flex min-w-0 flex-col gap-1'>
                {view.plan.visible.map((index) => (
                  <MessagePrimitive.PartByIndex
                    key={`run-visible-${index}`}
                    index={index}
                    components={RUN_PART_COMPONENTS}
                  />
                ))}
              </div>
            ) : null}
          </RunActivity>
        </div>
        <MessageError />
        <AssistantInterruptedNotice />
      </div>

      <div
        data-slot='aui_assistant-message-footer'
        className={cn('ms-2 flex items-center', ACTION_BAR_HEIGHT)}
      >
        {/* No BranchPicker: our model is strictly linear per thread
            (edit/retry replace rather than fork, persistence keeps one
            chain). The runtime's instance-level branch store otherwise
            accumulates stale variants across edits AND thread switches,
            and the picker lets users navigate into those ghosts — which
            reads as "switching branch jumped to another chat". */}
        <AssistantActionBar />
      </div>
      <AssistantDashboardCard />
      <AssistantAppCard />
    </MessagePrimitive.Root>
  );
};

const AssistantActionBar: FC = () => {
  const { t } = useTranslation();
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide='not-last'
      className='aui-assistant-action-bar-root text-muted-foreground animate-in fade-in col-start-3 row-start-2 -ms-1 flex items-center gap-1 duration-200'
    >
      <ActionBarPrimitive.Copy asChild>
        <TooltipIconButton tooltip={t('common.copy')}>
          <AuiIf condition={(s) => s.message.isCopied}>
            <CheckIcon className='animate-in zoom-in-50 fade-in duration-200 ease-out' />
          </AuiIf>
          <AuiIf condition={(s) => !s.message.isCopied}>
            <CopyIcon className='animate-in zoom-in-75 fade-in duration-150' />
          </AuiIf>
        </TooltipIconButton>
      </ActionBarPrimitive.Copy>
      <ActionBarPrimitive.Reload asChild>
        <TooltipIconButton tooltip={t('agent.retry')}>
          <RefreshCwIcon />
        </TooltipIconButton>
      </ActionBarPrimitive.Reload>
      <ActionBarMorePrimitive.Root>
        <ActionBarMorePrimitive.Trigger asChild>
          <TooltipIconButton tooltip={t('agentV2.more')} className='data-[state=open]:bg-accent'>
            <MoreHorizontalIcon />
          </TooltipIconButton>
        </ActionBarMorePrimitive.Trigger>
        <ActionBarMorePrimitive.Content
          side='bottom'
          align='start'
          sideOffset={6}
          className='aui-action-bar-more-content bg-popover/95 text-popover-foreground data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:animate-out data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[8rem] overflow-hidden rounded-xl border p-1.5 shadow-lg backdrop-blur-sm'
        >
          <ActionBarPrimitive.ExportMarkdown asChild>
            <ActionBarMorePrimitive.Item className='aui-action-bar-more-item hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm outline-none select-none'>
              <DownloadIcon className='size-4' />
              {t('agentV2.exportMarkdown')}
            </ActionBarMorePrimitive.Item>
          </ActionBarPrimitive.ExportMarkdown>
        </ActionBarMorePrimitive.Content>
      </ActionBarMorePrimitive.Root>
      <MessageTimingBadge />
    </ActionBarPrimitive.Root>
  );
};

const UserMessage: FC = () => {
  return (
    <MessagePrimitive.Root
      data-slot='aui_user-message-root'
      // Same reason as the assistant root: no content-visibility estimate.
      className='fade-in slide-in-from-bottom-1 animate-in grid auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] content-start gap-y-2 px-2 duration-150 [&:where(>*)]:col-start-2'
      data-role='user'
    >
      <UserMessageAttachments />

      <div className='aui-user-message-content-wrapper relative col-start-2 min-w-0'>
        <div className='aui-user-message-content peer bg-muted text-foreground rounded-(--composer-radius) px-4 py-2 wrap-break-word empty:hidden'>
          <MessagePrimitive.Parts />
        </div>
        <div className='aui-user-action-bar-wrapper absolute start-0 top-1/2 -translate-x-full -translate-y-1/2 pe-2 peer-empty:hidden rtl:translate-x-full'>
          <UserActionBar />
        </div>
      </div>
    </MessagePrimitive.Root>
  );
};

const UserActionBar: FC = () => {
  const { t } = useTranslation();
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide='not-last'
      className='aui-user-action-bar-root flex flex-col items-end'
    >
      <ActionBarPrimitive.Edit asChild>
        <TooltipIconButton tooltip={t('agentV2.edit')} className='aui-user-action-edit'>
          <PencilIcon />
        </TooltipIconButton>
      </ActionBarPrimitive.Edit>
    </ActionBarPrimitive.Root>
  );
};

const EditComposer: FC = () => {
  const { t } = useTranslation();
  return (
    <MessagePrimitive.Root data-slot='aui_edit-composer-wrapper' className='flex flex-col px-2'>
      <ComposerPrimitive.Root className='aui-edit-composer-root border-foreground/10 focus-within:border-foreground/25 ms-auto flex w-full max-w-[85%] cursor-text flex-col rounded-(--composer-radius) border bg-(--composer-bg) shadow-sm transition-[border-color] dark:shadow-none'>
        <ComposerPrimitive.Input
          className='aui-edit-composer-input text-foreground min-h-14 w-full resize-none bg-transparent px-4 pt-3 pb-1 text-sm outline-none'
          ref={focusOnMount}
        />
        <div className='aui-edit-composer-footer mx-2.5 mb-2.5 flex items-center gap-1.5 self-end'>
          <ComposerPrimitive.Cancel asChild>
            <Button variant='ghost' size='sm' className='h-8 px-3'>
              {t('common.cancel')}
            </Button>
          </ComposerPrimitive.Cancel>
          <ComposerPrimitive.Send asChild>
            <Button size='sm' className='h-8 px-3'>
              {t('agentV2.update')}
            </Button>
          </ComposerPrimitive.Send>
        </div>
      </ComposerPrimitive.Root>
    </MessagePrimitive.Root>
  );
};
