const encoder = new TextEncoder();

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function failure(message: string, status = 400): Response {
  return json({ success: false, error: { message } }, status);
}

export function sse(data: Record<string, unknown>): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
}

export function textEncoder(): TextEncoder {
  return encoder;
}
