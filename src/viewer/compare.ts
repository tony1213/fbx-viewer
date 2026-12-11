import { fbxMesh, readMeshFile, type CompareSource } from '../core/compare-file';
import { guessUnit, MM_PER, type NamedUnit } from '../core/units';
import type { ModelLoader } from '../loader';
import { savedUnit } from '../settings';

export { COMPARE_ACCEPT, type CompareSource } from '../core/compare-file';

/** Reads another version of the model: FBX files in a loader worker, the others on the spot. */
export async function readCompareFile(file: File, loader: ModelLoader): Promise<CompareSource> {
  if (!/\.fbx$/i.test(file.name)) return readMeshFile(file.name, file);
  const r = await loader.load(file, () => {});
  const mesh = { name: file.name, format: 'FBX', ...fbxMesh(r) };
  const saved = savedUnit(file.name, file.size);
  if (saved) return { ...mesh, unit: saved, unitSource: 'saved' };
  const unit = guessUnit(r.global, r.application);
  const named = (Object.keys(MM_PER) as NamedUnit[]).find((u) => Math.abs(MM_PER[u] - unit.mmPerUnit) < 1e-9) ?? 'mm';
  return { ...mesh, unit: named, unitSource: unit.source === 'zbrush' ? 'zbrush' : 'fbx' };
}
