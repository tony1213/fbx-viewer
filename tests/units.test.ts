import { describe, expect, it } from 'vitest';
import type { GlobalInfo } from '../src/core/fbx/scene';
import { formatArea, formatLength, formatVolume, guessUnit, unitOfScale } from '../src/core/units';

const global = (unitScaleFactor: number): GlobalInfo => ({
  upAxis: 1,
  upAxisSign: 1,
  frontAxis: 2,
  frontAxisSign: 1,
  coordAxis: 0,
  coordAxisSign: 1,
  unitScaleFactor,
  originalUnitScaleFactor: unitScaleFactor,
  defaultCamera: '',
});

describe('units', () => {
  it('maps UnitScaleFactor to units', () => {
    expect(unitOfScale(0.1)).toBe('mm');
    expect(unitOfScale(1)).toBe('cm');
    expect(unitOfScale(100)).toBe('m');
    expect(unitOfScale(2.54)).toBe('in');
    expect(unitOfScale(3)).toBe('custom');
  });

  it('takes ZBrush exports with factor 1 as millimetres', () => {
    expect(guessUnit(global(1), 'ZBrush')).toEqual({ unit: 'mm', mmPerUnit: 1, source: 'zbrush' });
    expect(guessUnit(global(1), 'Maya 2022')).toEqual({ unit: 'cm', mmPerUnit: 10, source: 'file' });
    expect(guessUnit(global(0.1), 'ZBrush')).toEqual({ unit: 'mm', mmPerUnit: 1, source: 'file' });
    expect(guessUnit(global(3), '')).toEqual({ unit: 'custom', mmPerUnit: 30, source: 'file' });
  });

  it('formats lengths, areas and volumes', () => {
    expect(formatLength(173.119)).toBe('173.12 mm');
    expect(formatLength(12_345)).toBe('12.345 m');
    expect(formatArea(50)).toBe('50.00 mm²');
    expect(formatArea(123_456)).toBe('1,234.56 cm²');
    expect(formatVolume(2_500)).toBe('2.50 cm³');
  });
});
