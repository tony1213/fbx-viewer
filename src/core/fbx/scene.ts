import { Matrix4, Quaternion, Vector3 } from 'three';
import { geometricMatrix, localMatrix, type TransformData } from './transform';
import {
  FbxError,
  childNode,
  isRaw,
  leaf,
  properties,
  propNumber,
  propString,
  propVector,
  str,
  topNode,
  type FbxDocument,
  type FbxNode,
  type FbxValue,
} from './types';

export interface FbxObject {
  id: string;
  /** node name: Geometry, Model, Material, Texture, Video, Deformer, NodeAttribute, AnimationCurve, … */
  type: string;
  /** Mesh, Shape, LimbNode, Null, Camera, Light, Skin, Cluster, BlendShape, BlendShapeChannel, … */
  subtype: string;
  name: string;
  node: FbxNode;
}

export interface Link {
  id: string;
  /** property name of OP connections (e.g. a texture's "DiffuseColor" slot), '' for OO */
  prop: string;
}

export interface GlobalInfo {
  /** 0 = X, 1 = Y, 2 = Z */
  upAxis: number;
  upAxisSign: number;
  frontAxis: number;
  frontAxisSign: number;
  coordAxis: number;
  coordAxisSign: number;
  /** centimetres per file unit */
  unitScaleFactor: number;
  originalUnitScaleFactor: number;
  defaultCamera: string;
}

export interface SceneModel {
  id: string;
  name: string;
  subtype: string;
  parent: SceneModel | null;
  children: SceneModel[];
  /** transform relative to the parent, and to the scene root */
  local: Matrix4;
  world: Matrix4;
  /** geometric transform (geometry only, not inherited) */
  geometric: Matrix4 | null;
  /** connected Geometry objects that are meshes */
  geometryIds: string[];
  /** connected materials in connection order: polygon material indices refer to this order */
  materialIds: string[];
  visible: boolean;
}

export interface FbxScene {
  doc: FbxDocument;
  objects: Map<string, FbxObject>;
  childrenOf: Map<string, Link[]>;
  parentsOf: Map<string, Link[]>;
  global: GlobalInfo;
  /** writer of the file, e.g. "FBX SDK/FBX Plugins version 2020.3.2" */
  creator: string;
  /** authoring application when known, e.g. "ZBrush", "Blender", "Maya 2022" */
  application: string;
  roots: SceneModel[];
  /** all models in depth-first order */
  models: SceneModel[];
  /** object counts by "Type/Subtype" */
  counts: Map<string, number>;
  hasSkin: boolean;
  hasBlendShapes: boolean;
  hasAnimation: boolean;
}

/** Object names are "Name\x00\x01Class" in binary files and "Class::Name" in ASCII files. */
export function objectName(raw: string): string {
  const i = raw.indexOf('\x00\x01');
  if (i >= 0) return raw.slice(0, i);
  const j = raw.indexOf('::');
  if (j >= 0) return raw.slice(j + 2);
  return raw;
}

const idOf = (v: FbxValue | undefined) => (typeof v === 'bigint' || typeof v === 'number' ? String(v) : str(v));

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function readGlobal(doc: FbxDocument): GlobalInfo {
  const props = properties(topNode(doc, 'GlobalSettings'));
  const unit = propNumber(props, 'UnitScaleFactor', 1);
  return {
    upAxis: propNumber(props, 'UpAxis', 1),
    upAxisSign: propNumber(props, 'UpAxisSign', 1),
    frontAxis: propNumber(props, 'FrontAxis', 2),
    frontAxisSign: propNumber(props, 'FrontAxisSign', 1),
    coordAxis: propNumber(props, 'CoordAxis', 0),
    coordAxisSign: propNumber(props, 'CoordAxisSign', 1),
    unitScaleFactor: unit > 0 ? unit : 1,
    originalUnitScaleFactor: propNumber(props, 'OriginalUnitScaleFactor', unit),
    defaultCamera: propString(props, 'DefaultCamera'),
  };
}

function readCreator(doc: FbxDocument, objects: Map<string, FbxObject>, global: GlobalInfo): { creator: string; application: string } {
  const header = topNode(doc, 'FBXHeaderExtension');
  const creator = str(leaf(header, 'Creator')) || str(topNode(doc, 'Creator')?.props[0]);
  const info = properties(childNode(header, 'SceneInfo'));
  let application = [propString(info, 'Original|ApplicationName'), propString(info, 'Original|ApplicationVersion')].filter(Boolean).join(' ');
  if (!application) application = [propString(info, 'LastSaved|ApplicationName'), propString(info, 'LastSaved|ApplicationVersion')].filter(Boolean).join(' ');
  if (!application) {
    const zbrush = global.defaultCamera === 'ZBrushCamera' || [...objects.values()].some((o) => o.name === 'ZBrushCamera');
    if (zbrush) application = 'ZBrush';
    else if (/blender/i.test(creator)) application = 'Blender';
  }
  return { creator, application };
}

const vec = (v: [number, number, number] | null) => v ?? undefined;

function transformOf(props: Map<string, FbxValue[]>): TransformData {
  return {
    inheritType: props.has('InheritType') ? propNumber(props, 'InheritType', 0) : undefined,
    rotationOrder: props.has('RotationOrder') ? propNumber(props, 'RotationOrder', 0) : undefined,
    translation: vec(propVector(props, 'Lcl Translation')),
    preRotation: vec(propVector(props, 'PreRotation')),
    rotation: vec(propVector(props, 'Lcl Rotation')),
    postRotation: vec(propVector(props, 'PostRotation')),
    scale: vec(propVector(props, 'Lcl Scaling')),
    scalingOffset: vec(propVector(props, 'ScalingOffset')),
    scalingPivot: vec(propVector(props, 'ScalingPivot')),
    rotationOffset: vec(propVector(props, 'RotationOffset')),
    rotationPivot: vec(propVector(props, 'RotationPivot')),
  };
}

/** Like FBXLoader, which applies each local matrix to an Object3D: decomposing drops any shear. */
function withoutShear(m: Matrix4): Matrix4 {
  const p = new Vector3();
  const q = new Quaternion();
  const s = new Vector3();
  m.decompose(p, q, s);
  return m.compose(p, q, s);
}

/** Objects, connections and the model hierarchy of an FBX 7 document. */
export function buildScene(doc: FbxDocument): FbxScene {
  if (doc.version && doc.version < 7000) {
    throw new FbxError(`这是 FBX ${(doc.version / 1000).toFixed(1)} 格式的文件，版本太旧，暂不支持。请在建模软件中用 FBX 2011（7.1）或更新的格式重新导出。`);
  }
  const objects = new Map<string, FbxObject>();
  const counts = new Map<string, number>();
  for (const node of topNode(doc, 'Objects')?.children ?? []) {
    const id = idOf(node.props[0]);
    if (!id) continue;
    const obj: FbxObject = { id, type: node.name, subtype: str(node.props[2]), name: objectName(str(node.props[1])), node };
    objects.set(id, obj);
    const key = `${obj.type}/${obj.subtype}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const childrenOf = new Map<string, Link[]>();
  const parentsOf = new Map<string, Link[]>();
  for (const c of topNode(doc, 'Connections')?.children ?? []) {
    if (c.name !== 'C' && c.name !== 'Connect') continue;
    const child = idOf(c.props[1]);
    const parent = idOf(c.props[2]);
    const prop = str(c.props[3]);
    push(childrenOf, parent, { id: child, prop });
    push(parentsOf, child, { id: parent, prop });
  }

  const global = readGlobal(doc);
  const { creator, application } = readCreator(doc, objects, global);

  // model hierarchy
  const modelMap = new Map<string, SceneModel>();
  for (const obj of objects.values()) {
    if (obj.type !== 'Model') continue;
    const props = properties(obj.node);
    const geometryIds: string[] = [];
    const materialIds: string[] = [];
    for (const link of childrenOf.get(obj.id) ?? []) {
      const child = objects.get(link.id);
      if (child?.type === 'Geometry' && child.subtype === 'Mesh') geometryIds.push(child.id);
      else if (child?.type === 'Material') materialIds.push(child.id);
    }
    const geometric = geometricMatrix(
      propVector(props, 'GeometricTranslation'),
      propVector(props, 'GeometricRotation'),
      propVector(props, 'GeometricScaling'),
      props.has('RotationOrder') ? propNumber(props, 'RotationOrder', 0) : undefined,
    );
    const show = propNumber(props, 'Show', 1);
    const visibility = propNumber(props, 'Visibility', 1);
    modelMap.set(obj.id, {
      id: obj.id,
      name: obj.name,
      subtype: obj.subtype,
      parent: null,
      children: [],
      local: new Matrix4(),
      world: new Matrix4(),
      geometric,
      geometryIds,
      materialIds,
      visible: show !== 0 && visibility !== 0,
    });
  }
  const roots: SceneModel[] = [];
  for (const m of modelMap.values()) {
    const parentLink = (parentsOf.get(m.id) ?? []).find((l) => modelMap.has(l.id) && l.id !== m.id);
    const parent = parentLink ? modelMap.get(parentLink.id)! : null;
    m.parent = parent;
    if (parent) parent.children.push(m);
    else roots.push(m);
  }
  // break accidental cycles: a model reachable from no root becomes a root
  const models: SceneModel[] = [];
  const seen = new Set<SceneModel>();
  const visit = (m: SceneModel) => {
    if (seen.has(m)) return;
    seen.add(m);
    models.push(m);
    const props = properties(objects.get(m.id)!.node);
    const parent = m.parent;
    m.local = withoutShear(localMatrix(transformOf(props), parent?.local, parent?.world));
    m.world = parent ? parent.world.clone().multiply(m.local) : m.local.clone();
    for (const c of m.children) visit(c);
  };
  for (const r of roots) visit(r);
  for (const m of modelMap.values()) {
    if (!seen.has(m)) {
      m.parent?.children.splice(m.parent.children.indexOf(m), 1);
      m.parent = null;
      roots.push(m);
      visit(m);
    }
  }

  const has = (type: string, subtype: string) => (counts.get(`${type}/${subtype}`) ?? 0) > 0;
  return {
    doc,
    objects,
    childrenOf,
    parentsOf,
    global,
    creator,
    application,
    roots,
    models,
    counts,
    hasSkin: has('Deformer', 'Skin'),
    hasBlendShapes: has('Deformer', 'BlendShape') || has('Geometry', 'Shape'),
    hasAnimation: [...counts.keys()].some((k) => k.startsWith('AnimationCurve/') && (counts.get(k) ?? 0) > 0),
  };
}

export function countOf(scene: FbxScene, type: string, subtype?: string): number {
  if (subtype !== undefined) return scene.counts.get(`${type}/${subtype}`) ?? 0;
  let n = 0;
  for (const [k, v] of scene.counts) if (k.startsWith(`${type}/`)) n += v;
  return n;
}

// ---------------------------------------------------------------------------
// materials and textures
// ---------------------------------------------------------------------------

export type MapSlot = 'map' | 'normalMap' | 'bumpMap' | 'emissiveMap' | 'alphaMap' | 'specularMap';

export interface MaterialData {
  id: string;
  name: string;
  /** "phong", "lambert", … */
  shading: string;
  /** sRGB */
  color: [number, number, number];
  emissive: [number, number, number];
  emissiveIntensity: number;
  opacity: number;
  shininess: number;
  /** slot → index into the textures array */
  maps: Partial<Record<MapSlot, number>>;
}

export interface TextureData {
  id: string;
  name: string;
  /** the path stored in the file (often absolute on the author's machine) */
  fileName: string;
  relativeFileName: string;
  /** embedded image bytes, copied out of the file; null when the image is an external file */
  content: Uint8Array<ArrayBuffer> | null;
  wrapU: number;
  wrapV: number;
  translation: [number, number];
  scale: [number, number];
}

const SLOT_OF: Record<string, MapSlot> = {
  DiffuseColor: 'map',
  'Maya|TEX_color_map': 'map',
  'Maya|baseColor': 'map',
  NormalMap: 'normalMap',
  'Maya|TEX_normal_map': 'normalMap',
  'Maya|normalCamera': 'normalMap',
  Bump: 'bumpMap',
  EmissiveColor: 'emissiveMap',
  TransparentColor: 'alphaMap',
  TransparencyFactor: 'alphaMap',
  SpecularColor: 'specularMap',
};

function rgb(props: Map<string, FbxValue[]>, names: string[], fallback: [number, number, number]): [number, number, number] {
  for (const n of names) {
    const v = propVector(props, n);
    if (v) return v;
  }
  return fallback;
}

const base64Bytes = (s: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(s.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

function videoContent(video: FbxObject): Uint8Array<ArrayBuffer> | null {
  const content = childNode(video.node, 'Content');
  if (!content) return null;
  for (const v of content.props) {
    if (isRaw(v) && v.bytes.length) return v.bytes.slice();
  }
  // ASCII: base64, possibly split into several strings
  const text = content.props.filter((v): v is string => typeof v === 'string').join('');
  if (!text) return null;
  try {
    return base64Bytes(text);
  } catch {
    return null;
  }
}

/** Materials and textures used by the scene's meshes, in a form the main thread turns into three.js objects. */
export function readMaterials(scene: FbxScene): { materials: MaterialData[]; textures: TextureData[]; materialIndex: Map<string, number> } {
  const materials: MaterialData[] = [];
  const textures: TextureData[] = [];
  const materialIndex = new Map<string, number>();
  const textureIndex = new Map<string, number>();

  const texture = (id: string): number | undefined => {
    if (textureIndex.has(id)) return textureIndex.get(id);
    const obj = scene.objects.get(id);
    if (!obj || obj.type !== 'Texture') return undefined;
    const props = properties(obj.node);
    let content: Uint8Array<ArrayBuffer> | null = null;
    let fileName = str(leaf(obj.node, 'FileName'));
    let relativeFileName = str(leaf(obj.node, 'RelativeFilename'));
    for (const link of scene.childrenOf.get(id) ?? []) {
      const video = scene.objects.get(link.id);
      if (video?.type !== 'Video') continue;
      content = videoContent(video);
      fileName ||= str(leaf(video.node, 'Filename'));
      relativeFileName ||= str(leaf(video.node, 'RelativeFilename'));
      if (content) break;
    }
    const t = propVector(props, 'Translation');
    const s = propVector(props, 'Scaling');
    const index = textures.length;
    textures.push({
      id,
      name: obj.name,
      fileName,
      relativeFileName,
      content,
      wrapU: propNumber(props, 'WrapModeU', 0),
      wrapV: propNumber(props, 'WrapModeV', 0),
      translation: t ? [t[0], t[1]] : [0, 0],
      scale: s ? [s[0], s[1]] : [1, 1],
    });
    textureIndex.set(id, index);
    return index;
  };

  for (const m of scene.models) {
    for (const id of m.materialIds) {
      if (materialIndex.has(id)) continue;
      const obj = scene.objects.get(id)!;
      const props = properties(obj.node);
      // like FBXLoader, only Opacity counts: exporters disagree on what TransparencyFactor means
      const opacity = propNumber(props, 'Opacity', 1);
      const mat: MaterialData = {
        id,
        name: obj.name,
        shading: str(leaf(obj.node, 'ShadingModel')).toLowerCase(),
        color: rgb(props, ['DiffuseColor', 'Diffuse'], [0.8, 0.8, 0.8]),
        emissive: rgb(props, ['EmissiveColor', 'Emissive'], [0, 0, 0]),
        emissiveIntensity: propNumber(props, 'EmissiveFactor', 1),
        opacity: Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 1)),
        shininess: propNumber(props, 'Shininess', propNumber(props, 'ShininessExponent', 20)),
        maps: {},
      };
      for (const link of scene.childrenOf.get(id) ?? []) {
        const slot = SLOT_OF[link.prop];
        if (!slot || mat.maps[slot] !== undefined) continue;
        const t = texture(link.id);
        if (t !== undefined) mat.maps[slot] = t;
      }
      materialIndex.set(id, materials.length);
      materials.push(mat);
    }
  }
  return { materials, textures, materialIndex };
}

/** What the static viewer leaves out (shown as a notice). */
export function unsupportedFeatures(scene: FbxScene): string[] {
  const out: string[] = [];
  if (scene.hasSkin) out.push('骨骼蒙皮');
  if (scene.hasBlendShapes) out.push('BlendShape 表情');
  if (scene.hasAnimation) out.push('动画');
  return out;
}

