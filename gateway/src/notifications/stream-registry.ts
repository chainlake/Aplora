/**
 * Notification Center Phase 3 (SSE) -- per-Pod connection registry.
 *
 * This map is DELIBERATELY per-process, not shared across the gateway's
 * 2 replicas (`gateway.yaml`: `replicas: 2`, no `sessionAffinity` on the
 * Service -- see notification-sse-design.md section 1). Each Pod only
 * ever knows about the SSE connections physically open on ITSELF. Cross-Pod
 * fan-out is handled entirely by Postgres LISTEN/NOTIFY (server.ts holds
 * one dedicated direct-to-Postgres connection per Pod, subscribed to the
 * same channel) -- every Pod receives every NOTIFY and independently
 * checks its OWN copy of this map, so no Pod ever needs to know the
 * other Pod exists, let alone its network address.
 *
 * Payload discipline (see notification-sse-design.md section 2): this
 * only ever pushes a "something changed, go refetch" signal, never
 * notification content itself. That's why this module holds no
 * knowledge of notification content at all -- it's plumbing for a
 * refresh signal, not a message queue. If a signal is missed (Pod
 * restart, NOTIFY dropped mid-network-blip), the client's degraded
 * polling fallback and any future reconnect both self-correct via the
 * normal REST list/unread-count endpoints -- nothing here needs
 * delivery guarantees.
 */

interface StreamHandle {
  controller: ReadableStreamDefaultController<Uint8Array>;
  /** Same guard shape as the `DeltaBatcher`/agent-stream `streamClosed`
   *  fix (see agents/service.ts's own history) -- `controller.enqueue()`
   *  on an already-closed controller throws and, worse, has previously
   *  taken down the whole Bun process. A long-lived notification stream
   *  disconnects (tab close, network drop, browser sleep) far more often
   *  than the agent's one-shot stream ever did, so this guard matters
   *  more here, not less. */
  closed: boolean;
}

const connectionsByUser = new Map<string, Set<StreamHandle>>();
const encoder = new TextEncoder();

export function createStreamHandle(controller: ReadableStreamDefaultController<Uint8Array>): StreamHandle {
  return { controller, closed: false };
}

export function registerConnection(userId: string, handle: StreamHandle): void {
  let set = connectionsByUser.get(userId);
  if (!set) {
    set = new Set();
    connectionsByUser.set(userId, set);
  }
  set.add(handle);
}

export function unregisterConnection(userId: string, handle: StreamHandle): void {
  handle.closed = true;
  const set = connectionsByUser.get(userId);
  if (!set) return;
  set.delete(handle);
  if (set.size === 0) connectionsByUser.delete(userId);
}

/** Encodes and writes one SSE event to a single handle, honoring the
 *  `closed` guard and swallowing (not rethrowing) any enqueue error --
 *  a write racing a just-closed controller must never crash the caller
 *  (the heartbeat interval, or the LISTEN callback fan-out below). */
function writeToHandle(handle: StreamHandle, data: string): void {
  if (handle.closed) return;
  try {
    handle.controller.enqueue(encoder.encode(`data: ${data}\n\n`));
  } catch (error) {
    // The controller closing out from under us (client disconnected
    // between our `closed` check and this enqueue -- a real race, not
    // hypothetical, on a stream that lives for a whole session) is the
    // expected failure mode here, not a bug to surface loudly.
    handle.closed = true;
    console.error('SSE enqueue failed on an apparently-open connection; marking closed.', error);
  }
}

/** Writes a raw SSE comment line (no `data:` field) -- used for
 *  heartbeats, which must not look like a real notification event to
 *  the client's frame parser. */
function writeCommentToHandle(handle: StreamHandle, comment: string): void {
  if (handle.closed) return;
  try {
    handle.controller.enqueue(encoder.encode(`: ${comment}\n\n`));
  } catch (error) {
    handle.closed = true;
    console.error('SSE heartbeat enqueue failed on an apparently-open connection; marking closed.', error);
  }
}

/**
 * Called from server.ts's Postgres LISTEN callback with the userId from
 * the NOTIFY payload (see notifications/write.ts). Only touches
 * connections THIS Pod happens to be holding -- a no-op, not an error,
 * if this Pod has none for that user (the other Pod, or no Pod at all
 * if the user has no tab open, handles it instead).
 */
export function broadcastRefreshToUser(userId: string): void {
  const set = connectionsByUser.get(userId);
  if (!set) return;
  for (const handle of set) writeToHandle(handle, JSON.stringify({ type: 'refresh' }));
}

/**
 * P3: publish a typed workspace event to one user's stream connections
 * (e.g. `workspace_item_updated` when session OCR completes). Fire-and-
 * forget, best-effort, no persistence — frontends that don't recognize
 * the type ignore it safely. Same-process only (documented limitation
 * shared with broadcastRefreshToUser).
 */
export function publishWorkspaceEvent(userId: string, event: Record<string, unknown>): void {
  const set = connectionsByUser.get(userId);
  if (!set) return;
  let payload = '';
  try {
    payload = JSON.stringify(event);
  } catch {
    return;
  }
  for (const handle of set) writeToHandle(handle, payload);
}

/** Heartbeat sweep -- called on an interval from the SSE endpoint per
 *  connection (not globally) so each connection's heartbeat timer is
 *  torn down individually when that specific connection closes, rather
 *  than one shared interval having to track liveness of every
 *  connection itself. */
export function sendHeartbeat(handle: StreamHandle): void {
  writeCommentToHandle(handle, 'heartbeat');
}
