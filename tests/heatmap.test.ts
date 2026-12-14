import { describe, expect, it } from 'vitest';
import { UNDERCUT } from '../src/core/analysis/draft';
import { NO_VALUE } from '../src/core/analysis/heat';
import { linear16ToSrgb8 } from '../src/core/export/common';
import { DIVERGING, DRAFT, heatVertexColors, legendGradient, NO_VALUE_COLOR, SEQUENTIAL, setHeatScale } from '../src/viewer/heatmap';

/** vertex i of exported colours, as the sRGB bytes a PLY gets */
const rgb = (c: Uint16Array, i: number) => [0, 1, 2].map((k) => linear16ToSrgb8(c[i * 4 + k]));
const bytes = (hex: string) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16));

function expectColor(c: Uint16Array, i: number, hex: string): void {
  const got = rgb(c, i);
  const want = bytes(hex);
  for (let k = 0; k < 3; k++) expect(Math.abs(got[k] - want[k]), `vertex ${i} ${got} vs ${hex}`).toBeLessThanOrEqual(1);
  expect(c[i * 4 + 3]).toBe(65535);
}

describe('heat map colours for export', () => {
  it('thickness: the scale stops, clamped ends, no value', () => {
    setHeatScale({ kind: 'thickness', lo: 2, hi: 10 });
    const c = heatVertexColors([2, 4, 6, 8, 10, -5, 99, NO_VALUE, NaN]);
    SEQUENTIAL.forEach((hex, i) => expectColor(c, i, hex));
    expectColor(c, 5, SEQUENTIAL[0]);
    expectColor(c, 6, SEQUENTIAL[4]);
    expectColor(c, 7, NO_VALUE_COLOR);
    expectColor(c, 8, NO_VALUE_COLOR);
  });

  it('deviation: the tolerance band and both sides', () => {
    setHeatScale({ kind: 'deviation', range: 1, tol: 0.1 });
    const c = heatVertexColors([0, 0.1, -0.1, 1e-6 + 0.1, 1, 5, -1e-6 - 0.1, -1, -5]);
    for (const i of [0, 1, 2]) expectColor(c, i, DIVERGING.inside);
    expectColor(c, 3, DIVERGING.above[0]);
    expectColor(c, 4, DIVERGING.above[1]);
    expectColor(c, 5, DIVERGING.above[1]);
    expectColor(c, 6, DIVERGING.below[1]);
    expectColor(c, 7, DIVERGING.below[0]);
    expectColor(c, 8, DIVERGING.below[0]);
  });

  it('curvature: the diverging scale, flat within the tolerance', () => {
    setHeatScale({ kind: 'curvature', range: 0.2, tol: 0.02 });
    const c = heatVertexColors([0, 0.02, -0.02, 0.2, -0.2, 0.5, -0.5]);
    for (const i of [0, 1, 2]) expectColor(c, i, DIVERGING.inside);
    expectColor(c, 3, DIVERGING.above[1]);
    expectColor(c, 4, DIVERGING.below[0]);
    expectColor(c, 5, DIVERGING.above[1]);
    expectColor(c, 6, DIVERGING.below[0]);
  });

  it('draft: too little draft, both sides, and undercuts whatever their angle', () => {
    setHeatScale({ kind: 'draft', range: 15, tol: 3 });
    const c = heatVertexColors([0, 2.9, -2.9, 3, 15, 40, -3, -15, -40, UNDERCUT + 20, -UNDERCUT - 0.5, UNDERCUT + 0.05, NO_VALUE]);
    for (const i of [0, 1, 2]) expectColor(c, i, DRAFT.low);
    expectColor(c, 3, DRAFT.plus[0]);
    expectColor(c, 4, DRAFT.plus[1]);
    expectColor(c, 5, DRAFT.plus[1]);
    expectColor(c, 6, DRAFT.minus[1]);
    expectColor(c, 7, DRAFT.minus[0]);
    expectColor(c, 8, DRAFT.minus[0]);
    for (const i of [9, 10, 11]) expectColor(c, i, DRAFT.undercut);
    expectColor(c, 12, NO_VALUE_COLOR);
  });

  it('legend stops follow the tolerance', () => {
    expect(legendGradient({ kind: 'draft', range: 15, tol: 3 })).toBe(
      `linear-gradient(to right, ${DRAFT.minus[0]} 0%, ${DRAFT.minus[1]} 40%, ${DRAFT.low} 40%, ${DRAFT.low} 60%, ${DRAFT.plus[0]} 60%, ${DRAFT.plus[1]} 100%)`,
    );
    expect(legendGradient({ kind: 'curvature', range: 0.2, tol: 0.05 })).toContain(`${DIVERGING.inside} 37.5%, ${DIVERGING.inside} 62.5%`);
  });

  it('mixes in linear light, like the shader', () => {
    setHeatScale({ kind: 'deviation', range: 1, tol: 0 });
    const [mid] = [heatVertexColors([0.5])];
    const lin = (b: number) => (b / 255 <= 0.04045 ? b / 255 / 12.92 : ((b / 255 + 0.055) / 1.055) ** 2.4);
    const a = bytes(DIVERGING.above[0]).map(lin);
    const b = bytes(DIVERGING.above[1]).map(lin);
    for (let k = 0; k < 3; k++) expect(mid[k] / 65535).toBeCloseTo((a[k] + b[k]) / 2, 3);
  });
});
