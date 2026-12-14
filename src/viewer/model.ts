import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { NO_VALUE } from '../core/analysis/heat';
import type { SerializedBvh } from '../core/bvh';
import type { MeshData, MeshGroup } from '../core/fbx/geometry';
import type { ImportResult } from '../core/fbx/import';
import type { UnitChoice } from '../core/units';
import { MaterialSet, type Shading } from './materials';

export interface NodeInfo {
  /** index in Model.nodes; 0 is the file itself */
  id: number;
  name: string;
  label: string;
  /** FBX model type: Mesh, Null, LimbNode, Camera, Light, … ('Scene' for the file node) */
  kind: string;
  depth: number;
  parent: NodeInfo | null;
  children: NodeInfo[];
  group: THREE.Object3D;
  meshes: MeshRecord[];
  visible: boolean;
}

/** A version of a geometry's mesh with what was derived from it (its BVH sits on `geometry.boundsTree`). */
export interface MeshState {
  data: MeshData;
  geometry: THREE.BufferGeometry;
  proxy: THREE.BufferGeometry | null;
  proxyVertices: Uint32Array | null;
  edges: THREE.BufferGeometry | null;
  proxyEdges: THREE.BufferGeometry | null;
}

/** An edit (simplify, crop) of some geometries, with what they were before it. */
export interface EditStep {
  label: string;
  before: Map<GeometryEntry, MeshState>;
}

/** at most this many edits can be undone (each may hold a full mesh) */
const MAX_UNDO = 4;

/** One geometry of the file, shared by every node that draws it. Its fields are the version shown now. */
export interface GeometryEntry extends MeshState {
  index: number;
  /** the mesh as the file has it (shown again by 恢复原始) */
  readonly file: MeshState;
  /**
   * Coarse stand-in drawn while the view moves (big meshes only). It has its own compact vertex buffers: drawing a
   * few hundred thousand vertices scattered over a buffer of millions is several times slower on integrated GPUs.
   */
  proxy: THREE.BufferGeometry | null;
  /** full-mesh vertex of each proxy vertex (to carry further per-vertex data, such as heat maps, over to the proxy) */
  proxyVertices: Uint32Array | null;
  records: MeshRecord[];
}

/** A geometry drawn by one node. */
export interface MeshRecord {
  id: number;
  node: NodeInfo;
  entry: GeometryEntry;
  mesh: THREE.Mesh;
  proxy: THREE.Mesh | null;
  wire: THREE.LineSegments | null;
  proxyWire: THREE.LineSegments | null;
  /** the node's material slots: indices into ImportResult.materials (−1 = none) */
  slots: number[];
}

const WIRE_OPACITY = 0.34;
/** meshes without normals in the file are drawn faceted up to this size (bigger ones are scans or sculpts: smooth) */
const FLAT_MAX_TRIANGLES = 200_000;

/** Average edge length of a mesh, from its area per triangle (equilateral triangles). */
const edgeLength = (area: number, triangles: number) => Math.sqrt((4 * area) / Math.max(1, triangles) / Math.sqrt(3));

/** Lines fade out as edges get shorter than a few pixels: millions of sub-pixel edges would paint the model black. */
const wireOpacity = (edgePixels: number) => WIRE_OPACITY * Math.min(1, Math.max(0.06, (edgePixels - 0.7) / 4));

const KIND_LABEL: Record<string, string> = {
  Scene: '文件',
  Mesh: '网格',
  Null: '空节点',
  LimbNode: '骨骼',
  Limb: '骨骼',
  Root: '骨骼根',
  Camera: '相机',
  Light: '灯光',
  Skeleton: '骨骼',
};

export const kindLabel = (kind: string) => KIND_LABEL[kind] ?? (kind || '节点');

function makeGeometry(d: MeshData): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(d.position, 3));
  if (d.normal) g.setAttribute('normal', new THREE.BufferAttribute(d.normal, 3));
  if (d.color) g.setAttribute('color', new THREE.BufferAttribute(d.color, 4, true));
  if (d.uv) g.setAttribute('uv', new THREE.BufferAttribute(d.uv, 2));
  g.setIndex(new THREE.BufferAttribute(d.index, 1));
  for (const gr of d.groups) g.addGroup(gr.start, gr.count, gr.material);
  const o = d.origin;
  g.boundingBox = new THREE.Box3(new THREE.Vector3(d.min[0] - o[0], d.min[1] - o[1], d.min[2] - o[2]), new THREE.Vector3(d.max[0] - o[0], d.max[1] - o[1], d.max[2] - o[2]));
  g.boundingSphere = g.boundingBox.getBoundingSphere(new THREE.Sphere());
  return g;
}

/** A geometry over the same vertex buffers with another index (edge lines). */
function sharing(g: THREE.BufferGeometry, index: Uint32Array, attributes: string[]): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  for (const name of attributes) {
    const a = g.getAttribute(name);
    if (a) out.setAttribute(name, a);
  }
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.boundingBox = g.boundingBox;
  out.boundingSphere = g.boundingSphere;
  return out;
}

/** Per-vertex data of the listed vertices only. */
export function compactAttribute(src: THREE.BufferAttribute, vertices: Uint32Array): THREE.BufferAttribute {
  const k = src.itemSize;
  const from = src.array;
  const out = new (from.constructor as new (n: number) => THREE.TypedArray)(vertices.length * k);
  for (let r = 0; r < vertices.length; r++) {
    const s = vertices[r] * k;
    for (let j = 0; j < k; j++) out[r * k + j] = from[s + j];
  }
  return new THREE.BufferAttribute(out, k, src.normalized);
}

/** Per-vertex heat values into the geometry's `heat` attribute (made once, then refilled: no GPU buffer left behind). */
function writeHeat(g: THREE.BufferGeometry, values: Float32Array | null): void {
  const n = g.getAttribute('position').count;
  let attr = g.getAttribute('heat') as THREE.BufferAttribute | undefined;
  if (!attr || attr.count !== n) {
    attr = new THREE.BufferAttribute(new Float32Array(n), 1);
    g.setAttribute('heat', attr);
  }
  const a = attr.array as Float32Array;
  if (values && values.length === n) a.set(values);
  else a.fill(NO_VALUE);
  attr.needsUpdate = true;
}

/** what a heat map measures */
export type HeatKind = 'thickness' | 'deviation' | 'curvature' | 'draft';

/** Heat values for the vertices of a meshes' interaction proxy. */
export interface HeatValues {
  /** a value per vertex of the shown mesh, or null */
  full: Float32Array | null;
  /** a value per proxy vertex (taken from `full` when null) */
  proxy: Float32Array | null;
}

const newState = (data: MeshData): MeshState => ({ data, geometry: makeGeometry(data), proxy: null, proxyVertices: null, edges: null, proxyEdges: null });

/** Frees what a state uploaded to the GPU; with `all`, also its BVH (the state is gone for good). */
function releaseState(st: MeshState, all: boolean): void {
  st.geometry.dispose();
  st.proxy?.dispose();
  st.edges?.dispose();
  st.proxyEdges?.dispose();
  if (all) st.geometry.boundsTree = undefined;
}

export class Model {
  /**
   * Everything the file draws. Its matrix is the user's placement (centre, rotate, mirror, scale): only matrices,
   * because a mirror after a rotation is no position / rotation / scale triple.
   */
  readonly root = new THREE.Group();
  /** selection box and other helpers that follow the model */
  readonly helpers = new THREE.Group();
  readonly nodes: NodeInfo[] = [];
  readonly tree: NodeInfo;
  readonly geometries: GeometryEntry[];
  readonly records: MeshRecord[] = [];
  readonly materials: MaterialSet;
  readonly wireMaterial = new THREE.LineBasicMaterial({ color: 0x1d2330, transparent: true, opacity: WIRE_OPACITY, depthWrite: false });
  readonly proxyWireMaterial = this.wireMaterial.clone();
  /** how long the parse took (worker) and the whole load (ms) */
  loadMs = 0;
  unit: UnitChoice;
  selected: NodeInfo | null = null;
  shading: Shading = 'original';
  xray = false;
  wireframe = false;
  /** edits that can be undone, oldest first */
  readonly history: EditStep[] = [];
  /** a heat map is shown (thickness, deviation, curvature, draft angle) */
  heatOn = false;
  /** the heat map has values on the proxies only (a quick result): they are drawn at rest too */
  heatProxyOnly = false;
  heatKind: HeatKind | null = null;
  private lowRes = false;
  private readonly selectionBox = new THREE.Box3Helper(new THREE.Box3(), 0x2f6fec);

  constructor(
    readonly result: ImportResult,
    readonly fileName: string,
    readonly fileSize: number,
    unit: UnitChoice,
    textureFiles: Map<string, Blob> = new Map(),
  ) {
    this.unit = unit;
    this.root.name = fileName;
    this.root.matrixAutoUpdate = false;
    this.materials = new MaterialSet(result, textureFiles);
    this.geometries = result.meshes.map((data, index) => {
      const file = newState(data);
      return { index, file, ...file, records: [] };
    });

    this.tree = { id: 0, name: fileName, label: fileName, kind: 'Scene', depth: 0, parent: null, children: [], group: this.root, meshes: [], visible: true };
    this.nodes.push(this.tree);
    // FBX node i becomes Model.nodes[i + 1]
    for (const n of result.nodes) {
      const group = new THREE.Group();
      group.name = n.name;
      group.matrixAutoUpdate = false;
      group.matrix.fromArray(n.matrix);
      group.visible = n.visible;
      const info: NodeInfo = { id: this.nodes.length, name: n.name, label: n.name || `未命名${kindLabel(n.kind)}`, kind: n.kind, depth: 0, parent: null, children: [], group, meshes: [], visible: n.visible };
      this.nodes.push(info);
    }
    result.nodes.forEach((n, i) => {
      const info = this.nodes[i + 1];
      const parent = n.parent >= 0 ? this.nodes[n.parent + 1] : this.tree;
      info.parent = parent;
      parent.children.push(info);
      parent.group.add(info.group);
      for (const mi of n.meshes) this.addRecord(info, this.geometries[mi], n.materials);
    });
    const setDepth = (n: NodeInfo, d: number) => {
      n.depth = d;
      n.children.forEach((c) => setDepth(c, d + 1));
    };
    setDepth(this.tree, 0);
    this.selectionBox.visible = false;
    this.helpers.add(this.selectionBox);
    this.applyMaterials();
    this.root.updateMatrixWorld(true);
  }

  private addRecord(node: NodeInfo, entry: GeometryEntry, slots: number[]): void {
    const mesh = new THREE.Mesh(entry.geometry);
    mesh.name = entry.data.name;
    mesh.position.fromArray(entry.data.origin);
    node.group.add(mesh);
    const rec: MeshRecord = { id: this.records.length, node, entry, mesh, proxy: null, wire: null, proxyWire: null, slots };
    mesh.userData.record = rec;
    node.meshes.push(rec);
    entry.records.push(rec);
    this.records.push(rec);
  }

  // ---------------------------------------------------------------------------
  // derived data arriving from background tasks
  // ---------------------------------------------------------------------------

  /**
   * `index` and `edges` refer to the full mesh's vertices; the proxy gets compact copies of the vertices it uses.
   * Results for a mesh that is no longer shown (`geometry` replaced by an edit) are dropped: false.
   */
  setProxy(entry: GeometryEntry, geometry: THREE.BufferGeometry, index: Uint32Array, groups: MeshGroup[], edges: Uint32Array): boolean {
    if (entry.geometry !== geometry) return false;
    const g = entry.geometry;
    const n = g.getAttribute('position').count;
    const remap = new Int32Array(n).fill(-1);
    const used: number[] = [];
    const local = new Uint32Array(index.length);
    for (let i = 0; i < index.length; i++) {
      const v = index[i];
      let r = remap[v];
      if (r < 0) {
        r = remap[v] = used.length;
        used.push(v);
      }
      local[i] = r;
    }
    const localEdges = new Uint32Array(edges.length);
    for (let i = 0; i < edges.length; i++) localEdges[i] = Math.max(0, remap[edges[i]]);
    const vertices = Uint32Array.from(used);
    const proxy = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'color', 'uv']) {
      const a = g.getAttribute(name) as THREE.BufferAttribute | undefined;
      if (a) proxy.setAttribute(name, compactAttribute(a, vertices));
    }
    proxy.setIndex(new THREE.BufferAttribute(local, 1));
    for (const gr of groups) proxy.addGroup(gr.start, gr.count, gr.material);
    proxy.boundingBox = g.boundingBox;
    proxy.boundingSphere = g.boundingSphere;
    entry.proxy = proxy;
    entry.proxyVertices = vertices;
    entry.proxyEdges = sharing(proxy, localEdges, ['position']);
    this.saveState(entry);
    this.attach(entry);
    return true;
  }

  setEdges(entry: GeometryEntry, geometry: THREE.BufferGeometry, pairs: Uint32Array): boolean {
    if (entry.geometry !== geometry) return false;
    entry.edges = sharing(entry.geometry, pairs, ['position']);
    this.saveState(entry);
    this.attach(entry);
    return true;
  }

  setBvh(entry: GeometryEntry, geometry: THREE.BufferGeometry, bvh: SerializedBvh): boolean {
    if (entry.geometry !== geometry) return false;
    geometry.boundsTree = MeshBVH.deserialize({ version: 1, roots: bvh.roots, index: null, indirectBuffer: bvh.indirect } as never, geometry, { setIndex: false });
    return true;
  }

  /** The derived data lives on the entry while shown; the state objects (file, history) must see it too. */
  private saveState(entry: GeometryEntry): void {
    for (const st of this.statesOf(entry)) {
      if (st.geometry !== entry.geometry) continue;
      st.proxy = entry.proxy;
      st.proxyVertices = entry.proxyVertices;
      st.edges = entry.edges;
      st.proxyEdges = entry.proxyEdges;
    }
  }

  private statesOf(entry: GeometryEntry): MeshState[] {
    const out = [entry.file];
    for (const step of this.history) {
      const st = step.before.get(entry);
      if (st) out.push(st);
    }
    return out;
  }

  /** (Re)creates the meshes and lines of every node drawing `entry`, for the version it shows now. */
  private attach(entry: GeometryEntry): void {
    for (const rec of entry.records) {
      for (const o of [rec.proxy, rec.wire, rec.proxyWire]) o?.removeFromParent();
      rec.mesh.geometry = entry.geometry;
      rec.mesh.position.fromArray(entry.data.origin);
      rec.mesh.updateMatrix();
      const place = <T extends THREE.Object3D>(o: T): T => {
        o.position.copy(rec.mesh.position);
        rec.node.group.add(o);
        return o;
      };
      rec.proxy = entry.proxy ? place(new THREE.Mesh(entry.proxy, rec.mesh.material)) : null;
      rec.proxyWire = entry.proxyEdges ? place(new THREE.LineSegments(entry.proxyEdges, this.proxyWireMaterial)) : null;
      rec.wire = entry.edges ? place(new THREE.LineSegments(entry.edges, this.wireMaterial)) : null;
    }
    this.applyMaterials();
    this.applyLod();
  }

  private show(entry: GeometryEntry, st: MeshState): void {
    if (entry.geometry !== st.geometry) releaseState(entry, false);
    // other meshes: their heat values are gone
    this.heatOn = false;
    this.heatProxyOnly = false;
    this.heatKind = null;
    Object.assign(entry, { data: st.data, geometry: st.geometry, proxy: st.proxy, proxyVertices: st.proxyVertices, edges: st.edges, proxyEdges: st.proxyEdges });
    this.attach(entry);
  }

  // ---------------------------------------------------------------------------
  // edits (simplify, crop) and placement
  // ---------------------------------------------------------------------------

  /** Shows edited meshes; the versions they replace are kept for 撤销 (up to MAX_UNDO edits). */
  applyEdit(label: string, changes: Map<GeometryEntry, MeshData>): void {
    const before = new Map<GeometryEntry, MeshState>();
    for (const [entry, data] of changes) {
      before.set(entry, { data: entry.data, geometry: entry.geometry, proxy: entry.proxy, proxyVertices: entry.proxyVertices, edges: entry.edges, proxyEdges: entry.proxyEdges });
      this.show(entry, newState(data));
    }
    this.history.push({ label, before });
    while (this.history.length > MAX_UNDO) {
      const dropped = this.history.shift()!;
      for (const [entry, st] of dropped.before) if (!this.inUse(entry, st)) releaseState(st, true);
    }
    this.root.updateMatrixWorld(true);
    this.updateSelectionBox();
  }

  /** Back to the meshes before the last edit; its label, or null when there was none. */
  undo(): string | null {
    const step = this.history.pop();
    if (!step) return null;
    for (const [entry, st] of step.before) {
      const current: MeshState = { ...entry };
      this.show(entry, st);
      if (!this.inUse(entry, current)) releaseState(current, true);
    }
    this.updateSelectionBox();
    return step.label;
  }

  /** The file's own meshes again; the undo history is dropped. */
  restoreFile(): void {
    for (const entry of this.geometries) {
      const current: MeshState = { ...entry };
      if (entry.geometry !== entry.file.geometry) this.show(entry, entry.file);
      for (const step of this.history) {
        const st = step.before.get(entry);
        if (st && st.geometry !== entry.file.geometry) releaseState(st, true);
      }
      if (current.geometry !== entry.file.geometry) releaseState(current, true);
    }
    this.history.length = 0;
    this.updateSelectionBox();
  }

  /** Some mesh shows an edit. */
  get edited(): boolean {
    return this.geometries.some((e) => e.geometry !== e.file.geometry);
  }

  private inUse(entry: GeometryEntry, st: MeshState): boolean {
    if (st.geometry === entry.geometry || st.geometry === entry.file.geometry) return true;
    return this.history.some((h) => h.before.get(entry)?.geometry === st.geometry);
  }

  /** Applies `m` (in world space) after the current placement. */
  transform(m: THREE.Matrix4): void {
    this.root.matrix.premultiply(m);
    this.placementChanged();
  }

  resetTransform(): void {
    this.root.matrix.identity();
    this.placementChanged();
  }

  get transformed(): boolean {
    return !this.root.matrix.equals(new THREE.Matrix4());
  }

  private placementChanged(): void {
    this.root.matrixWorldNeedsUpdate = true;
    this.root.updateMatrixWorld(true);
    this.updateSelectionBox();
  }

  /** Vertex and triangle totals of what is shown now (instanced geometry counted per use). */
  get totals(): { vertices: number; triangles: number } {
    let vertices = 0;
    let triangles = 0;
    for (const r of this.records) {
      vertices += r.entry.data.stats.vertices;
      triangles += r.entry.data.stats.triangles;
    }
    return { vertices, triangles };
  }

  /** Every mesh can be picked (empty ones, left by a crop, need nothing). */
  get bvhReady(): boolean {
    return this.geometries.every((e) => !!e.geometry.boundsTree || !e.data.index.length);
  }

  /** geometries still without full-resolution wireframe edges */
  missingEdges(): GeometryEntry[] {
    return this.geometries.filter((e) => !e.edges);
  }

  // ---------------------------------------------------------------------------
  // heat maps
  // ---------------------------------------------------------------------------

  /**
   * Colours the meshes by per-vertex values (heatmap.ts sets the scale). Geometries missing from `values` show grey.
   * `proxyOnly`: the values are on the proxies only, which are then drawn at rest as well.
   */
  setHeat(values: Map<GeometryEntry, HeatValues>, proxyOnly: boolean, kind: HeatKind): void {
    for (const entry of this.geometries) {
      const v = values.get(entry);
      if (!proxyOnly || !entry.proxy) writeHeat(entry.geometry, v?.full ?? null);
      if (entry.proxy) {
        let p = v?.proxy ?? null;
        if (!p && v?.full && entry.proxyVertices) {
          p = new Float32Array(entry.proxyVertices.length);
          for (let i = 0; i < p.length; i++) p[i] = v.full[entry.proxyVertices[i]];
        }
        writeHeat(entry.proxy, p);
      }
    }
    this.heatOn = true;
    this.heatProxyOnly = proxyOnly;
    this.heatKind = kind;
    this.applyMaterials();
    this.applyLod();
  }

  clearHeat(): void {
    if (!this.heatOn) return;
    this.heatOn = false;
    this.heatProxyOnly = false;
    this.heatKind = null;
    this.applyMaterials();
    this.applyLod();
  }

  // ---------------------------------------------------------------------------
  // display
  // ---------------------------------------------------------------------------

  private applyMaterials(): void {
    for (const rec of this.records) {
      const d = rec.entry.data;
      const groupMaterials = d.groups.map((g) => g.material);
      const flat = !d.fileNormals && d.stats.triangles <= FLAT_MAX_TRIANGLES;
      const m = this.heatOn ? this.materials.heatMaterial(this.xray, flat) : this.materials.forMesh(this.shading, this.xray, rec.slots, !!d.color, groupMaterials, flat);
      rec.mesh.material = m;
      if (rec.proxy) rec.proxy.material = m;
    }
  }

  setShading(s: Shading): void {
    this.shading = s;
    this.applyMaterials();
  }

  setXray(on: boolean): void {
    this.xray = on;
    this.applyMaterials();
  }

  setWireframe(on: boolean): void {
    this.wireframe = on;
    this.applyLod();
  }

  /** Draw the proxies instead of the full meshes (while the view moves). */
  setLowRes(on: boolean): void {
    if (on === this.lowRes) return;
    this.lowRes = on;
    this.applyLod();
  }

  private applyLod(): void {
    for (const rec of this.records) {
      const low = (this.lowRes || this.heatProxyOnly) && !!rec.proxy;
      rec.mesh.visible = !low;
      if (rec.proxy) rec.proxy.visible = low;
      // while moving, the proxy's own edges; at rest the full edges once computed (else the proxy's meanwhile)
      const lowWire = this.wireframe && !!rec.proxyWire && (low || !rec.wire);
      if (rec.proxyWire) rec.proxyWire.visible = lowWire;
      if (rec.wire) rec.wire.visible = this.wireframe && !lowWire && !low;
    }
  }

  /** Fades the wireframes by how long their edges are on screen (`worldPerPixel` at the orbit target). */
  updateWireOpacity(worldPerPixel: number): void {
    if (!this.wireframe) return;
    let area = 0;
    let full = 0;
    let proxy = 0;
    for (const e of this.geometries) {
      area += e.data.area;
      full += e.data.stats.triangles;
      proxy += e.proxy ? e.proxy.index!.count / 3 : e.data.stats.triangles;
    }
    const scale = this.root.matrixWorld.getMaxScaleOnAxis() || 1;
    const px = (tris: number) => (edgeLength(area, tris) * scale) / Math.max(1e-12, worldPerPixel);
    this.wireMaterial.opacity = wireOpacity(px(full));
    this.proxyWireMaterial.opacity = wireOpacity(px(proxy));
  }

  get hasProxy(): boolean {
    return this.records.some((r) => r.proxy);
  }

  // ---------------------------------------------------------------------------
  // visibility, selection, bounds
  // ---------------------------------------------------------------------------

  /** The node and all its ancestors are visible. */
  isShown(node: NodeInfo): boolean {
    for (let n: NodeInfo | null = node; n; n = n.parent) if (!n.visible) return false;
    return true;
  }

  isUnder(node: NodeInfo, ancestor: NodeInfo): boolean {
    for (let n: NodeInfo | null = node; n; n = n.parent) if (n === ancestor) return true;
    return false;
  }

  setVisible(node: NodeInfo, visible: boolean): void {
    node.visible = visible;
    node.group.visible = visible;
    // showing a node inside a hidden branch shows the branch too
    if (visible) for (let p = node.parent; p; p = p.parent) if (!p.visible) this.setVisible(p, true);
    this.updateSelectionBox();
  }

  /** Show only `node` (and what it contains). */
  isolate(node: NodeInfo): void {
    for (const n of this.nodes) {
      const keep = this.isUnder(node, n) || this.isUnder(n, node);
      n.visible = keep;
      n.group.visible = keep;
    }
    this.updateSelectionBox();
  }

  showAll(): void {
    for (const n of this.nodes) {
      n.visible = true;
      n.group.visible = true;
    }
    this.updateSelectionBox();
  }

  setSelected(node: NodeInfo | null): void {
    this.selected = node;
    this.updateSelectionBox();
  }

  private updateSelectionBox(): void {
    const n = this.selected;
    const box = n && n !== this.tree ? this.boxOf(n, true) : null;
    this.selectionBox.visible = !!box && !box.isEmpty();
    if (box && !box.isEmpty()) this.selectionBox.box.copy(box);
  }

  /** Meshes under `node`, optionally only those shown. */
  recordsUnder(node: NodeInfo, shownOnly: boolean): MeshRecord[] {
    const out: MeshRecord[] = [];
    const walk = (n: NodeInfo) => {
      if (shownOnly && !n.visible) return;
      out.push(...n.meshes);
      n.children.forEach(walk);
    };
    if (!shownOnly || this.isShown(node)) walk(node);
    return out;
  }

  /** World bounds of the meshes under `node`. */
  boxOf(node: NodeInfo, shownOnly: boolean): THREE.Box3 {
    this.root.updateMatrixWorld(true);
    const box = new THREE.Box3();
    const b = new THREE.Box3();
    for (const rec of this.recordsUnder(node, shownOnly)) box.union(b.copy(rec.entry.geometry.boundingBox!).applyMatrix4(rec.mesh.matrixWorld));
    return box;
  }

  /** Meshes that can be picked: shown, with a BVH. */
  pickable(): THREE.Mesh[] {
    return this.recordsUnder(this.tree, true)
      .filter((r) => r.entry.geometry.boundsTree)
      .map((r) => r.mesh);
  }

  /** Vertex / triangle totals under a node (instanced geometry counted per use). */
  countsOf(node: NodeInfo): { meshes: number; vertices: number; triangles: number; area: number } {
    let vertices = 0;
    let triangles = 0;
    let area = 0;
    const recs = this.recordsUnder(node, false);
    const s = new THREE.Vector3();
    for (const r of recs) {
      vertices += r.entry.data.stats.vertices;
      triangles += r.entry.data.stats.triangles;
      r.mesh.updateWorldMatrix(true, false);
      s.setFromMatrixScale(r.mesh.matrixWorld);
      area += r.entry.data.area * Math.pow(Math.abs(s.x * s.y * s.z), 2 / 3);
    }
    return { meshes: recs.length, vertices, triangles, area };
  }

  /** Mesh nodes under `node` (for the tree badges). */
  meshCount(node: NodeInfo): number {
    let n = node.meshes.length;
    for (const c of node.children) n += this.meshCount(c);
    return n;
  }

  /** Millimetres per world unit. */
  get mm(): number {
    return this.unit.mmPerUnit;
  }

  dispose(): void {
    for (const e of this.geometries) for (const st of [e, ...this.statesOf(e)]) releaseState(st, true);
    this.materials.dispose();
    this.wireMaterial.dispose();
    this.proxyWireMaterial.dispose();
    this.selectionBox.dispose();
    this.root.removeFromParent();
    this.helpers.removeFromParent();
  }
}
