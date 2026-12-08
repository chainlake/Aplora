import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { useAgentSessionStore } from './agent-session-store.ts';

describe('agent-session-store shared thread', () => {
  it('select/new/adopt share one id for full page and panel', () => {
    useAgentSessionStore.setState({ activeThreadId: null, threadGen: 0, modelId: '' });
    const s0 = useAgentSessionStore.getState();
    assert.equal(s0.activeThreadId, null);
    s0.selectThread('t1');
    assert.equal(useAgentSessionStore.getState().activeThreadId, 't1');
    const gen1 = useAgentSessionStore.getState().threadGen;
    // re-select same id does not bump generation (no remount, no flicker)
    useAgentSessionStore.getState().selectThread('t1');
    assert.equal(useAgentSessionStore.getState().threadGen, gen1);
    // adoption (server-minted mid-stream) does not bump generation
    useAgentSessionStore.getState().newThread();
    useAgentSessionStore.getState().adoptThread('t2');
    assert.equal(useAgentSessionStore.getState().activeThreadId, 't2');
    assert.equal(useAgentSessionStore.getState().threadGen, gen1 + 1);
  });
});
