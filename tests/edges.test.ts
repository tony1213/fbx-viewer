import { describe, expect, it } from 'vitest';
import { uniqueEdges } from '../src/core/analysis/edges';

const pairsOf = (e: ReturnType<typeof uniqueEdges>) => Array.from({ length: e.count }, (_, i) => [e.pairs[i * 2], e.pairs[i * 2 + 1]]);

describe('unique edges', () => {
  it('a tetrahedron has 6 manifold edges', () => {
    const e = uniqueEdges([0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2], 4, true);
    expect(e.count).toBe(6);
    expect(pairsOf(e)).toEqual([
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 2],
      [1, 3],
      [2, 3],
    ]);
    expect(Array.from(e.uses!)).toEqual([2, 2, 2, 2, 2, 2]);
  });

  it('counts borders, non-manifold edges and skips degenerate sides', () => {
    // three triangles on edge 0–1, one degenerate triangle
    const e = uniqueEdges([0, 1, 2, 1, 0, 3, 0, 1, 4, 5, 5, 6], 7, true);
    const uses = new Map(pairsOf(e).map(([a, b], i) => [`${a}-${b}`, e.uses![i]]));
    expect(uses.get('0-1')).toBe(3);
    expect(uses.get('1-2')).toBe(1);
    expect(uses.get('5-6')).toBe(2); // both remaining sides of the degenerate triangle
    expect(uses.has('5-5')).toBe(false);
  });

  it('handles big fans (sorted runs longer than the insertion-sort limit)', () => {
    const n = 100;
    const index: number[] = [];
    for (let i = 1; i <= n; i++) index.push(0, i, (i % n) + 1);
    const e = uniqueEdges(index, n + 1);
    expect(e.count).toBe(2 * n);
  });
});
