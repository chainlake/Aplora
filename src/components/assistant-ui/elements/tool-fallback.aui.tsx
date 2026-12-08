'use client';

// Icon exception: assistant-ui fork, see DESIGN §2.4
//
// Vendored from upstream assistant-ui `tool-fallback.aui.tsx`
// (packages/ui/src/components/react/assistant-ui/elements/): Root,
// Trigger, Content, Args, Result, Error and the full Approval state
// machine (receipt/questions/confirm/focus choreography) track upstream
// structure so future re-syncs stay mechanical. Deliberate product
// deltas, do not "simplify" back:
// - i18n labels via useToolFallbackText (upstream is English-only),
// - key-param chips on the trigger (ToolTimeline chip language),
// - Trace-row density/typography (h-6, text-sm, no press-down scale),
// - failed rows render red; cancelled stays muted + struck through,
// - ToolFallbackRetryButton (gateway-runtime round retry; renders only
//   when the trace context can resolve the round),
// - export surface (Root/Trigger/Content/Args/Result/Error/Retry/
//   Approval) is a composition contract: thread.aui.tsx SqlToolCallRow
//   builds the SQL variant from these parts.

import {
  forwardRef,
  memo,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState
} from 'react';
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleMinusIcon,
  LoaderIcon,
  RefreshCwIcon,
  XCircleIcon
} from 'lucide-react';
import {
  toolApprovalAcceptsText,
  useAuiState,
  useScrollLock,
  useToolCallElapsed,
  type ToolApprovalAnswer,
  type ToolApprovalOption,
  type ToolApprovalQuestion,
  type ToolCallMessagePart,
  type ToolCallMessagePartProps,
  type ToolCallMessagePartStatus,
  type ToolCallMessagePartComponent
} from '@assistant-ui/react';
import { cn } from '@/lib/utils';
import { InlineTraceContext } from '@/features/ai-agent/components/inline-trace-context';
import {
  CollapsibleRoot as Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from './collapsible-root';
import { Button } from '@/components/ui/button';
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import { Icons } from '@/components/icons';
import { Textarea } from '@/components/ui/textarea';
import { useTranslation } from 'react-i18next';
import { userFacingError } from '@/lib/user-error';

const ANIMATION_DURATION = 200;

const pressable = 'active:scale-[0.98]';

/** Localised strings for the tool fallback surface (trigger/receipt/approval). */
export interface ToolFallbackText {
  running: string;
  waiting: string;
  cancelled: string;
  failed: string;
  used: string;
  cancelledReason: string;
  error: string;
  result: string;
  approvalCancelled: string;
  approvalExpired: string;
  answered: string;
  allowed: string;
  dismissed: string;
  denied: string;
  automatic: string;
  allow: string;
  allowAlways: string;
  deny: string;
  denyAlways: string;
  send: string;
  dismiss: string;
  confirm: string;
  back: string;
  typeAnswer: string;
  orTypeAnswer: string;
  addNote: string;
  answer: string;
  note: string;
}

export function useToolFallbackText(): ToolFallbackText {
  const { t } = useTranslation();
  return {
    running: t('agentV2.toolRunning'),
    waiting: t('agentV2.toolWaiting'),
    cancelled: t('agentV2.toolCancelled'),
    failed: t('agentV2.toolFailed'),
    used: t('agentV2.toolUsed'),
    cancelledReason: t('agentV2.toolCancelledReason'),
    error: t('agentV2.toolError'),
    result: t('agentV2.toolResult'),
    approvalCancelled: t('agentV2.approvalCancelledBeforeDecision'),
    approvalExpired: t('agentV2.approvalExpiredBeforeDecision'),
    answered: t('agentV2.approvalAnswered'),
    allowed: t('agentV2.approvalAllowed'),
    dismissed: t('agentV2.approvalDismissed'),
    denied: t('agentV2.approvalDenied'),
    automatic: t('agentV2.approvalAutomatic'),
    allow: t('agentV2.toolAllow'),
    allowAlways: t('agentV2.toolAllowAlways'),
    deny: t('agentV2.toolDeny'),
    denyAlways: t('agentV2.toolDenyAlways'),
    send: t('agentV2.toolSend'),
    dismiss: t('agentV2.toolDismiss'),
    confirm: t('agentV2.toolConfirm'),
    back: t('agentV2.toolBack'),
    typeAnswer: t('agentV2.toolTypeAnswer'),
    orTypeAnswer: t('agentV2.toolOrTypeAnswer'),
    addNote: t('agentV2.toolAddNote'),
    answer: t('agentV2.toolAnswer'),
    note: t('agentV2.toolNote')
  };
}

export type ToolFallbackRootProps = Omit<
  React.ComponentProps<typeof Collapsible>,
  'open' | 'onOpenChange'
> & {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  defaultOpen?: boolean;
};

function ToolFallbackRoot({
  className,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  defaultOpen = false,
  children,
  ...props
}: ToolFallbackRootProps) {
  const collapsibleRef = useRef<HTMLDivElement>(null);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const lockScroll = useScrollLock(collapsibleRef, ANIMATION_DURATION);

  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

  const handleOpenChange = useCallback(
    (open: boolean) => {
      lockScroll();
      if (!isControlled) {
        setUncontrolledOpen(open);
      }
      controlledOnOpenChange?.(open);
    },
    [lockScroll, isControlled, controlledOnOpenChange]
  );

  return (
    <Collapsible
      ref={collapsibleRef}
      data-slot='tool-fallback-root'
      open={isOpen}
      onOpenChange={handleOpenChange}
      className={cn('aui-tool-fallback-root group/tool-fallback-root w-full', className)}
      style={{ '--animation-duration': `${ANIMATION_DURATION}ms` } as React.CSSProperties}
      {...props}
    >
      {children}
    </Collapsible>
  );
}

type ToolStatus = ToolCallMessagePartStatus['type'];

const statusIconMap: Record<ToolStatus, React.ElementType> = {
  running: LoaderIcon,
  complete: CheckIcon,
  incomplete: XCircleIcon,
  'requires-action': AlertCircleIcon
};

const formatToolDuration = (ms: number) => {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${(Math.floor(seconds * 10) / 10).toFixed(1)}s`;
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
};

function ToolFallbackDuration({ className, ...props }: React.ComponentProps<'span'>) {
  const elapsedMs = useToolCallElapsed();
  if (elapsedMs === undefined) return null;

  return (
    <span
      data-slot='tool-fallback-duration'
      className={cn(
        'aui-tool-fallback-duration text-muted-foreground text-xs tabular-nums',
        className
      )}
      {...props}
    >
      {formatToolDuration(elapsedMs)}
    </span>
  );
}

/**
 * Key params shown as chips on the tool row (official ToolTimeline chip
 * language: mono 11px, capped at 2). E.g. list_tables carries its database,
 * render_chart its chart type, document reads their file/source name.
 * Identifiers only — no i18n needed.
 */
export function toolCallChips(argsText: string | undefined, result: unknown): string[] {
  const chips: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || chips.length >= 2) return;
    const clean = value.trim();
    if (!chips.includes(clean)) chips.push(clean);
  };
  let rawArgs: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = argsText ? JSON.parse(argsText) : undefined;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      rawArgs = parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed args JSON — chips stay empty, the Args block still renders.
  }
  const database = typeof rawArgs?.database === 'string' ? rawArgs.database : null;
  const table = typeof rawArgs?.table === 'string' ? rawArgs.table : null;
  push(database && table ? `${database}.${table}` : (database ?? table));
  push(typeof rawArgs?.chartType === 'string' ? rawArgs.chartType : null);
  push(typeof rawArgs?.name === 'string' ? rawArgs.name : null);
  const resultRecord =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : null;
  const file = resultRecord?.file;
  push(
    file && typeof file === 'object' && !Array.isArray(file)
      ? (file as Record<string, unknown>).name
      : null
  );
  const source = resultRecord?.source;
  push(
    source && typeof source === 'object' && !Array.isArray(source)
      ? (source as Record<string, unknown>).name
      : null
  );
  return chips;
}

function ToolFallbackTrigger({
  toolName,
  status,
  chips,
  className,
  ...props
}: React.ComponentProps<typeof CollapsibleTrigger> & {
  toolName: string;
  status?: ToolCallMessagePartStatus;
  /** Key-param chips rendered right of the label (official ToolTimeline chip style). */
  chips?: readonly string[];
}) {
  const statusType = status?.type ?? 'complete';
  const isRunning = statusType === 'running';
  const isCancelled = status?.type === 'incomplete' && status.reason === 'cancelled';
  const text = useToolFallbackText();

  const Icon = statusIconMap[statusType];
  const label =
    statusType === 'running'
      ? text.running
      : statusType === 'requires-action'
        ? text.waiting
        : statusType === 'incomplete'
          ? isCancelled
            ? text.cancelled
            : text.failed
          : text.used;
  // Failures render red (cancelled stays muted + struck through).
  const isFailed = statusType === 'incomplete' && !isCancelled;

  return (
    <CollapsibleTrigger
      data-slot='tool-fallback-trigger'
      className={cn(
        // Trace-row language shared with TraceReasoningRow: fixed h-6 rows
        // so rows with/without chips measure identical (see group-trace).
        // No press-down scaling here: shrinking the whole row label on
        // every click reads as a glitch, not feedback.
        // 13px body size (user-confirmed 2026-11-12, --text-body): trace
        // tool rows and commentary rows read `text-body` — Agent answers
        // stay `text-sm` (14px) so the trace sits one step below the reply.
        'aui-tool-fallback-trigger group/trigger text-run-activity-foreground hover:text-foreground flex h-6 w-fit max-w-full origin-left cursor-pointer items-center gap-2 text-body transition-colors',
        className
      )}
      {...props}
    >
      <Icon
        data-slot='tool-fallback-trigger-icon'
        className={cn(
          'aui-tool-fallback-trigger-icon size-3.5 shrink-0',
          isCancelled && 'text-muted-foreground',
          isFailed && 'text-destructive',
          isRunning && 'animate-spin [animation-duration:0.6s]'
        )}
      />
      <span
        data-slot='tool-fallback-trigger-label'
        className={cn(
          // leading-snug (not none): truncated single-line labels otherwise
          // clip descenders (g/y tails) inside the overflow box.
          'aui-tool-fallback-trigger-label-wrapper inline-block min-w-0 flex-1 truncate text-start leading-snug tabular-nums',
          isCancelled && 'text-muted-foreground line-through',
          isRunning && 'shimmer motion-reduce:animate-none'
        )}
      >
        {label}: <b>{toolName}</b>
      </span>
      {chips?.map((chip) => (
        <span
          key={chip}
          data-slot='tool-fallback-trigger-chip'
          // Auxiliary identifiers (`chainlake.bsc_dex_swap`, source names)
          // read at `text-xs` (12px): trace rows are `text-body` (13px),
          // Agent answers are `text-sm` (14px), everything auxiliary is
          // `text-xs` — the 11px dense token stays for badges/timestamps.
          className='aui-tool-fallback-trigger-chip max-w-40 shrink-0 truncate rounded-md bg-foreground/[0.06] px-1.5 py-px font-mono text-xs leading-tight text-foreground/70'
        >
          {chip}
        </span>
      ))}
      <ToolFallbackDuration />
      <ChevronDownIcon
        data-slot='tool-fallback-trigger-chevron'
        className={cn(
          'aui-tool-fallback-trigger-chevron size-3.5 shrink-0',
          'transition-transform duration-(--animation-duration) ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none',
          '-rotate-90',
          'group-data-open/trigger:rotate-0',
          'group-data-panel-open/trigger:rotate-0'
        )}
      />
    </CollapsibleTrigger>
  );
}

function ToolFallbackContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CollapsibleContent>) {
  return (
    <CollapsibleContent
      data-slot='tool-fallback-content'
      className={cn(
        'aui-tool-fallback-content relative overflow-hidden text-body outline-none',
        'group/collapsible-content ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:animate-none',
        'data-closed:animate-collapsible-up',
        'data-open:animate-collapsible-down',
        'data-closed:fill-mode-forwards',
        'data-closed:pointer-events-none',
        '[--tw-duration:var(--animation-duration)]',
        className
      )}
      {...props}
    >
      <div
        className={cn(
          // Body indent shared with the reasoning body (ps-5): args/result
          // start under the trigger label, not under its status icon.
          // Fade-only entrance: the old slide-in-from-top made expanded
          // content visibly jump downward a few px on every open.
          'flex flex-col gap-2 ps-5 pt-0.5 pb-1.5 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:animate-none',
          'group-data-open/collapsible-content:animate-in group-data-open/collapsible-content:fade-in-0',
          'group-data-closed/collapsible-content:animate-out group-data-closed/collapsible-content:fade-out-0',
          'group-data-open/collapsible-content:animation-duration-(--animation-duration) group-data-closed/collapsible-content:animation-duration-(--animation-duration)'
        )}
      >
        {children}
      </div>
    </CollapsibleContent>
  );
}

function ToolFallbackArgs({
  argsText,
  className,
  ...props
}: React.ComponentProps<'div'> & { argsText?: string }) {
  if (!argsText) return null;

  return (
    <div
      data-slot='tool-fallback-args'
      className={cn('aui-tool-fallback-args', className)}
      {...props}
    >
      <pre className='aui-tool-fallback-args-value bg-muted/50 text-foreground/90 rounded-md p-2.5 text-xs break-words whitespace-pre-wrap'>
        {argsText}
      </pre>
    </div>
  );
}

const formatUnknownValue = (value: unknown, space?: number): string => {
  if (typeof value === 'string') return value;

  try {
    if (value instanceof Error) return String(value);

    const json = JSON.stringify(value, null, space);
    if (json !== undefined) return json;
  } catch {}

  try {
    return String(value);
  } catch {
    return '[Unserializable value]';
  }
};

function ToolFallbackResult({
  result,
  className,
  ...props
}: React.ComponentProps<'div'> & { result?: unknown }) {
  const text = useToolFallbackText();
  if (result === undefined) return null;

  return (
    <div
      data-slot='tool-fallback-result'
      className={cn('aui-tool-fallback-result', className)}
      {...props}
    >
      <p className='aui-tool-fallback-result-header text-muted-foreground text-xs font-medium'>
        {text.result}
      </p>
      <pre className='aui-tool-fallback-result-content bg-muted/50 text-foreground/90 mt-1 rounded-md p-2.5 text-xs break-words whitespace-pre-wrap'>
        {formatUnknownValue(result, 2)}
      </pre>
    </div>
  );
}

function ToolFallbackError({
  status,
  className,
  ...props
}: React.ComponentProps<'div'> & { status?: ToolCallMessagePartStatus }) {
  const text = useToolFallbackText();
  if (status?.type !== 'incomplete') return null;

  const error = status.error;
  const errorText = error === undefined || error === null ? null : formatUnknownValue(error);

  if (!errorText) return null;

  const isCancelled = status.reason === 'cancelled';
  const headerText = isCancelled ? text.cancelledReason : text.error;

  return (
    <div
      data-slot='tool-fallback-error'
      className={cn('aui-tool-fallback-error', className)}
      {...props}
    >
      <p className='aui-tool-fallback-error-header text-muted-foreground font-semibold'>
        {headerText}
      </p>
      <p className='aui-tool-fallback-error-reason text-muted-foreground break-words whitespace-pre-line'>
        {errorText}
      </p>
    </div>
  );
}

const APPROVED_RESULT = 'Approved by user';
const DENIED_RESULT = 'User denied tool execution';

const APPROVAL_KINDS = ['allow-once', 'allow-always', 'reject-once', 'reject-always'] as const;

const isKnownKind = (kind: string) => (APPROVAL_KINDS as readonly string[]).includes(kind);

const isAllowKind = (kind: string) => kind === 'allow-once' || kind === 'allow-always';

const approvalOptionLabel = (option: ToolApprovalOption, text: ToolFallbackText) => {
  if (option.label) return option.label;
  if (!isKnownKind(option.kind)) return option.id;
  switch (option.kind) {
    case 'allow-once':
      return text.allow;
    case 'allow-always':
      return text.allowAlways;
    case 'reject-once':
      return text.deny;
    case 'reject-always':
      return text.denyAlways;
    default:
      return option.id;
  }
};

/**
 * A request that declares how it wants to be presented is asking a question,
 * not gating an action, so a refusal is not one of the answers it accepts
 * unless the request declares itself dismissible.
 */
const isQuestion = (approval: ToolCallMessagePart['approval']) =>
  approval?.display === 'select' ||
  approval?.display === 'text' ||
  approval?.display === 'questions';

const questionAcceptsText = (question: ToolApprovalQuestion) =>
  !question.options?.length || question.allowFreeform === true;

const answerLabels = (question: ToolApprovalQuestion, answer: ToolApprovalAnswer | undefined) => [
  ...(answer?.optionIds ?? []).map(
    (id) => question.options?.find((option) => option.id === id)?.label ?? id
  ),
  ...(answer?.text?.trim() ? [answer.text] : [])
];

const isSettled = (approval: ToolCallMessagePart['approval']) =>
  approval != null && (approval.approved !== undefined || approval.resolution !== undefined);

type ApprovalReceipt = {
  outcome: 'allowed' | 'refused' | 'closed';
  label: string;
  option?: string | undefined;
};

/**
 * A settled request reads as a past-tense record of what happened to it, so
 * scrolling back never shows a live control for a decision already made.
 */
const approvalReceipt = (
  approval: NonNullable<ToolCallMessagePart['approval']>,
  text: ToolFallbackText
): ApprovalReceipt => {
  if (approval.resolution !== undefined)
    return {
      outcome: 'closed',
      label: approval.resolution === 'cancelled' ? text.approvalCancelled : text.approvalExpired
    };

  const chosen =
    approval.optionId === undefined
      ? undefined
      : approval.options?.find((option) => option.id === approval.optionId);
  const option =
    chosen !== undefined
      ? approvalOptionLabel(chosen, text)
      : approval.optionId === undefined
        ? undefined
        : approval.optionId;
  const answered = isQuestion(approval) || (chosen !== undefined && !isKnownKind(chosen.kind));
  const automatic = approval.isAutomatic ? text.automatic : '';

  if (approval.approved)
    return {
      outcome: 'allowed',
      label: `${answered ? text.answered : text.allowed}${automatic}`,
      option
    };
  return {
    outcome: 'refused',
    label: `${answered ? text.dismissed : text.denied}${automatic}`,
    option
  };
};

const receiptIcons = {
  allowed: CheckIcon,
  refused: XCircleIcon,
  closed: CircleMinusIcon
} satisfies Record<ApprovalReceipt['outcome'], React.ElementType>;

function ToolFallbackApprovalReceipt({
  approval,
  className,
  focusReceiptRef,
  receiptRef,
  ...props
}: React.ComponentPropsWithoutRef<'div'> & {
  approval: NonNullable<ToolCallMessagePart['approval']>;
  focusReceiptRef: React.MutableRefObject<string | null | undefined>;
  receiptRef: React.MutableRefObject<HTMLDivElement | null>;
}) {
  useLayoutEffect(() => {
    const shouldFocus = focusReceiptRef.current === approval.id;
    focusReceiptRef.current = null;
    if (shouldFocus) receiptRef.current?.focus({ preventScroll: true });
  }, [approval.id, focusReceiptRef, receiptRef]);

  const receipt = approvalReceipt(approval, useToolFallbackText());
  const Icon = receiptIcons[receipt.outcome];
  const notes = [
    ...new Set(
      [approval.text, approval.reason].filter(
        (value): value is string => typeof value === 'string' && value !== ''
      )
    )
  ];

  return (
    <div
      ref={receiptRef}
      data-slot='tool-fallback-approval-receipt'
      data-outcome={receipt.outcome}
      tabIndex={-1}
      className={cn('aui-tool-fallback-approval-receipt flex flex-col gap-1.5 pt-1', className)}
      {...props}
    >
      {approval.prompt ? (
        <p className='aui-tool-fallback-approval-prompt text-muted-foreground whitespace-pre-line'>
          {approval.prompt}
        </p>
      ) : null}
      <p className='aui-tool-fallback-approval-receipt-label flex items-center gap-1.5'>
        <Icon aria-hidden className='text-muted-foreground size-3.5 shrink-0' />
        <span className='font-medium'>{receipt.label}</span>
        {receipt.option !== undefined ? (
          <span className='text-muted-foreground'>· {receipt.option}</span>
        ) : null}
      </p>
      {approval.answers &&
        approval.questions?.map((question) => {
          const labels = answerLabels(
            question,
            approval.answers && Object.hasOwn(approval.answers, question.id)
              ? approval.answers[question.id]
              : undefined
          );
          if (labels.length === 0) return null;
          return (
            <p
              key={question.id}
              className='aui-tool-fallback-approval-receipt-answer whitespace-pre-line'
            >
              <span className='text-muted-foreground'>{question.header ?? question.prompt}</span> ·{' '}
              {labels.join(', ')}
            </p>
          );
        })}
      {notes.map((text) => (
        <p
          key={text}
          className='aui-tool-fallback-approval-receipt-note text-muted-foreground whitespace-pre-line'
        >
          {text}
        </p>
      ))}
    </div>
  );
}

/**
 * Radio/checkbox mark for question options (opencode parity): a bordered
 * box that fills when picked, with a dot (radio) or check (checkbox).
 * Purely visual — the native input carries keyboard + screen-reader semantics.
 */
function QuestionOptionMark({ multiple, picked }: { multiple: boolean; picked: boolean }) {
  if (multiple) {
    return (
      <span
        aria-hidden
        data-picked={picked}
        className={cn(
          'flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors',
          picked
            ? 'border-primary-strong bg-primary-strong text-primary-foreground'
            : 'border-input text-transparent'
        )}
      >
        <Icons.check className='size-3' />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      data-picked={picked}
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors',
        picked ? 'border-primary-strong' : 'border-input'
      )}
    >
      <span
        aria-hidden
        className={cn('size-1.5 rounded-full transition-colors', picked ? 'bg-primary-strong' : 'bg-transparent')}
      />
    </span>
  );
}

function ToolFallbackApprovalQuestions({
  questions,
  dismissible,
  locked,
  onSend,
  onDismiss
}: {
  questions: readonly ToolApprovalQuestion[];
  dismissible: boolean;
  locked: boolean;
  onSend: (answers: Record<string, ToolApprovalAnswer>) => void;
  onDismiss: () => void;
}) {
  const [selected, setSelected] = useState<ReadonlyMap<string, readonly string[]>>(() => new Map());
  const [typed, setTyped] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [minimized, setMinimized] = useState(false);
  const blockRefs = useRef(new Map<string, HTMLDivElement | null>());
  const { t } = useTranslation();
  const text = useToolFallbackText();
  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform ?? '');

  const toggle = (question: ToolApprovalQuestion, optionId: string) =>
    setSelected((current) => {
      const chosen = current.get(question.id) ?? [];
      const next = chosen.includes(optionId)
        ? chosen.filter((id) => id !== optionId)
        : question.multiple
          ? [...chosen, optionId]
          : [optionId];
      return new Map(current).set(question.id, next);
    });

  const answerOf = (question: ToolApprovalQuestion): ToolApprovalAnswer => {
    const optionIds = selected.get(question.id) ?? [];
    const draft = typed.get(question.id);
    const text = draft?.trim() ? draft : undefined;
    return { ...(optionIds.length > 0 && { optionIds }), ...(text !== undefined && { text }) };
  };

  const isAnswered = (question: ToolApprovalQuestion) => {
    const answer = answerOf(question);
    return answer.optionIds !== undefined || answer.text !== undefined;
  };

  const complete = questions.length > 0 && questions.every(isAnswered);

  const send = () => {
    if (locked || !complete) return;
    onSend(Object.fromEntries(questions.map((question) => [question.id, answerOf(question)])));
  };

  const firstOpenIndex = (() => {
    const index = questions.findIndex((question) => !isAnswered(question));
    return index === -1 ? questions.length - 1 : index;
  })();

  const scrollToQuestion = (index: number) => {
    const question = questions[index];
    if (!question) return;
    blockRefs.current.get(question.id)?.scrollIntoView({ block: 'nearest' });
  };

  // Shortcut layer (opencode parity): digits toggle the first open
  // question's options, Esc dismisses, mod+Enter submits. Typing inside
  // inputs is never intercepted.
  const onDockKeyDown = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement | null;
    const typing =
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLInputElement ||
      (target?.isContentEditable ?? false);
    if (event.key === 'Escape' && dismissible && !typing) {
      event.preventDefault();
      onDismiss();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      send();
      return;
    }
    if (!typing && !event.metaKey && !event.ctrlKey && !event.altKey && /^[1-9]$/.test(event.key)) {
      const question = questions[firstOpenIndex];
      const option = question?.options?.[Number.parseInt(event.key, 10) - 1];
      if (question && option && !locked) {
        event.preventDefault();
        toggle(question, option.id);
      }
    }
  };

  const dockTitle =
    questions.length > 1
      ? t('agentV2.questionProgress', {
          current: Math.min(firstOpenIndex + 1, questions.length),
          total: questions.length
        })
      : t('agentV2.questionTitle');

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- dock-level shortcut layer (digits/Esc/mod+Enter) on a labelled group; every action is also natively reachable (radio/checkbox inputs, buttons), same as opencode's dock root.
    <div onKeyDown={onDockKeyDown} role='group' aria-label={dockTitle}>
      <div className='flex items-center gap-2'>
        <Icons.help className='text-muted-foreground size-4 shrink-0' aria-hidden />
        <p className='min-w-0 flex-1 truncate text-sm font-medium text-foreground'>{dockTitle}</p>
        {questions.length > 1 ? (
          <div
            className='flex shrink-0 items-center gap-1'
            role='group'
            aria-label={t('agentV2.questionTitle')}
          >
            {questions.map((question, index) => {
              const answered = isAnswered(question);
              return (
                <button
                  key={question.id}
                  type='button'
                  onClick={() => scrollToQuestion(index)}
                  aria-label={question.prompt}
                  aria-current={index === firstOpenIndex ? 'step' : undefined}
                  className='group/seg flex h-5 w-6 items-center justify-center outline-none'
                >
                  <span
                    aria-hidden
                    className={cn(
                      'h-1 w-full rounded-full transition-colors',
                      answered
                        ? 'bg-primary-strong'
                        : index === firstOpenIndex
                          ? 'bg-foreground/40 group-hover/seg:bg-foreground/60'
                          : 'bg-foreground/15 group-hover/seg:bg-foreground/25'
                    )}
                  />
                </button>
              );
            })}
          </div>
        ) : null}
        <button
          type='button'
          onClick={() => setMinimized((current) => !current)}
          aria-expanded={!minimized}
          aria-label={minimized ? t('common.expand') : t('common.collapse')}
          className='text-muted-foreground hover:text-foreground flex size-6 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring'
        >
          <Icons.chevronDown
            className={cn('size-3.5 transition-transform duration-200', minimized && 'rotate-180')}
          />
        </button>
      </div>
      {!minimized ? (
        <>
          {questions.map((question, questionIndex) => {
            const chosen = selected.get(question.id) ?? [];
            // Number badges mirror the dock shortcuts, which target the
            // first open question — show them there only.
            const isFirstOpen = questionIndex === firstOpenIndex;
            return (
              <div
                key={question.id}
                ref={(element) => {
                  if (element) blockRefs.current.set(question.id, element);
                  else blockRefs.current.delete(question.id);
                }}
                role={question.multiple ? 'group' : 'radiogroup'}
                aria-label={question.prompt}
                data-slot='tool-fallback-approval-question'
                className='aui-tool-fallback-approval-question mt-2 flex scroll-mt-2 flex-col gap-2 first:mt-0'
              >
                <p className='aui-tool-fallback-approval-question-prompt text-foreground text-sm whitespace-pre-line'>
                  {question.header ? (
                    <span className='text-muted-foreground me-1.5 text-xs font-medium uppercase'>
                      {question.header}
                    </span>
                  ) : null}
                  {question.prompt}
                </p>
                {question.options && question.options.length > 0 ? (
                  <div className='flex flex-col items-stretch gap-1.5'>
                    {question.options.map((option, optionIndex) => {
                      const pressed = chosen.includes(option.id);
                      // Native inputs carry keyboard + screen-reader semantics
                      // (arrow-key radio groups included); the label provides
                      // the opencode row visuals.
                      return (
                        <label
                          key={option.id}
                          className={cn(
                            'hover:bg-accent/60 flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-lg border border-transparent px-2.5 py-1.5 text-left outline-none transition-colors focus-within:ring-2 focus-within:ring-ring focus-within:outline-none',
                            pressed ? 'border-primary/30 bg-accent' : 'border-transparent',
                            locked && 'pointer-events-none opacity-50'
                          )}
                        >
                          <input
                            type={question.multiple ? 'checkbox' : 'radio'}
                            name={question.id}
                            className='sr-only'
                            checked={pressed}
                            disabled={locked}
                            onChange={() => toggle(question, option.id)}
                          />
                          <QuestionOptionMark
                            multiple={question.multiple === true}
                            picked={pressed}
                          />
                          <span className='min-w-0 flex-1'>
                            <span className='block truncate text-sm font-medium text-foreground'>
                              {option.label}
                            </span>
                            {option.description ? (
                              <span className='text-muted-foreground block truncate text-xs font-normal'>
                                {option.description}
                              </span>
                            ) : null}
                          </span>
                          {optionIndex < 9 && isFirstOpen && !locked ? (
                            <Kbd aria-hidden className='shrink-0'>
                              {optionIndex + 1}
                            </Kbd>
                          ) : null}
                        </label>
                      );
                    })}
                  </div>
                ) : null}
                {questionAcceptsText(question) ? (
                  <Textarea
                    value={typed.get(question.id) ?? ''}
                    onChange={(event) =>
                      setTyped((current) => new Map(current).set(question.id, event.target.value))
                    }
                    disabled={locked}
                    aria-label={question.prompt}
                    placeholder={question.options?.length ? text.orTypeAnswer : text.typeAnswer}
                  />
                ) : null}
              </div>
            );
          })}
          <div className='mt-2 flex items-center gap-2'>
            <Button
              size='sm'
              className={cn(pressable, 'gap-1.5')}
              onClick={send}
              disabled={locked || !complete}
              aria-keyshortcuts='Meta+Enter Control+Enter'
            >
              {text.send}
              <KbdGroup>
                <Kbd>{isMac ? '⌘' : 'Ctrl'}</Kbd>
                <Kbd>⏎</Kbd>
              </KbdGroup>
            </Button>
            {dismissible ? (
              <Button
                size='sm'
                variant='outline'
                className={cn(pressable, 'gap-1.5')}
                onClick={onDismiss}
                disabled={locked}
                aria-keyshortcuts='Escape'
              >
                {text.dismiss}
                <Kbd>Esc</Kbd>
              </Button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

const offersInterruptAction = (
  status: ToolCallMessagePartStatus | undefined,
  approval: ToolCallMessagePart['approval'],
  interrupt: ToolCallMessagePart['interrupt']
) =>
  status?.type !== 'requires-action' ||
  status.reason !== 'interrupt' ||
  approval != null ||
  interrupt != null;

type ToolFallbackApprovalProps = React.ComponentPropsWithoutRef<'div'> &
  Partial<
    Pick<ToolCallMessagePartProps, 'addResult' | 'resume' | 'respondToApproval' | 'status'>
  > & {
    interrupt?: ToolCallMessagePart['interrupt'];
    approval?: ToolCallMessagePart['approval'];
  };

const ToolFallbackApproval = forwardRef<HTMLDivElement, ToolFallbackApprovalProps>(
  function ToolFallbackApproval(props, ref) {
    const carryFocusRef = useRef(false);
    return (
      <ToolFallbackApprovalImpl
        key={props.approval?.id}
        carryFocusRef={carryFocusRef}
        forwardedRef={ref}
        {...props}
      />
    );
  }
);

function ToolFallbackApprovalImpl({
  className,
  forwardedRef,
  carryFocusRef,
  addResult,
  resume,
  interrupt,
  approval,
  respondToApproval,
  status,
  ...props
}: Omit<ToolFallbackApprovalProps, 'ref'> & {
  forwardedRef: React.ForwardedRef<HTMLDivElement>;
  carryFocusRef: React.MutableRefObject<boolean>;
}) {
  const [submitted, setSubmitted] = useState(false);
  const voiceActive = useAuiState((s) => s.thread.voice !== undefined);
  const canAnswer = useAuiState((s) => s.thread.capabilities.answerToolCall);
  const text = useToolFallbackText();
  const locked = submitted || voiceActive;
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState<string | null>(null);
  const isRequiresAction = status?.type === 'requires-action';
  const [prevRequiresAction, setPrevRequiresAction] = useState(isRequiresAction);
  const [attempt, setAttempt] = useState(0);
  const attemptRef = useRef(attempt);
  useLayoutEffect(() => {
    attemptRef.current = attempt;
  }, [attempt]);
  if (isRequiresAction !== prevRequiresAction) {
    setPrevRequiresAction(isRequiresAction);
    if (isRequiresAction) {
      setSubmitted(false);
      setConfirmingId(null);
      setAnswer('');
      setError(null);
      setAttempt(attempt + 1);
    }
  }
  const pendingGroupRef = useRef<HTMLDivElement | null>(null);
  const receiptRef = useRef<HTMLDivElement | null>(null);
  const focusReceiptRef = useRef<string | null | undefined>(null);
  useLayoutEffect(() => {
    if (carryFocusRef.current) {
      carryFocusRef.current = false;
      pendingGroupRef.current?.focus({ preventScroll: true });
    }
    return () => {
      const element = pendingGroupRef.current ?? receiptRef.current;
      carryFocusRef.current = element?.contains(element.ownerDocument.activeElement) ?? false;
    };
  }, [carryFocusRef]);
  useImperativeHandle<HTMLDivElement | null, HTMLDivElement | null>(
    forwardedRef,
    () => pendingGroupRef.current ?? receiptRef.current
  );
  const setPendingGroup = useCallback(
    (element: HTMLDivElement | null) => {
      const group = pendingGroupRef.current;
      focusReceiptRef.current =
        !element && group?.contains(group.ownerDocument.activeElement) ? approval?.id : null;
      pendingGroupRef.current = element;
    },
    [approval?.id]
  );
  const hidePendingApproval =
    approval != null &&
    !isSettled(approval) &&
    status !== undefined &&
    status.type !== 'requires-action' &&
    !(submitted && status.type === 'running');
  useLayoutEffect(() => {
    if (hidePendingApproval) focusReceiptRef.current = null;
  }, [hidePendingApproval]);
  const focusPendingGroup = () => {
    const group = pendingGroupRef.current;
    if (group?.contains(group.ownerDocument.activeElement)) {
      group.focus({ preventScroll: true });
    }
  };

  if (approval != null && isSettled(approval))
    return (
      <ToolFallbackApprovalReceipt
        approval={approval}
        receiptRef={receiptRef}
        focusReceiptRef={focusReceiptRef}
        className={className}
        {...props}
      />
    );

  if (hidePendingApproval || !offersInterruptAction(status, approval, interrupt)) return null;

  // Opencode-style dock card: bordered container with title/body/footer.
  // Applied to every pending variant below (questions, options, confirm,
  // plain allow/deny); the settled receipt keeps its own treatment.
  const approvalCardClass =
    'rounded-lg border border-border/60 bg-card p-3 shadow-sm';
  const approvalTitleClass = 'text-sm font-medium text-foreground';

  const promptText = approval?.prompt ? (
    <p className={cn('aui-tool-fallback-approval-prompt whitespace-pre-line', approvalTitleClass)}>
      {approval.prompt}
    </p>
  ) : null;

  if (!canAnswer)
    return (
      promptText && (
        <div
          data-slot='tool-fallback-approval'
          tabIndex={-1}
          className={cn('aui-tool-fallback-approval flex flex-col gap-2', approvalCardClass, className)}
          {...props}
          ref={setPendingGroup}
        >
          {promptText}
        </div>
      )
    );

  // A declared option list is a host constraint: the kit never adds an
  // approval path beyond it, and preserves a refusal path only where the
  // request is an action the user may refuse.
  const declaredOptions = respondToApproval ? approval?.options : undefined;
  const acceptsText =
    approval != null && respondToApproval != null && toolApprovalAcceptsText(approval);

  // A refused response leaves the request open, so the controls come back
  // rather than staying spent on a decision the runtime never recorded.
  const submit = (send: () => Promise<void> | void) => {
    focusPendingGroup();
    setSubmitted(true);
    setConfirmingId(null);
    setError(null);
    void (async () => {
      try {
        await send();
      } catch (sendError) {
        if (attemptRef.current !== attempt) return;
        setSubmitted(false);
        setError(userFacingError(sendError, String(sendError)));
      }
    })();
  };

  const respond = (approved: boolean) => {
    if (locked) return;
    if (approval != null && approval.approved === undefined && respondToApproval) {
      submit(() => respondToApproval({ approved, ...typedNote() }));
    } else if (interrupt) {
      submit(() => resume?.({ approved }));
    } else if (status?.type === 'requires-action' && status.reason === 'interrupt') {
      return;
    } else {
      submit(() => addResult?.(approved ? APPROVED_RESULT : DENIED_RESULT));
    }
  };

  const respondWithOption = (option: ToolApprovalOption) => {
    if (locked) return;
    // A custom kind has no decision class for the runtime to derive, and
    // responding without one throws; picking a declared option is an answer,
    // so it resolves as approved.
    submit(() =>
      respondToApproval?.(
        isKnownKind(option.kind)
          ? { optionId: option.id, ...typedNote() }
          : { optionId: option.id, approved: true, ...typedNote() }
      )
    );
  };

  const typedNote = () => (answer.trim() ? { text: answer } : {});

  // The kit does not validate an answer the request never constrained: a host
  // that cannot record an empty one rejects it, which reopens the controls.
  const submitAnswer = () => {
    if (locked) return;
    submit(() => respondToApproval?.({ text: answer }));
  };

  // A dismissal is no answer at all, so a typed draft does not travel with it.
  const dismiss = () => {
    if (locked) return;
    submit(() => respondToApproval?.({ approved: false }));
  };

  const handleOption = (option: ToolApprovalOption) => {
    if (option.confirm) {
      focusPendingGroup();
      setConfirmingId(option.id);
    } else {
      respondWithOption(option);
    }
  };

  const confirming =
    confirmingId != null ? declaredOptions?.find((o) => o.id === confirmingId) : undefined;

  const question = isQuestion(approval);
  const dismissible = question && respondToApproval != null && approval?.dismissible === true;

  const dismissButton = dismissible ? (
    <Button size='sm' variant='outline' className={pressable} onClick={dismiss} disabled={locked}>
      {text.dismiss}
    </Button>
  ) : null;

  const errorText = error ? (
    <p
      role='alert'
      className='aui-tool-fallback-approval-error text-destructive text-xs whitespace-pre-line'
    >
      {error}
    </p>
  ) : null;

  const answerField = acceptsText ? (
    <div className='aui-tool-fallback-approval-answer flex flex-col items-start gap-2'>
      <Textarea
        value={answer}
        onChange={(event) => setAnswer(event.target.value)}
        disabled={locked}
        aria-label={question ? (approval?.prompt ?? text.answer) : text.note}
        placeholder={question ? text.typeAnswer : text.addNote}
      />
      {question && (
        <div className='flex items-center gap-2'>
          <Button size='sm' className={pressable} onClick={submitAnswer} disabled={locked}>
            {text.send}
          </Button>
          {dismissButton}
        </div>
      )}
    </div>
  ) : null;

  if (approval?.display === 'questions' && respondToApproval) {
    return (
      <div
        data-slot='tool-fallback-approval'
        tabIndex={-1}
        className={cn('aui-tool-fallback-approval flex flex-col gap-3', approvalCardClass, className)}
        {...props}
        ref={setPendingGroup}
      >
        {promptText}
        <ToolFallbackApprovalQuestions
          questions={approval.questions ?? []}
          dismissible={approval.dismissible === true}
          locked={locked}
          onSend={(answers) => submit(() => respondToApproval({ answers }))}
          onDismiss={dismiss}
        />
        {errorText}
      </div>
    );
  }

  if (confirming) {
    const confirmMeta = typeof confirming.confirm === 'object' ? confirming.confirm : undefined;
    const confirmDescription = confirmMeta?.description ?? confirming.description;
    return (
      <div
        data-slot='tool-fallback-approval-confirm'
        tabIndex={-1}
        className={cn('aui-tool-fallback-approval-confirm flex flex-col gap-2', approvalCardClass, className)}
        {...props}
        ref={setPendingGroup}
      >
        <p className='aui-tool-fallback-approval-confirm-title font-semibold'>
          {confirmMeta?.title ?? `${approvalOptionLabel(confirming, text)}?`}
        </p>
        {confirmDescription && (
          <p className='aui-tool-fallback-approval-confirm-description text-muted-foreground whitespace-pre-line'>
            {confirmDescription}
          </p>
        )}
        {confirming.grants && confirming.grants.length > 0 && (
          <ul className='aui-tool-fallback-approval-confirm-grants flex flex-col gap-1'>
            {confirming.grants.map((grant) => (
              <li key={grant}>
                <code className='aui-tool-fallback-approval-confirm-grant bg-muted rounded px-1.5 py-0.5 text-xs'>
                  {grant}
                </code>
              </li>
            ))}
          </ul>
        )}
        <div className='flex items-center gap-2'>
          <Button
            size='sm'
            className={pressable}
            onClick={() => respondWithOption(confirming)}
            disabled={locked}
          >
            {text.confirm}
          </Button>
          <Button
            size='sm'
            variant='outline'
            className={pressable}
            onClick={() => {
              focusPendingGroup();
              setConfirmingId(null);
            }}
            disabled={locked}
          >
            {text.back}
          </Button>
        </div>
      </div>
    );
  }

  if (declaredOptions && declaredOptions.length > 0) {
    const allowOptions = declaredOptions.filter((o) => isAllowKind(o.kind));
    const customOptions = declaredOptions.filter((o) => !isKnownKind(o.kind));
    const rejectOptions = declaredOptions.filter(
      (o) => isKnownKind(o.kind) && !isAllowKind(o.kind)
    );
    return (
      <div
        data-slot='tool-fallback-approval'
        tabIndex={-1}
        className={cn('aui-tool-fallback-approval flex flex-col gap-2', approvalCardClass, className)}
        {...props}
        ref={setPendingGroup}
      >
        {promptText}
        <div className='flex flex-wrap items-center gap-2'>
          {[...allowOptions, ...customOptions, ...rejectOptions].map((option) => (
            <Button
              key={option.id}
              size='sm'
              variant={option === allowOptions[0] ? 'default' : 'outline'}
              className={pressable}
              onClick={() => handleOption(option)}
              disabled={locked}
            >
              {approvalOptionLabel(option, text)}
            </Button>
          ))}
          {rejectOptions.length === 0 && !question && (
            <Button
              size='sm'
              variant='outline'
              className={pressable}
              onClick={() => respond(false)}
              disabled={locked}
            >
              {text.deny}
            </Button>
          )}
          {!acceptsText && dismissButton}
        </div>
        {answerField}
        {errorText}
      </div>
    );
  }

  // A question carries no decision to fabricate, so it renders only what the
  // request declared, even when that leaves nothing to act on here.
  if (question) {
    return (
      <div
        data-slot='tool-fallback-approval'
        tabIndex={-1}
        className={cn('aui-tool-fallback-approval flex flex-col gap-2', approvalCardClass, className)}
        {...props}
        ref={setPendingGroup}
      >
        {promptText}
        {answerField}
        {!acceptsText && dismissButton && (
          <div className='flex items-center gap-2'>{dismissButton}</div>
        )}
        {errorText}
      </div>
    );
  }

  return (
    <div
      data-slot='tool-fallback-approval'
      tabIndex={-1}
      className={cn('aui-tool-fallback-approval flex flex-col gap-2', approvalCardClass, className)}
      {...props}
      ref={setPendingGroup}
    >
      {promptText}
    <div className='flex items-center gap-2'>
      <Button size='sm' className={pressable} onClick={() => respond(true)} disabled={locked}>
        {text.allow}
      </Button>
        <Button
          size='sm'
          variant='outline'
          className={pressable}
          onClick={() => respond(false)}
          disabled={locked}
        >
          {text.deny}
        </Button>
      </div>
      {answerField}
      {errorText}
    </div>
  );
}

/**
 * Round retry for a failed tool row (Phase 0 Trace look, StepRow behavior):
 * regenerates the round so the model gets a chance to redo the failed call.
 * Rendered only when the gateway-runtime trace context can resolve this
 * assistant message back to its user message; otherwise nothing (e.g. the
 * official runtime, whose messages are not in the trace round map).
 */
function ToolFallbackRetryButton() {
  const { t } = useTranslation();
  const trace = useContext(InlineTraceContext);
  const messageId = useAuiState((s) => s.message.id);
  const userMessageId =
    trace && typeof messageId === 'string' ? trace.getRound(messageId)?.userMessageId : undefined;
  if (!trace || !userMessageId) return null;
  return (
    <Button
      type='button'
      size='sm'
      variant='outline'
      className='mt-2 h-7 gap-1.5 px-2 text-xs'
      onClick={() => trace.onRetryRound(userMessageId)}
    >
      <RefreshCwIcon className='size-3.5' />
      {t('agent.retry')}
    </Button>
  );
}

const ToolFallbackImpl: ToolCallMessagePartComponent = ({
  toolName,
  argsText,
  result,
  status,
  addResult,
  resume,
  interrupt,
  approval,
  respondToApproval
}) => {
  const isCancelled = status?.type === 'incomplete' && status.reason === 'cancelled';
  const isRequiresAction = status?.type === 'requires-action';
  const isFailed = status?.type === 'incomplete' && status.reason !== 'cancelled';
  const shouldRenderApproval =
    approval != null || (isRequiresAction && offersInterruptAction(status, approval, interrupt));

  const [open, setOpen] = useState(isRequiresAction);
  const [prevRequiresAction, setPrevRequiresAction] = useState(isRequiresAction);
  if (isRequiresAction !== prevRequiresAction) {
    setPrevRequiresAction(isRequiresAction);
    if (isRequiresAction) setOpen(true);
  }
  const approvalHadFocusRef = useRef(false);
  const approvalElementRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    const focusedElement = approvalElementRef.current;
    if (
      !focusedElement ||
      focusedElement.isConnected ||
      isRequiresAction ||
      !approvalHadFocusRef.current
    ) {
      return;
    }

    const shouldFocusTrigger = approval == null || !isSettled(approval);
    approvalHadFocusRef.current = false;
    const { activeElement, body } = focusedElement.ownerDocument;
    if (shouldFocusTrigger && (activeElement == null || activeElement === body)) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [approval, isRequiresAction, status?.type]);

  return (
    <ToolFallbackRoot open={open} onOpenChange={setOpen}>
      <ToolFallbackTrigger
        toolName={toolName}
        status={status}
        chips={toolCallChips(argsText, result)}
      />
      <ToolFallbackContent>
        <ToolFallbackError status={status} />
        {isFailed ? <ToolFallbackRetryButton /> : null}
        <ToolFallbackArgs argsText={argsText} className={cn(isCancelled && 'opacity-60')} />
        {shouldRenderApproval && (
          <ToolFallbackApproval
            addResult={addResult}
            resume={resume}
            interrupt={interrupt}
            approval={approval}
            respondToApproval={respondToApproval}
            status={status}
            onFocusCapture={(event) => {
              const root = event.currentTarget.closest('[data-slot="tool-fallback-root"]');
              triggerRef.current =
                root?.querySelector<HTMLButtonElement>('[data-slot="tool-fallback-trigger"]') ??
                null;
              approvalElementRef.current = event.currentTarget;
              approvalHadFocusRef.current = true;
            }}
            onBlurCapture={(event) => {
              const relatedTarget = event.relatedTarget;
              const stillFocused = relatedTarget
                ? event.currentTarget.contains(relatedTarget as Node)
                : event.currentTarget.contains(event.currentTarget.ownerDocument.activeElement);
              if (!stillFocused) approvalHadFocusRef.current = false;
            }}
          />
        )}
        <ToolFallbackResult result={result} />
      </ToolFallbackContent>
    </ToolFallbackRoot>
  );
};

const ToolFallback = memo(ToolFallbackImpl) as unknown as ToolCallMessagePartComponent & {
  Root: typeof ToolFallbackRoot;
  Trigger: typeof ToolFallbackTrigger;
  Content: typeof ToolFallbackContent;
  Args: typeof ToolFallbackArgs;
  Result: typeof ToolFallbackResult;
  Error: typeof ToolFallbackError;
  Retry: typeof ToolFallbackRetryButton;
  Approval: typeof ToolFallbackApproval;
};

ToolFallback.displayName = 'ToolFallback';
ToolFallback.Root = ToolFallbackRoot;
ToolFallback.Trigger = ToolFallbackTrigger;
ToolFallback.Content = ToolFallbackContent;
ToolFallback.Args = ToolFallbackArgs;
ToolFallback.Result = ToolFallbackResult;
ToolFallback.Error = ToolFallbackError;
ToolFallback.Retry = ToolFallbackRetryButton;
ToolFallback.Approval = ToolFallbackApproval;

export {
  formatUnknownValue,
  offersInterruptAction,
  ToolFallback,
  ToolFallbackRoot,
  ToolFallbackTrigger,
  ToolFallbackContent,
  ToolFallbackArgs,
  ToolFallbackResult,
  ToolFallbackError,
  ToolFallbackApproval
};
