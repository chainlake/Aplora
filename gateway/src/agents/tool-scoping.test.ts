// Tests for scopeToolsForRequest: pure-exploration questions bind
// navigation tools only; anything ambiguous or action-shaped keeps the
// full set (a false narrow costs a wasted model step).

import { describe, expect, test } from 'bun:test';

import { FILE_ONLY_TOOL_NAMES, scopeToolsForRequest } from './service';

describe('file-only app tools', () => {
  test('binds patch_app so a revision can stay on the same app', () => {
    expect(FILE_ONLY_TOOL_NAMES.has('patch_app')).toBe(true);
    expect(FILE_ONLY_TOOL_NAMES.has('get_app_spec')).toBe(true);
  });
});

const tools = [
  { name: 'list_tables', category: 'navigation' as const },
  { name: 'get_table_schema', category: 'navigation' as const },
  { name: 'list_data_sources', category: 'navigation' as const },
  { name: 'run_select_query', category: 'substantive' as const },
  { name: 'render_chart', category: 'substantive' as const },
  { name: 'define_model', category: 'substantive' as const },
  { name: 'list_data_prep_sources', category: 'navigation' as const },
  { name: 'profile_data_source', category: 'substantive' as const },
  { name: 'preview_data_transform', category: 'substantive' as const },
  { name: 'publish_data_transform', category: 'substantive' as const },
  { name: 'request_dataset_purge', category: 'substantive' as const }
];

const names = (list: { name: string }[]) => list.map((tool) => tool.name);

describe('scopeToolsForRequest', () => {
  test('exploration questions narrow to navigation tools', () => {
    expect(names(scopeToolsForRequest(tools, 'which data source can you connect'))).toEqual([
      'list_tables',
      'get_table_schema',
      'list_data_sources',
      'list_data_prep_sources'
    ]);
    expect(names(scopeToolsForRequest(tools, 'what tables exist?'))).toEqual([
      'list_tables',
      'get_table_schema',
      'list_data_sources',
      'list_data_prep_sources'
    ]);
    expect(names(scopeToolsForRequest(tools, '有哪些表'))).toEqual([
      'list_tables',
      'get_table_schema',
      'list_data_sources',
      'list_data_prep_sources'
    ]);
  });

  test('action verbs veto narrowing, even on exploration-shaped text', () => {
    expect(names(scopeToolsForRequest(tools, 'list the tables then query sales'))).toHaveLength(11);
    expect(names(scopeToolsForRequest(tools, '查一下销售额'))).toHaveLength(11);
    expect(names(scopeToolsForRequest(tools, 'create a model for orders'))).toHaveLength(11);
    expect(names(scopeToolsForRequest(tools, '画个柱状图'))).toHaveLength(11);
  });

  test('data-preparation actions keep preview and publish tools available', () => {
    const actionTools = [
      'profile_data_source',
      'preview_data_transform',
      'publish_data_transform',
      'request_dataset_purge'
    ];
    for (const text of [
      'list my files then preview and publish a cleaned dataset',
      'show workspace datasets and transform the selected version',
      '列出工作区数据集并预览清洗结果'
    ]) {
      const visible = names(scopeToolsForRequest(tools, text));
      for (const name of actionTools) expect(visible).toContain(name);
    }
  });

  test('pure dataset discovery does not bind substantive data-preparation tools', () => {
    const visible = names(scopeToolsForRequest(tools, 'list my workspace datasets'));
    expect(visible).toContain('list_data_prep_sources');
    expect(visible).not.toContain('preview_data_transform');
    expect(visible).not.toContain('publish_data_transform');
  });

  test('counting needs a query: full set', () => {
    expect(names(scopeToolsForRequest(tools, 'how many rows are there?'))).toHaveLength(11);
    expect(names(scopeToolsForRequest(tools, '有多少订单'))).toHaveLength(11);
  });

  test('ordinary questions keep the full set', () => {
    expect(names(scopeToolsForRequest(tools, 'why did revenue drop?'))).toHaveLength(11);
    expect(names(scopeToolsForRequest(tools, ''))).toHaveLength(11);
  });

  test('P2: file tools survive exploration narrowing when alwaysKeep lists them', () => {
    const withFiles = [
      ...tools,
      { name: 'read_file', category: 'substantive' as const },
      { name: 'view_image', category: 'substantive' as const },
      { name: 'list_session_files', category: 'navigation' as const }
    ];
    const out = names(
      scopeToolsForRequest(withFiles, '看看这个表', [
        'read_file',
        'view_image',
        'list_session_files',
        'describe_file'
      ])
    );
    expect(out).toContain('read_file');
    expect(out).toContain('view_image');
    expect(out).toContain('list_session_files');
    expect(out).not.toContain('run_select_query');
  });
});
