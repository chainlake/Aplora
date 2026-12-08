import assert from 'node:assert';
import { describe, it } from 'node:test';

import { registerMention, resolveMentions, unregisterMention } from './mention-registry.ts';

describe('mention-registry', () => {
  it('resolves @labels in the prompt to wire targets', () => {
    registerMention('guide.pdf', { type: 'knowledge_doc', id: 'f1' });
    registerMention('orders', {
      type: 'db_table',
      ref: { dataConnectionId: 'c1', database: 'shop', table: 'orders' }
    });
    try {
      const out = resolveMentions('看看 @guide.pdf 和 @orders 的情况');
      assert.strictEqual(out.length, 2);
      assert.deepStrictEqual(out[0], { type: 'knowledge_doc', id: 'f1' });
      const table = out[1];
      assert.ok(table && table.type === 'db_table');
    } finally {
      unregisterMention('guide.pdf');
      unregisterMention('orders');
    }
  });

  it('drops chips whose @name was edited away; unknown names resolve to nothing', () => {
    registerMention('gone.pdf', { type: 'upload', id: 'f9' });
    try {
      assert.deepStrictEqual(resolveMentions('just chatting'), []);
    } finally {
      unregisterMention('gone.pdf');
    }
    assert.deepStrictEqual(resolveMentions('mention @gone.pdf now'), []);
  });

  it('caps at 10 mentions', () => {
    for (let i = 0; i < 12; i += 1) registerMention(`f${i}`, { type: 'upload', id: `id${i}` });
    try {
      const prompt = Array.from({ length: 12 }, (_, i) => `@f${i}`).join(' ');
      assert.strictEqual(resolveMentions(prompt).length, 10);
    } finally {
      for (let i = 0; i < 12; i += 1) unregisterMention(`f${i}`);
    }
  });
});
