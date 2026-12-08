// Batch 2: date-range presets for the shared filter bar.
import assert from 'node:assert';
import { describe, it } from 'node:test';

import { applyDatePreset, DATE_RANGE_PRESETS } from './filter-presets.ts';

describe('date range presets', () => {
  // Fixed "today": 2024-02-15 (leap February, exercises month math).
  const today = new Date(2024, 1, 15, 12, 0, 0);

  it('produces inclusive local-day ranges', () => {
    assert.deepStrictEqual(applyDatePreset('today', today), {
      from: '2024-02-15',
      to: '2024-02-15'
    });
    assert.deepStrictEqual(applyDatePreset('last7Days', today), {
      from: '2024-02-09',
      to: '2024-02-15'
    });
    assert.deepStrictEqual(applyDatePreset('last30Days', today), {
      from: '2024-01-17',
      to: '2024-02-15'
    });
    assert.deepStrictEqual(applyDatePreset('thisMonth', today), {
      from: '2024-02-01',
      to: '2024-02-15'
    });
  });

  it('crosses month boundaries', () => {
    const march = new Date(2024, 2, 2, 12, 0, 0);
    assert.deepStrictEqual(applyDatePreset('last7Days', march), {
      from: '2024-02-25',
      to: '2024-03-02'
    });
    assert.deepStrictEqual(applyDatePreset('thisMonth', march), {
      from: '2024-03-01',
      to: '2024-03-02'
    });
  });

  it('rejects unknown preset ids and exposes i18n label keys', () => {
    assert.throws(() => applyDatePreset('last-year' as never));
    for (const preset of DATE_RANGE_PRESETS) {
      assert.match(preset.labelKey, /^dashboard\.preset/);
    }
  });
});
