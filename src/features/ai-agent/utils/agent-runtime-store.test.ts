import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { agentRuntimeApi, useAgentRuntimeStore } from './agent-runtime-store.ts';

describe('agent-runtime-store shared snapshot', () => {
  it('holds host messages/running for both surfaces', () => {
    useAgentRuntimeStore.setState({ messages: [], isRunning: false });
    assert.equal(useAgentRuntimeStore.getState().messages.length, 0);
    assert.equal(useAgentRuntimeStore.getState().isRunning, false);
    useAgentRuntimeStore.getState().setRunning(true);
    assert.equal(useAgentRuntimeStore.getState().isRunning, true);
    useAgentRuntimeStore.getState().setRunning(false);
    agentRuntimeApi.current = null;
    assert.equal(agentRuntimeApi.current, null);
  });
});
