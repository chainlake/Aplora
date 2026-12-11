import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { withAppSandboxRuntime } from './app-sandbox-runtime.ts';

describe('withAppSandboxRuntime', () => {
  it('inserts the tooltip runtime before </body>', () => {
    const html = '<!DOCTYPE html><html><body><p>hi</p></body></html>';
    const out = withAppSandboxRuntime(html);
    assert.ok(out.startsWith('<!DOCTYPE html><html><body><p>hi</p>'));
    assert.ok(out.endsWith('</body></html>'));
    assert.match(out, /data-app-runtime/);
    assert.ok(out.indexOf('data-app-runtime') < out.indexOf('</body>'));
  });

  it('keeps the doctype first when there is no closing body tag', () => {
    const out = withAppSandboxRuntime('<!DOCTYPE html><div data-tip="a">x</div>');
    assert.ok(out.startsWith('<!DOCTYPE html>'));
    assert.match(out, /data-app-runtime/);
  });

  it('matches a closing body tag regardless of case', () => {
    const out = withAppSandboxRuntime('<BODY>x</BODY >');
    assert.ok(out.indexOf('data-app-runtime') < out.indexOf('</BODY >'));
  });
});
