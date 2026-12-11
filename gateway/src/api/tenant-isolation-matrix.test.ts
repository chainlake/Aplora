// Phase D-5.6 — 租户隔离测试矩阵（可执行版）。
//
// 三层：
//  1. 门级（纯函数，无 DB）：跨 org 访问 / member 越权操作 / 平台
//     admin 跨 org，一律拒绝。覆盖 requireOrgAdmin/requireOrgMember（
//     org-admin.ts）与 canView（permissions/can-view.ts，fail-closed）。
//  2. 路由覆盖枚举：解析 src/index.ts 的路由表，要求每条 /api 路由
//     落进已知隔离桶；新增未分类路由会让本测试失败，强制分类评审。
//  3. 未覆盖说明：无身份请求由 route() 的 verifyBrowserIdentity 在
//     handler 之前统一 401（单点 choke），需要真实 JWKS，记为
//     CI/人工验证项，不在此用 stub 伪造通过。
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { requireOrgAdmin, requireOrgMember } from './org-admin';
import { canView } from '../permissions/can-view';
import type { Identity } from '../types';
import type { ResourcePermission, ViewContext } from '../permissions/types';

function identity(overrides: Partial<Identity>): Identity {
  return {
    sub: 'u-a',
    orgId: 'org-a',
    organizations: [{ id: 'org-a', name: 'A', role: 'org:member' }],
    platformRole: 'user',
    exp: 9999999999,
    ...overrides
  } as Identity;
}

function viewCtx(id: Identity): ViewContext {
  return { identity: id } as ViewContext;
}

function resource(overrides: Partial<ResourcePermission>): ResourcePermission {
  return {
    scope: 'org',
    orgId: 'org-a',
    ownerUserId: 'u-other',
    sharedWithUsers: [],
    ...overrides
  } as ResourcePermission;
}

describe('tenant isolation matrix — gates', () => {
  test('A 组织用户访问 B 组织资源：拒绝', () => {
    const crossOrg = identity({
      orgId: 'org-b',
      organizations: [{ id: 'org-b', name: 'B', role: 'org:admin' }]
    });
    // org:admin of B is NOT admin/member of A.
    expect(requireOrgAdmin(crossOrg, 'org-a')).toBe(false);
    expect(requireOrgMember(crossOrg, 'org-a')).toBe(false);
    // canView: org-scope resource of A invisible to B user.
    expect(canView(viewCtx(crossOrg), resource({ scope: 'org', orgId: 'org-a' }))).toBe(false);
    // personal resource of another user invisible (even same org).
    expect(
      canView(
        viewCtx(identity({ sub: 'u-a', orgId: 'org-a' })),
        resource({ scope: 'personal', orgId: 'org-a', ownerUserId: 'u-other' })
      )
    ).toBe(false);
  });

  test('member 执行 admin 操作：拒绝', () => {
    const member = identity({
      organizations: [{ id: 'org-a', name: 'A', role: 'org:member' }]
    });
    expect(requireOrgAdmin(member, 'org-a')).toBe(false);
    expect(requireOrgMember(member, 'org-a')).toBe(true);
  });

  test('同 org admin 正常放行；跨 org 无提权（无 platform 层级）', () => {
    const admin = identity({
      organizations: [{ id: 'org-a', name: 'A', role: 'org:admin' }]
    });
    expect(requireOrgAdmin(admin, 'org-a')).toBe(true);
    const memberElsewhere = identity({
      orgId: 'org-b',
      platformRole: 'user',
      organizations: [{ id: 'org-b', name: 'B', role: 'org:member' }]
    });
    // org gate is org-local; there is no platform tier to smuggle
    // cross-org powers through.
    expect(requireOrgAdmin(memberElsewhere, 'org-a')).toBe(false);
    // platform-scope resources stay visible to everyone (by design).
    expect(canView(viewCtx(memberElsewhere), resource({ scope: 'platform', orgId: 'org-a' }))).toBe(
      true
    );
  });

  test('点对点分享是唯一的跨 org 例外', () => {
    const outsider = identity({ sub: 'u-z', orgId: 'org-z' });
    expect(
      canView(
        viewCtx(outsider),
        resource({
          scope: 'personal',
          orgId: 'org-a',
          ownerUserId: 'u-other',
          sharedWithUsers: ['u-z']
        })
      )
    ).toBe(true);
  });
});

describe('tenant isolation matrix — route coverage', () => {
  // 桶定义：新增路由必须能归入其一，否则测试失败（强制分类评审）。
  const PUBLIC = [/^\/api\/health$/, /^\/api\/public\//];
  const INTERNAL_TOKEN = [/^\/api\/internal\//];
  // self/user 维：sub 即边界，无 org 概念。
  const SELF_SCOPED = [
    /^\/api\/profile(\/|$)/,
    /^\/api\/notifications(\/|$)/,
    /^\/api\/orgs\/mine$/,
    /^\/api\/bootstrap$/,
    /^\/api\/auth\/capabilities$/,
    /^\/api\/org\/usage$/
  ];
  // org 维：:id 即 orgId，requireOrgAdmin/Member 把关。
  const ORG_SCOPED = [/^\/api\/orgs(\/[^/]+(\/|$)|$)/, /^\/api\/admin\//];
  // 资源维：resource_permissions（canView/canMutate）把关。
  const RESOURCE_SCOPED = [
    /^\/api\/dashboards/,
    /^\/api\/apps(\/|$)/,
    /^\/api\/dashboard-folders(\/|$)/,
    /^\/api\/charts/,
    /^\/api\/queries/,
    /^\/api\/saved-queries/,
    /^\/api\/models/,
    /^\/api\/relationships/,
    /^\/api\/metrics/,
    /^\/api\/metric-queries\//,
    /^\/api\/slayer\//,
    /^\/api\/knowledge\//,
    /^\/api\/data-connections/,
    /^\/api\/explorer\//,
    /^\/api\/query\//,
    /^\/api\/connectors\//,
    /^\/api\/ai-chat\//,
    /^\/api\/agent\//,
    /^\/api\/ai-settings\//,
    /^\/api\/org-providers/,
    /^\/api\/org-provider-models/,
    /^\/api\/ai-catalog\//,
    /^\/api\/lineage$/,
    /^\/api\/catalog\//,
    /^\/api\/datasets(\/|$)/,
    /^\/api\/volumes\//,
    /^\/api\/notebooks(\/|$)/,
    /^\/api\/web\//,
    /^\/api\/home\//,
    /^\/api\/permissions\//
  ];
  const BUCKETS = [...PUBLIC, ...INTERNAL_TOKEN, ...SELF_SCOPED, ...ORG_SCOPED, ...RESOURCE_SCOPED];

  test('every /api route in index.ts falls into a known isolation bucket', () => {
    const src = readFileSync(join(import.meta.dir, '..', 'index.ts'), 'utf8');
    const routes = new Set<string>();
    for (const m of src.matchAll(/url\.pathname === '([^']+)'/g)) routes.add(m[1]);
    for (const m of src.matchAll(/url\.pathname\.match\(\/\^([^$]+)\$\//g)) {
      // Reconstruct a representative concrete path from the regex source:
      // take the literal prefix up to the first capture/group char.
      const prefix = m[1].split(/[[\\(]/)[0].replace(/\/$/, '');
      if (prefix.startsWith('\\/api\\/')) routes.add(prefix.replace(/\\\//g, '/'));
    }
    for (const m of src.matchAll(/url\.pathname\.startsWith\('([^']+)'\)/g))
      routes.add(m[1].replace(/\/$/, '') + '/*');
    const apiRoutes = [...routes].filter((r) => r.startsWith('/api/'));
    expect(apiRoutes.length).toBeGreaterThan(50);
    const unclassified = apiRoutes.filter((r) => {
      const probe = r.endsWith('/*') ? r.slice(0, -2) + '/x' : r;
      return !BUCKETS.some((re) => re.test(r) || re.test(probe));
    });
    expect(
      unclassified,
      `Unclassified routes (classify into a bucket or fix the gate):\n${unclassified.join('\n')}`
    ).toEqual([]);
    // 记录覆盖规模（基线见 docs/quality/baselines.md）。
    console.log(
      `[matrix] classified ${apiRoutes.length} /api routes, unclassified=${unclassified.length}`
    );
  });
});
