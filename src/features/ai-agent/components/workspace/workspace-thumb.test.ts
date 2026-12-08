import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 2.5: workspace 缩略图必须走带鉴权的 gatewayFetch + blob URL，不能再
// 出现相对 /api/ 地址的 <img src>（console 域名下 404 + 无鉴权头必破图）。
// 本仓库单测跑在 node（无 DOM、无 @/ 别名解析），因此用源码断言锁死
// 不回归；行为（blob: 成功 / 图标兜底 / 卸载 revoke）由实现保证。

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf-8');

describe('workspace thumbnails use authed blob URLs', () => {
  it('file-bytes path is built with an encoded file id', () => {
    const src = read('src/features/ai-agent/components/workspace/workspace-thumb.tsx');
    assert.ok(
      src.includes('`/api/ai-chat/files/${encodeURIComponent(fileId)}/content`'),
      'thumb fetch path must encode the file id'
    );
  });

  it('workspace-panel no longer renders a relative /api/ <img src>', () => {
    const src = read('src/features/ai-agent/components/workspace/workspace-panel.tsx');
    assert.ok(!src.includes('src={`/api/'), 'panel must not render relative /api/ img src');
    assert.ok(src.includes('WorkspaceThumb'), 'panel thumbnails go through WorkspaceThumb');
    assert.ok(src.includes('gatewayApiUrl('), 'downloads use the absolute gateway URL');
  });

  it('workspace-detail image preview goes through the blob thumb', () => {
    const src = read('src/features/ai-agent/components/workspace/workspace-detail.tsx');
    assert.ok(
      !src.includes('src={preview.url}'),
      'detail must not render the relative preview url'
    );
    assert.ok(src.includes('WorkspaceThumb'), 'detail image preview goes through WorkspaceThumb');
  });

  it('thumb helper fetches with auth, object-URLs the bytes, revokes on cleanup', () => {
    const src = read('src/features/ai-agent/components/workspace/workspace-thumb.tsx');
    assert.ok(src.includes('gatewayFetch('), 'uses the authed gateway fetch');
    assert.ok(src.includes('URL.createObjectURL'), 'serves blob: URLs');
    assert.ok(src.includes('URL.revokeObjectURL'), 'releases blob URLs on unmount/refId change');
    assert.ok(
      src.includes("status: 'failed'"),
      'has an explicit failure state (icon, never broken img)'
    );
  });
});
