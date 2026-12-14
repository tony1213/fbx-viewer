import { Matrix3, Matrix4, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { draft, draftAngle, draftAt, isUndercut, UNDERCUT, type DraftOptions } from '../src/core/analysis/draft';
import { hasValue } from '../src/core/analysis/heat';
import { bvhOf, merge, sphere } from './helpers/meshes';

const all = (n: number) => Uint32Array.from({ length: n }, (_, i) => i);
const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function radial(position: Float32Array, centre = new Vector3()): Float32Array {
  const n = new Float32Array(position.length);
  const v = new Vector3();
  for (let i = 0; i < position.length; i += 3) {
    v.fromArray(position, i).sub(centre).normalize();
    n[i] = v.x;
    n[i + 1] = v.y;
    n[i + 2] = v.z;
  }
  return n;
}

const opts = (o: Partial<DraftOptions> = {}): DraftOptions => ({ pull: [0, 1, 0], normalMatrix: identity, ray: [0, 1, 0], radius: 0, spacing: 0, lift: 1e-4, far: 100, ...o });

describe('draft angle', () => {
  const ball = sphere(1, 48, 96);
  const normal = radial(ball.position);
  const bvh = bvhOf(ball);
  const n = ball.position.length / 3;

  it('is the angle between surface and pull: +90° on top, −90° underneath, no undercut on a ball', () => {
    const a = draft(ball.position, normal, bvh, all(n), opts());
    for (let v = 0; v < n; v++) {
      const want = (Math.asin(Math.max(-1, Math.min(1, normal[v * 3 + 1]))) * 180) / Math.PI;
      expect(isUndercut(a[v])).toBe(false);
      expect(a[v]).toBeCloseTo(want, 3);
    }
    expect(a[0]).toBeCloseTo(90, 3);
    expect(a[n - 1]).toBeCloseTo(-90, 3);
  });

  it('follows the model frame: the same ball turned so that its +Y points along world +Z', () => {
    const turn = new Matrix4().makeRotationX(Math.PI / 2);
    const nm = new Matrix3().getNormalMatrix(turn);
    const world = new Vector3(0, 0, 1);
    const local = world.clone().applyMatrix3(new Matrix3().setFromMatrix4(turn).invert()).normalize();
    expect(local.y).toBeCloseTo(1, 6);
    const a = draft(ball.position, normal, bvh, all(n), opts({ pull: [0, 0, 1], normalMatrix: nm.elements, ray: [local.x, local.y, local.z] }));
    const b = draft(ball.position, normal, bvh, all(n), opts());
    for (let v = 0; v < n; v++) expect(a[v]).toBeCloseTo(b[v], 3);
  });

  it('averaging the normals keeps a smooth surface as it is', () => {
    const a = draft(ball.position, normal, bvh, all(n), opts({ radius: 0.2 }));
    const b = draft(ball.position, normal, bvh, all(n), opts());
    let worst = 0;
    for (let v = 0; v < n; v++) worst = Math.max(worst, Math.abs(a[v] - b[v]));
    expect(worst).toBeLessThan(0.3);
  });

  it('a ball sitting on top of a bigger one: where they shadow each other is undercut', () => {
    const top = sphere(0.5, 24, 48);
    for (let i = 1; i < top.position.length; i += 3) top.position[i] += 1.6;
    const both = merge(sphere(1, 48, 96), top);
    const nor = new Float32Array(both.position.length);
    const split = (48 - 1) * 96 + 2;
    nor.set(radial(both.position.subarray(0, split * 3)));
    nor.set(radial(both.position.subarray(split * 3), new Vector3(0, 1.6, 0)), split * 3);
    const tree = bvhOf(both);
    const a = draft(both.position, nor, tree, all(both.position.length / 3), opts());
    // the big ball's top looks up into the small one; the small one's bottom looks down onto the big one
    expect(isUndercut(a[0])).toBe(true);
    expect(draftAngle(a[0])).toBeCloseTo(90, 3);
    expect(a[0]).toBeCloseTo(90 + UNDERCUT, 2);
    const bottomOfTop = both.position.length / 3 - 1;
    expect(isUndercut(a[bottomOfTop])).toBe(true);
    expect(draftAngle(a[bottomOfTop])).toBeCloseTo(-90, 3);
    // the big ball's underside and the small ball's top are free
    expect(isUndercut(a[split - 1])).toBe(false);
    expect(isUndercut(a[split])).toBe(false);
    // the hover read-out agrees
    const p = new Vector3().fromArray(both.position, 0);
    expect(draftAt(tree, both.position, nor, both.index, p, new Vector3().fromArray(nor, 0), opts())).toBeCloseTo(a[0], 3);
    expect(Array.from(a).every(hasValue)).toBe(true);
  });
});
