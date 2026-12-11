import { BufferAttribute, BufferGeometry } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

export interface SerializedBvh {
  roots: ArrayBuffer[];
  /** triangle order of the BVH leaves (indirect BVH: the index buffer itself stays untouched) */
  indirect: Uint32Array<ArrayBuffer>;
}

/**
 * Builds an indirect BVH (triangle order kept, so material groups, the LOD proxy and wireframe indices stay valid)
 * and returns its buffers for MeshBVH.deserialize on the main thread.
 */
export function buildBvh(position: Float32Array, index: Uint32Array, onProgress?: (p: number) => void): SerializedBvh {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(position, 3));
  geometry.setIndex(new BufferAttribute(index, 1));
  const bvh = new MeshBVH(geometry, { indirect: true, verbose: false, onProgress: onProgress ?? undefined });
  const serialized = MeshBVH.serialize(bvh, { cloneBuffers: false });
  return { roots: serialized.roots as ArrayBuffer[], indirect: serialized.indirectBuffer as Uint32Array<ArrayBuffer> };
}

/** A BVH posted to a worker, rebuilt there over the same position and index arrays. */
export function deserializeBvh(position: Float32Array, index: Uint32Array, s: SerializedBvh): MeshBVH {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(position, 3));
  geometry.setIndex(new BufferAttribute(index, 1));
  return MeshBVH.deserialize({ version: 1, roots: s.roots, index: null, indirectBuffer: s.indirect } as never, geometry, { setIndex: false });
}

/** The buffers of a BVH, to post to a worker (posting copies them; nothing here is copied). */
export function serializeBvh(bvh: MeshBVH): SerializedBvh {
  const s = MeshBVH.serialize(bvh, { cloneBuffers: false });
  return { roots: s.roots as ArrayBuffer[], indirect: s.indirectBuffer as Uint32Array<ArrayBuffer> };
}
