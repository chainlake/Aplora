import { describe, expect, test } from 'bun:test';

import { preflight, withCors } from './cors';
import type { Env } from '../types';

const env = {} as Env;

function optionsRequest(headers: Record<string, string>): Request {
  return new Request('https://gateway.test/api/ai-chat/stream-v2', { method: 'OPTIONS', headers });
}

describe('CORS preflight', () => {
  test('grants Private Network Access so local/private gateway origins keep working', () => {
    const res = preflight(
      optionsRequest({
        Origin: 'https://app.example.com',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Private-Network': 'true'
      }),
      env
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
    expect(res.headers.get('Access-Control-Allow-Private-Network')).toBe('true');
  });

  test('unlisted origins are still rejected', () => {
    const res = preflight(optionsRequest({ Origin: 'https://evil.example' }), env);
    expect(res.status).toBe(403);
  });

  test('withCors echoes the allowlisted origin', () => {
    const res = withCors(
      new Request('https://gateway.test/x', { headers: { Origin: 'https://app.example.com' } }),
      env,
      new Response('ok')
    );
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
  });
});
