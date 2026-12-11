import { Matrix4, Object3D } from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { describe, expect, it } from 'vitest';
import { readFbx } from '../src/core/fbx/import';
import { buildScene } from '../src/core/fbx/scene';
import { cubeMesh, sceneFile, type TestScene } from './helpers/fbx-writer';

/** World matrices by model name, from our scene builder and from three.js' FBXLoader. */
function compare(scene: TestScene) {
  const bytes = sceneFile(scene);
  const ours = buildScene(readFbx(bytes));
  const group = new FBXLoader().parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '');
  group.updateMatrixWorld(true);
  const theirs = new Map<string, Matrix4>();
  group.traverse((o: Object3D) => {
    if (o.name) theirs.set(o.name, o.matrixWorld);
  });
  for (const m of ours.models) {
    const t = theirs.get(m.name);
    expect(t, m.name).toBeDefined();
    m.world.elements.forEach((v, i) => expect(v, `${m.name}[${i}]`).toBeCloseTo(t!.elements[i], 9));
  }
  return ours;
}

describe('model transforms match three.js FBXLoader', () => {
  it('translation, rotation orders, pre/post rotation, pivots and offsets', () => {
    compare({
      models: [
        {
          name: 'Parent',
          props: {
            'Lcl Translation': [1, 2, 3],
            'Lcl Rotation': [10, 20, 30],
            'Lcl Scaling': [1, 2, 3],
            RotationOrder: 2,
            PreRotation: [5, 0, -15],
            PostRotation: [0, 10, 0],
            RotationPivot: [0.5, 0, 0],
            ScalingPivot: [0, 0.2, 0],
            RotationOffset: [0.1, 0.1, 0],
            ScalingOffset: [0, 0, 0.3],
          },
          children: [
            { name: 'ChildRrSs', mesh: cubeMesh(), props: { 'Lcl Translation': [4, 0, 0], 'Lcl Rotation': [0, 45, 0], 'Lcl Scaling': [2, 1, 1] } },
            { name: 'ChildRSrs', props: { InheritType: 1, 'Lcl Translation': [0, 3, 0], 'Lcl Rotation': [30, 0, 60], 'Lcl Scaling': [1, 1, 0.5], RotationOrder: 4 } },
            {
              name: 'ChildRrs',
              props: { InheritType: 2, 'Lcl Translation': [0, 0, -2], 'Lcl Rotation': [-20, 15, 5], RotationOrder: 5 },
              children: [{ name: 'Grandchild', props: { 'Lcl Translation': [1, 1, 1], 'Lcl Rotation': [90, 0, 0] } }],
            },
          ],
        },
      ],
    });
  });

  it('every FBX rotation order', () => {
    for (let order = 0; order < 6; order++) {
      const s = compare({ models: [{ name: `R${order}`, props: { 'Lcl Rotation': [33, -47, 71], RotationOrder: order } }] });
      expect(s.models.length).toBe(1);
    }
  });
});
