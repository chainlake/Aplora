// Unit tests for Workers AI embeddings + rerank (lib/embeddings.ts).
// globalThis.fetch is stubbed per-test and routed by URL.

import { afterEach, describe, expect, test } from 'bun:test';

import {
  EMBEDDING_DIMS,
  ImageCaptionError,
  captionImage,
  embedTexts,
  formatVectorParam,
  rerankPairs
} from './embeddings';
import type { Env } from '../types';

function testEnv(): Env {
  return {
    AI_GATEWAY_ACCOUNT_ID: 'acct-123',
    AI_GATEWAY_ID: 'gw-test',
    AI_GATEWAY_TOKEN: 'gw-token',
    WORKERS_AI_TOKEN: 'workers-token'
  } as Env;
}

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(handler: (url: string, body: unknown) => Response) {
  (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
    const body = JSON.parse(String((init as { body: string }).body)) as unknown;
    return handler(String(url), body);
  }) as unknown as typeof fetch;
}

function embeddingPayload(vectors: number[][]) {
  return { success: true, result: { shape: [vectors.length, EMBEDDING_DIMS], data: vectors } };
}

function unitVector(dim: number, hot: number): number[] {
  const vector = new Array<number>(dim).fill(0);
  vector[hot] = 1;
  return vector;
}

describe('embedTexts', () => {
  test('sends the Workers AI token (not the gateway token)', async () => {
    let authHeader: string | null = null;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (_url: unknown, init: unknown) => {
      authHeader = new Headers((init as { headers: Record<string, string> }).headers).get('authorization');
      return new Response(JSON.stringify(embeddingPayload([unitVector(EMBEDDING_DIMS, 0)])), { status: 200 });
    }) as unknown as typeof fetch;
    await embedTexts(testEnv(), ['x']);
    expect(authHeader).toBe('Bearer workers-token');
  });

  test('throws without calling fetch when no Workers AI token is set (Batch 3: gateway-token fallback removed)', async () => {
    let called = false;
    (globalThis as unknown as { fetch: unknown }).fetch = (async () => {
      called = true;
      return new Response(JSON.stringify(embeddingPayload([unitVector(EMBEDDING_DIMS, 0)])), { status: 200 });
    }) as unknown as typeof fetch;
    const env = testEnv();
    delete (env as Record<string, unknown>).WORKERS_AI_TOKEN;
    await expect(embedTexts(env, ['x'])).rejects.toThrow('Embedding is not configured.');
    expect(called).toBe(false);
  });

  test('batches at 16 texts per request and preserves order', async () => {
    const seen: unknown[][] = [];
    stubFetch((url, body) => {
      expect(url).toContain('/ai/run/@cf/baai/bge-m3');
      const texts = (body as { text: string[] }).text;
      seen.push(texts);
      return new Response(
        JSON.stringify(embeddingPayload(texts.map((_, i) => unitVector(EMBEDDING_DIMS, i % EMBEDDING_DIMS)))),
        { status: 200 }
      );
    });
    const inputs = Array.from({ length: 33 }, (_, i) => `chunk ${i}`);
    const vectors = await embedTexts(testEnv(), inputs);
    expect(vectors).toHaveLength(33);
    expect(seen.map((batch) => batch.length)).toEqual([16, 16, 1]);
    // Order preserved: first vector of first batch has index 0 hot.
    expect(vectors[0]![0]).toBe(1);
    expect(vectors[16]![0]).toBe(1);
  });

  test('rejects wrong-dim vectors', async () => {
    stubFetch(() => new Response(JSON.stringify(embeddingPayload([[1, 2, 3]])), { status: 200 }));
    await expect(embedTexts(testEnv(), ['x'])).rejects.toThrow('unexpected vector shape');
  });

  test('rejects short batches', async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify(embeddingPayload([unitVector(EMBEDDING_DIMS, 0)])), { status: 200 })
    );
    await expect(embedTexts(testEnv(), ['a', 'b'])).rejects.toThrow('unexpected response shape');
  });

  test('missing gateway config fails fast', async () => {
    await expect(embedTexts({} as Env, ['x'])).rejects.toThrow('not configured');
  });

  test('HTTP failure surfaces the status', async () => {
    stubFetch(() => new Response('overloaded', { status: 503 }));
    await expect(embedTexts(testEnv(), ['x'])).rejects.toThrow('503');
  });
});

describe('formatVectorParam', () => {
  test('renders pgvector text input', () => {
    expect(formatVectorParam([1, 0.5, -2])).toBe('[1,0.5,-2]');
  });
});

describe('rerankPairs', () => {
  test('returns scores in input order', async () => {
    stubFetch((url, body) => {
      expect(url).toContain('/ai/run/@cf/baai/bge-reranker-base');
      const payload = body as { query: string; contexts: Array<{ text: string }> };
      expect(payload.query).toBe('retention?');
      expect(payload.contexts).toHaveLength(2);
      return new Response(
        JSON.stringify({ success: true, result: { response: [{ score: 0.9 }, { score: 0.1 }] } }),
        { status: 200 }
      );
    });
    const out = await rerankPairs(testEnv(), 'retention?', ['keep 90 days', 'unrelated']);
    expect(out).toEqual([
      { index: 0, score: 0.9 },
      { index: 1, score: 0.1 }
    ]);
  });

  test('any failure falls back to null (caller keeps vector order)', async () => {
    stubFetch(() => new Response('boom', { status: 500 }));
    expect(await rerankPairs(testEnv(), 'q', ['a'])).toBeNull();
  });

  test('shape mismatch falls back to null', async () => {
    stubFetch(() => new Response(JSON.stringify({ success: true, result: {} }), { status: 200 }));
    expect(await rerankPairs(testEnv(), 'q', ['a', 'b'])).toBeNull();
  });

  test('empty passages short-circuit without a request', async () => {
    let called = false;
    stubFetch(() => {
      called = true;
      return new Response('{}', { status: 200 });
    });
    expect(await rerankPairs(testEnv(), 'q', [])).toEqual([]);
    expect(called).toBe(false);
  });
});

describe('captionImage', () => {
  test('posts vision messages with a data-url image and returns the caption', async () => {
    let seenUrl = '';
    let seenBody: unknown = null;
    stubFetch((url, body) => {
      seenUrl = url;
      seenBody = body;
      return new Response(JSON.stringify({ success: true, result: { response: 'A cat on a mat. Visible text: none' } }), {
        status: 200
      });
    });
    const out = await captionImage(testEnv(), {
      bytes: new Uint8Array([1, 2, 3]),
      mime: 'image/png',
      name: 'cat.png'
    });
    expect(seenUrl).toContain('/ai/run/@cf/meta/llama-3.2-11b-vision-instruct');
    const content = (seenBody as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages[0]!.content;
    expect(content[0]).toMatchObject({ type: 'text' });
    const imageUrl = (content[1] as { image_url: { url: string } }).image_url.url;
    expect(imageUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(out.text).toBe('A cat on a mat. Visible text: none');
    expect(out.provider).toBe('workers-ai');
  });

  test('oversized images fail before any request', async () => {
    let called = false;
    stubFetch(() => {
      called = true;
      return new Response('{}', { status: 200 });
    });
    await expect(
      captionImage(testEnv(), { bytes: new Uint8Array(10 * 1024 * 1024 + 1), mime: 'image/jpeg', name: 'big.jpg' })
    ).rejects.toThrow('captioning limit');
    expect(called).toBe(false);
  });

  test('401 names the missing Workers AI grant', async () => {
    stubFetch(() => new Response('denied', { status: 401 }));
    await expect(
      captionImage(testEnv(), { bytes: new Uint8Array([1]), mime: 'image/jpeg', name: 'a.jpg' })
    ).rejects.toThrow('lacks Workers AI permission');
  });

  test('403 names the unavailable vision model', async () => {
    stubFetch(() => new Response('denied', { status: 403 }));
    await expect(
      captionImage(testEnv(), { bytes: new Uint8Array([1]), mime: 'image/jpeg', name: 'a.jpg' })
    ).rejects.toThrow('not available for this Cloudflare account');
  });
});

describe('embedTexts concurrency', () => {
  test('preserves order across batches with bounded parallelism', async () => {
    let active = 0;
    let peak = 0;
    stubFetch((_url, body) => {
      active += 1;
      peak = Math.max(peak, active);
      const texts = (body as { text: string[] }).text;
      const vectors = texts.map((text) => unitVector(EMBEDDING_DIMS, Number(text.slice(1)) % EMBEDDING_DIMS));
      // Resolve asynchronously so all workers overlap.
      return new Response(JSON.stringify(embeddingPayload(vectors)), { status: 200 });
    });
    const texts = Array.from({ length: 40 }, (_, i) => `t${i}`);
    const out = await embedTexts({ ...testEnv(), EMBED_CONCURRENCY: '3' }, texts);
    expect(out).toHaveLength(40);
    for (let i = 0; i < 40; i += 1) {
      expect(out[i]).toEqual(unitVector(EMBEDDING_DIMS, i % EMBEDDING_DIMS));
    }
    // 40 texts = 3 batches, limit 3 -> all three run together.
    expect(peak).toBe(3);
    expect(active).toBe(3);
  });

  test('EMBED_CONCURRENCY=1 serializes batches', async () => {
    let active = 0;
    let peak = 0;
    stubFetch((_url, body) => {
      active += 1;
      peak = Math.max(peak, active);
      const texts = (body as { text: string[] }).text;
      active -= 1;
      return new Response(
        JSON.stringify(embeddingPayload(texts.map(() => unitVector(EMBEDDING_DIMS, 0)))),
        { status: 200 }
      );
    });
    const out = await embedTexts({ ...testEnv(), EMBED_CONCURRENCY: '1' }, ['a', 'b', 'c']);
    expect(out).toHaveLength(3);
    expect(peak).toBe(1);
  });

  test('first batch failure propagates (remaining batches may persist, resume is idempotent)', async () => {
    stubFetch(() => new Response('overloaded', { status: 503 }));
    await expect(embedTexts(testEnv(), ['a', 'b'])).rejects.toThrow('503');
  });
});

describe('captionImage provider errors', () => {
  test('403 + code 5016 names the license agreement and is config', async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 5016, message: 'AiError: Model Agreement: Thank you for agreeing.' }]
          }),
          { status: 403 }
        )
    );
    const error = await captionImage(testEnv(), {
      bytes: new Uint8Array([1]),
      mime: 'image/jpeg',
      name: 'a.jpg'
    }).then(
      () => null,
      (e: unknown) => e as ImageCaptionError
    );
    expect(error).toBeInstanceOf(ImageCaptionError);
    expect(error?.kind).toBe('config');
    expect(error?.providerCode).toBe(5016);
    expect(error?.message).toContain('agree');
    // No token or request body leaks into the message.
    expect(error?.message).not.toContain('workers-token');
    expect(error?.providerMessage).toContain('Thank you for agreeing');
  });

  test('classification matrix', async () => {
    const cases: Array<{ status: number; body: string; kind: 'config' | 'transient' }> = [
      { status: 401, body: 'denied', kind: 'config' },
      { status: 403, body: JSON.stringify({ success: false, errors: [{ code: 1000, message: 'nope' }] }), kind: 'config' },
      { status: 429, body: 'slow down', kind: 'transient' },
      { status: 500, body: 'boom', kind: 'transient' },
      { status: 503, body: 'overloaded', kind: 'transient' },
      // Unknown 4xx (e.g. malformed request) is permanent: retrying helps nothing.
      { status: 400, body: 'bad request', kind: 'config' }
    ];
    for (const { status, body, kind } of cases) {
      stubFetch(() => new Response(body, { status }));
      const error = await captionImage(testEnv(), {
        bytes: new Uint8Array([1]),
        mime: 'image/jpeg',
        name: 'a.jpg'
      }).then(
        () => null,
        (e: unknown) => e as ImageCaptionError
      );
      expect(error?.kind).toBe(kind);
    }
  });

  test('network failure is transient', async () => {
    stubFetch(() => {
      throw new Error('fetch failed');
    });
    const error = await captionImage(testEnv(), {
      bytes: new Uint8Array([1]),
      mime: 'image/jpeg',
      name: 'a.jpg'
    }).then(
      () => null,
      (e: unknown) => e as ImageCaptionError
    );
    expect(error?.kind).toBe('transient');
  });
});

describe('captionImage LiteLLM routing', () => {
  function litellmEnv() {
    return {
      ...testEnv(),
      LITELLM_PROXY_URL: 'http://litellm.test:4000/v1',
      LITELLM_MASTER_KEY: 'sk-litellm',
      IMAGE_CAPTION_PROVIDER: 'litellm',
      IMAGE_CAPTION_MODEL: 'vision-model'
    };
  }

  test('litellm posts OpenAI-compatible chat/completions with a data-url image', async () => {
    let seenUrl = '';
    let seenInit: unknown = null;
    (globalThis as unknown as { fetch: unknown }).fetch = (async (url: unknown, init: unknown) => {
      seenUrl = String(url);
      seenInit = init;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'A bridge. Visible text: none' } }] }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    const out = await captionImage(litellmEnv(), {
      bytes: new Uint8Array([1, 2, 3]),
      mime: 'image/png',
      name: 'b.png'
    });
    expect(seenUrl).toBe('http://litellm.test:4000/v1/chat/completions');
    const headers = new Headers((seenInit as { headers: Record<string, string> }).headers);
    expect(headers.get('authorization')).toBe('Bearer sk-litellm');
    const body = JSON.parse(String((seenInit as { body: string }).body)) as {
      model: string;
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };
    expect(body.model).toBe('vision-model');
    const imageUrl = (
      body.messages[0]!.content[1] as { image_url: { url: string } }
    ).image_url.url;
    expect(imageUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(out.text).toBe('A bridge. Visible text: none');
    expect(out.provider).toBe('litellm');
    expect(out.model).toBe('vision-model');
  });

  test('auto falls back to workers-ai when LiteLLM fails', async () => {
    const urls: string[] = [];
    stubFetch((url, body) => {
      urls.push(String(url));
      if (String(url).includes('/chat/completions')) {
        return new Response(JSON.stringify({ error: { message: 'model not found', type: 'not_found_error' } }), {
          status: 404
        });
      }
      return new Response(
        JSON.stringify({ success: true, result: { response: 'fallback caption. Visible text: none' } }),
        { status: 200 }
      );
    });
    const out = await captionImage(
      { ...litellmEnv(), IMAGE_CAPTION_PROVIDER: 'auto' },
      { bytes: new Uint8Array([1]), mime: 'image/jpeg', name: 'c.jpg' }
    );
    expect(out.text).toBe('fallback caption. Visible text: none');
    expect(out.provider).toBe('workers-ai');
    expect(urls.some((u) => u.includes('/chat/completions'))).toBe(true);
    expect(urls.some((u) => u.includes('/ai/run/'))).toBe(true);
  });

  test('both providers failing reports both causes', async () => {
    stubFetch((url) =>
      String(url).includes('/chat/completions')
        ? new Response(JSON.stringify({ error: { message: 'litellm down' } }), { status: 500 })
        : new Response(
            JSON.stringify({ success: false, errors: [{ code: 9999, message: 'workers down' }] }),
            { status: 500 }
          )
    );
    const error = await captionImage(
      { ...litellmEnv(), IMAGE_CAPTION_PROVIDER: 'auto' },
      { bytes: new Uint8Array([1]), mime: 'image/jpeg', name: 'd.jpg' }
    ).then(
      () => null,
      (e: unknown) => e as ImageCaptionError
    );
    expect(error?.message).toContain('litellm');
    expect(error?.message).toContain('workers-ai');
  });

  test('auto without LiteLLM config behaves like before (single workers-ai call)', async () => {
    let calls = 0;
    stubFetch(() => {
      calls += 1;
      return new Response(
        JSON.stringify({ success: true, result: { response: 'plain caption. Visible text: none' } }),
        { status: 200 }
      );
    });
    const out = await captionImage(testEnv(), {
      bytes: new Uint8Array([1]),
      mime: 'image/jpeg',
      name: 'e.jpg'
    });
    expect(calls).toBe(1);
    expect(out.provider).toBe('workers-ai');
  });

  test('explicit workers-ai never touches LiteLLM', async () => {
    const urls: string[] = [];
    stubFetch((url) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({ success: true, result: { response: 'direct caption. Visible text: none' } }),
        { status: 200 }
      );
    });
    const out = await captionImage(
      {
        ...testEnv(),
        IMAGE_CAPTION_PROVIDER: 'workers-ai',
        LITELLM_PROXY_URL: 'http://litellm.test:4000/v1',
        IMAGE_CAPTION_MODEL: 'vision-model'
      },
      { bytes: new Uint8Array([1]), mime: 'image/jpeg', name: 'f.jpg' }
    );
    expect(out.provider).toBe('workers-ai');
    expect(urls.some((u) => u.includes('/chat/completions'))).toBe(false);
  });
});
