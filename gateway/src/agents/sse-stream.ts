import { sse } from '../lib/http';

/**
 * SSE stream plumbing (extracted from service.ts, zero behavior change).
 *
 * Owns the emit guard (late async callbacks racing controller.close()
 * would otherwise crash the process), the silence watchdog (the console's
 * stall timer is reset by `status` beats), and the [agent-ttft]
 * observability line. The ReAct loop mutates `progress` through the
 * shared object reference.
 */
export const STREAM_SILENCE_BEAT_MS = 15_000;

/** Testable core of the watchdog: a beat is due after a full quiet interval. */
export function silenceBeatDue(
  lastEmitAt: number,
  now: number,
  intervalMs = STREAM_SILENCE_BEAT_MS
): boolean {
  return now - lastEmitAt >= intervalMs;
}

export interface SseLoopProgress {
  steps: number;
  inputChars: number;
  tools: number;
}

export type SseEmit = (data: Record<string, unknown>) => void;

export interface SseEmitterOptions {
  controller: ReadableStreamDefaultController<Uint8Array>;
  model: string;
  transport: string;
  driver: string;
  threadIdPrefix: string;
  tEntry: number;
  tStreamStart: number;
  progress: SseLoopProgress;
}

export interface SseEmitter {
  emit: SseEmit;
  /** Stops the watchdog and pins the emitter closed. The caller still owns controller.close(). */
  dispose(): void;
}

export function createSseEmitter(options: SseEmitterOptions): SseEmitter {
  const { controller, model, transport, driver, threadIdPrefix, tEntry, tStreamStart, progress } = options;
  // Tracks whether the stream has been torn down. Every SSE event — not just
  // `thinking-delta` — funnels through `emit`, and some of those emits can be
  // triggered from async callbacks (e.g. a late DeltaBatcher timer) whose
  // timing races with controller.close(). Once closed, emitting again throws
  // "Invalid state: Controller is already closed", and because it happens
  // inside a timer callback (untethered from the request stack) it is
  // uncatchable here and would crash the whole process.
  let closed = false;
  let lastEmitAt = Date.now();
  let firstContentAt = 0;
  let ttftLogged = false;
  const emit: SseEmit = (data: Record<string, unknown>) => {
    if (closed) return;
    try {
      controller.enqueue(sse(data));
      lastEmitAt = Date.now();
      const etype = data.type;
      if (
        !firstContentAt &&
        (etype === 'thinking-delta' || etype === 'text-delta' || etype === 'tool')
      ) {
        firstContentAt = performance.now();
      }
      if (etype === 'done' && !ttftLogged) {
        ttftLogged = true;
        const now = performance.now();
        console.log(
          `[agent-ttft] model=${model} transport=${transport} driver=${driver} thread=${threadIdPrefix} ` +
            `preMs=${Math.round(tStreamStart - tEntry)} ` +
            `ttftMs=${firstContentAt ? Math.round(firstContentAt - tStreamStart) : -1} ` +
            `totalMs=${Math.round(now - tEntry)} ` +
            `steps=${progress.steps} inputChars=${progress.inputChars} ` +
            `tools=${progress.tools}`
        );
      }
    } catch {
      // Controller is already closed: a late async callback fired after
      // teardown. Swallow it so this cannot crash the process; the stream
      // is already finished and the client has already disconnected.
      closed = true;
    }
  };
  // Stream-level silence watchdog: beats while neither model tokens nor
  // tool progress produce events (slow first token, long reasoning
  // pauses). `status` renders nowhere — it only resets the console's
  // stall timer. Cleared in dispose().
  const silenceTimer = setInterval(() => {
    if (!closed && silenceBeatDue(lastEmitAt, Date.now())) {
      emit({ type: 'status', status: 'Working…' });
    }
  }, STREAM_SILENCE_BEAT_MS);
  return {
    emit,
    dispose() {
      closed = true;
      clearInterval(silenceTimer);
    }
  };
}
