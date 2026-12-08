import { describe, expect, test } from 'bun:test';
import { formatFqn, parseFqn } from './catalog-fqn';

describe('catalog-fqn', () => {
  test('formats foreign, system, and volume names', () => {
    expect(formatFqn('Orders PG', 'analytics', 'orders')).toBe('Orders PG.analytics.orders');
    expect(formatFqn('Orders PG', 'analytics.public', 'orders')).toBe('Orders PG.analytics.public.orders');
    expect(formatFqn('chainlake', 'datasets', 'Revenue')).toBe('chainlake.datasets.Revenue');
    expect(formatFqn('volume', 'docs/2024', 'report.pdf')).toBe('volume.docs/2024/report.pdf');
    expect(formatFqn('volume', null, 'root.csv')).toBe('volume.root.csv');
  });

  test('parses 2-, 3-, and 4-part names', () => {
    expect(parseFqn('chainlake.datasets.Revenue')).toEqual({ catalog: 'chainlake', schema: 'datasets', name: 'Revenue' });
    expect(parseFqn('Orders PG.analytics.public.orders')).toEqual({ catalog: 'Orders PG', schema: 'analytics.public', name: 'orders' });
  });

  test('volume names survive dotted file names', () => {
    expect(parseFqn('volume.docs/2024/report.pdf')).toEqual({ catalog: 'volume', schema: 'docs/2024', name: 'report.pdf' });
    expect(parseFqn('volume.root.csv')).toEqual({ catalog: 'volume', schema: null, name: 'root.csv' });
    expect(formatFqn('volume', 'docs/2024', 'report.pdf')).toBe('volume.docs/2024/report.pdf');
  });

  test('rejects malformed names', () => {
    expect(parseFqn('')).toBeNull();
    expect(parseFqn('volume')).toBeNull();
    expect(parseFqn('volume.')).toBeNull();
    expect(parseFqn('a.b.c.d.e')).toBeNull();
    expect(parseFqn('single')).toBeNull();
  });
});
