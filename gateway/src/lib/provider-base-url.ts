/**
 * Provider base-URL shape guard.
 *
 * Outbound calls append the endpoint path themselves (the AI SDK chat and
 * Responses clients behave the same as the old ChatOpenAI wiring here:
 * `/responses` for Responses-API models, `/chat/completions` otherwise). A base URL that already ends with
 * one of those paths therefore double-appends (`…/v1/responses/responses`),
 * 404s at the upstream, and surfaces as a misleading MODEL_NOT_FOUND —
 * exactly what happened with `https://opencode.ai/zen/go/v1/responses`.
 *
 * A path PREFIX is fine and expected (`/v1`, `/zen/go/v1`, gateway routes);
 * only a full endpoint path as the suffix is rejected.
 */
const ENDPOINT_SUFFIXES = ['/responses', '/chat/completions'];

export function providerBaseUrlError(value: string): string | null {
  let path: string;
  try {
    path = new URL(value).pathname.replace(/\/+$/, '').toLowerCase();
  } catch {
    // Not a parseable URL — the caller's own format checks reject it.
    return null;
  }
  const hit = ENDPOINT_SUFFIXES.find((suffix) => path === suffix || path.endsWith(suffix));
  if (!hit) return null;
  return `baseUrl must be the API root (e.g. https://provider.example.com/v1), not a full endpoint path — remove the trailing "${hit}". The client appends the endpoint path itself.`;
}
