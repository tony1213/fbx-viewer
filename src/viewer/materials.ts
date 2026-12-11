import * as THREE from 'three';
import type { ImportResult } from '../core/fbx/import';
import type { MapSlot, MaterialData, TextureData } from '../core/fbx/scene';
import { patchHeat } from './heatmap';

export type Shading = 'original' | 'clay' | 'matcap-clay' | 'matcap-wax' | 'matcap-porcelain' | 'normal';

export const SHADINGS: Shading[] = ['original', 'clay', 'matcap-clay', 'matcap-wax', 'matcap-porcelain', 'normal'];

/**
 * Back faces: every material is double-sided and tinted on its back side by these shared uniforms (one object for
 * all materials, so switching never recompiles a shader). Off: back faces look like front faces (lit from inside).
 */
export const backface = {
  uBackColor: { value: new THREE.Color(0xd7263d) },
  uBackMix: { value: 0 },
  /** 1: tint every back face (finding flipped faces); 0: only where the inside shows (folds of the surface excepted) */
  uBackStrict: { value: 0 },
};

/**
 * A back face whose smooth normal still faces the eye is a fold in the surface (simplified sculpts have a few in every
 * thousand triangles), not a view of the inside: it is shaded like its neighbours instead of with a flipped normal.
 */
const NORMAL_BEGIN = THREE.ShaderChunk.normal_fragment_begin.replace(
  'normal *= faceDirection;',
  'normal *= faceDirection;\n\t\tif ( ! gl_FrontFacing && dot( normal, vToEye ) < 0.0 ) { normal = - normal; bvInside = false; }',
);

/** back-face tint for the highlight toggle */
export const BACK_HIGHLIGHT = 0.78;
const BACK_RED = 0xd7263d;
/** a section shows the inside of the material as back faces: painted flat like a cut surface */
const SECTION_CAP = 0xa7b8d4;

/** off; red back faces (finds flipped normals); or the cut surface look while a section is on */
export function setBackTint(mode: 'off' | 'highlight' | 'section'): void {
  backface.uBackColor.value.set(mode === 'section' ? SECTION_CAP : BACK_RED);
  backface.uBackMix.value = mode === 'section' ? 0.9 : mode === 'highlight' ? BACK_HIGHLIGHT : 0;
  backface.uBackStrict.value = mode === 'highlight' ? 1 : 0;
}

/** the tint, after everything else (tone mapping and colour space included) */
const TINT = '\tif ( uBackStrict > 0.5 ? ! gl_FrontFacing : bvInside ) gl_FragColor.rgb = mix( gl_FragColor.rgb, uBackColor, uBackMix );\n';
/**
 * Heat maps: their colours are the values, so the red highlight (strict mode) stays off them; a section's cut surface
 * still shows.
 */
const HEAT_TINT = '\tif ( uBackStrict < 0.5 && bvInside ) gl_FragColor.rgb = mix( gl_FragColor.rgb, uBackColor, uBackMix );\n';

function onBeforeCompile(shader: THREE.WebGLProgramParametersWithUniforms, tint = TINT): void {
  shader.uniforms.uBackColor = backface.uBackColor;
  shader.uniforms.uBackMix = backface.uBackMix;
  shader.uniforms.uBackStrict = backface.uBackStrict;
  shader.vertexShader = shader.vertexShader
    .replace('void main() {', 'varying vec3 vToEye;\nvoid main() {')
    .replace('#include <project_vertex>', '#include <project_vertex>\n\tvToEye = - mvPosition.xyz;');
  const fs = shader.fragmentShader
    .replace('void main() {', 'uniform vec3 uBackColor;\nuniform float uBackMix;\nuniform float uBackStrict;\nvarying vec3 vToEye;\nvoid main() {\n\tbool bvInside = ! gl_FrontFacing;')
    .replace('#include <normal_fragment_begin>', NORMAL_BEGIN);
  // the last brace closes main()
  const end = fs.lastIndexOf('}');
  shader.fragmentShader = `${fs.slice(0, end)}${tint}${fs.slice(end)}`;
}

function prepare<T extends THREE.Material>(m: T): T {
  m.side = THREE.DoubleSide;
  // pushed back a little so that wireframe lines drawn on the surface win the depth test
  m.polygonOffset = true;
  m.polygonOffsetFactor = 1;
  m.polygonOffsetUnits = 1;
  m.onBeforeCompile = (shader) => onBeforeCompile(shader);
  return m;
}

interface MatcapLook {
  base: [number, number, number];
  shadow: [number, number, number];
  spec: number;
  shininess: number;
  rim: number;
  /** light wrapping into the shadow side (soft, waxy) */
  wrap: number;
}

/** lighting under heat-map colours: neutral, so the colours read true */
const HEAT_LOOK: MatcapLook = { base: [0.98, 0.98, 0.98], shadow: [0.4, 0.4, 0.42], spec: 0.22, shininess: 28, rim: 0.06, wrap: 0.35 };

const MATCAPS: Record<'matcap-clay' | 'matcap-wax' | 'matcap-porcelain', MatcapLook> = {
  'matcap-clay': { base: [0.8, 0.72, 0.64], shadow: [0.28, 0.24, 0.22], spec: 0.12, shininess: 12, rim: 0.12, wrap: 0.25 },
  'matcap-wax': { base: [0.78, 0.26, 0.2], shadow: [0.25, 0.05, 0.05], spec: 0.35, shininess: 40, rim: 0.25, wrap: 0.55 },
  'matcap-porcelain': { base: [0.93, 0.93, 0.91], shadow: [0.45, 0.48, 0.55], spec: 0.9, shininess: 90, rim: 0.18, wrap: 0.1 },
};

/** A lit sphere painted in a canvas (no image files to ship). */
function matcapTexture(look: MatcapLook): THREE.Texture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const L = new THREE.Vector3(-0.45, 0.6, 0.66).normalize();
  const H = L.clone().add(new THREE.Vector3(0, 0, 1)).normalize();
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const ny = 1 - ((y + 0.5) / size) * 2;
      const r2 = Math.min(1, nx * nx + ny * ny);
      const nz = Math.sqrt(1 - r2);
      const ndl = nx * L.x + ny * L.y + nz * L.z;
      const diffuse = Math.max(0, (ndl + look.wrap) / (1 + look.wrap));
      const spec = look.spec * Math.pow(Math.max(0, nx * H.x + ny * H.y + nz * H.z), look.shininess);
      const rim = look.rim * Math.pow(1 - nz, 3);
      const o = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) {
        const v = look.shadow[c] + (look.base[c] - look.shadow[c]) * diffuse + spec + rim;
        img.data[o + c] = Math.round(255 * Math.min(1, v));
      }
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

const baseName = (path: string) => path.split(/[\\/]/).pop()!.toLowerCase();
const extOf = (path: string) => baseName(path).split('.').pop() ?? '';

/** Decodes image bytes into a texture flipped like FBX expects (v = 0 at the bottom). */
async function decodeTexture(bytes: ArrayBuffer, name: string): Promise<THREE.Texture> {
  const ext = extOf(name);
  if (ext === 'tga') {
    const { TGALoader } = await import('three/addons/loaders/TGALoader.js');
    const data = new TGALoader().parse(bytes) as { data: Uint8Array; width: number; height: number };
    const tex = new THREE.DataTexture(data.data, data.width, data.height);
    tex.flipY = true;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.needsUpdate = true;
    return tex;
  }
  const type = IMAGE_TYPES[ext];
  if (!type) throw new Error(`不支持的贴图格式 .${ext}`);
  const bitmap = await createImageBitmap(new Blob([bytes], { type }), { imageOrientation: 'flipY' });
  const tex = new THREE.Texture(bitmap);
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

const COLOR_SLOTS = new Set<MapSlot>(['map', 'emissiveMap']);

/**
 * Materials of one model: the file's own materials (原色) and the shared looks (clay, MatCaps, normals), each in an
 * opaque and an X-ray variant.
 */
export class MaterialSet {
  /** called when something changes asynchronously (a texture finished decoding) */
  onChange: () => void = () => {};
  /** textures that could not be found or decoded, for the info panel */
  readonly missingTextures: string[] = [];
  private readonly shared = new Map<string, THREE.Material>();
  private readonly fileMats = new Map<string, THREE.MeshStandardMaterial>();
  private readonly textures: (THREE.Texture | null)[] = [];
  private readonly matcaps = new Map<string, THREE.Texture>();
  private readonly all = new Set<THREE.Material>();
  private clipping: THREE.Plane[] | null = null;
  private disposed = false;

  constructor(
    private readonly result: ImportResult,
    /** image files dropped or picked together with the FBX, by lower-case file name */
    private readonly files: Map<string, Blob>,
  ) {
    void this.loadTextures();
  }

  private track<T extends THREE.Material>(m: T): T {
    m.clippingPlanes = this.clipping;
    this.all.add(m);
    return m;
  }

  /**
   * The material(s) a mesh is drawn with: one per material group for 原色, else one for the whole mesh.
   * `flat`: faceted shading, for low-poly meshes that came without normals (as three.js' FBXLoader shows them).
   */
  forMesh(shading: Shading, xray: boolean, slots: number[], hasColors: boolean, groupMaterials: number[], flat = false): THREE.Material | THREE.Material[] {
    if (shading !== 'original') return this.sharedMaterial(shading, xray, flat);
    const pick = (slot: number) => this.fileMaterial(slots[slot] ?? -1, hasColors, xray, flat);
    if (groupMaterials.length <= 1) return pick(groupMaterials[0] ?? 0);
    const out: THREE.Material[] = [];
    for (const slot of groupMaterials) out[slot] = pick(slot);
    // unused slots below the largest one still need an entry
    for (let i = 0; i < out.length; i++) out[i] ??= pick(i);
    return out;
  }

  private sharedMaterial(shading: Exclude<Shading, 'original'>, xray: boolean, flat: boolean): THREE.Material {
    const key = `${shading}:${xray}:${flat}`;
    let m = this.shared.get(key);
    if (m) return m;
    if (shading === 'clay') {
      m = new THREE.MeshStandardMaterial({ color: 0xc8bcb0, roughness: 0.78, metalness: 0 });
    } else if (shading === 'normal') {
      m = new THREE.MeshNormalMaterial();
    } else {
      let tex = this.matcaps.get(shading);
      if (!tex) {
        tex = matcapTexture(MATCAPS[shading]);
        this.matcaps.set(shading, tex);
      }
      m = new THREE.MeshMatcapMaterial({ matcap: tex });
    }
    (m as THREE.MeshStandardMaterial).flatShading = flat;
    applyXray(m, xray);
    this.shared.set(key, this.track(prepare(m)));
    return m;
  }

  /** Heat-map colours (see heatmap.ts) on neutral MatCap lighting; needs the `heat` attribute. */
  heatMaterial(xray: boolean, flat: boolean): THREE.Material {
    const key = `heat:${xray}:${flat}`;
    let m = this.shared.get(key);
    if (m) return m;
    let tex = this.matcaps.get('heat');
    if (!tex) {
      tex = matcapTexture(HEAT_LOOK);
      this.matcaps.set('heat', tex);
    }
    const mat = new THREE.MeshMatcapMaterial({ matcap: tex, flatShading: flat });
    applyXray(mat, xray);
    prepare(mat);
    mat.onBeforeCompile = (shader) => {
      onBeforeCompile(shader, HEAT_TINT);
      patchHeat(shader);
    };
    mat.customProgramCacheKey = () => 'heat';
    m = this.track(mat);
    this.shared.set(key, m);
    return m;
  }

  private fileMaterial(index: number, hasColors: boolean, xray: boolean, flat: boolean): THREE.Material {
    const key = `${index}:${hasColors}:${xray}:${flat}`;
    let m = this.fileMats.get(key);
    if (m) return m;
    const data: MaterialData | undefined = this.result.materials[index];
    m = new THREE.MeshStandardMaterial({ roughness: 0.62, metalness: 0, name: data?.name ?? '', flatShading: flat });
    // painted models (ZBrush polypaint) show their colours as they are: the material colour is not multiplied in
    if (hasColors) {
      m.vertexColors = true;
      m.color.set(0xffffff);
    } else if (data) {
      m.color.setRGB(...data.color, THREE.SRGBColorSpace);
    } else {
      m.color.set(0xbfc4cc);
    }
    if (data) {
      m.emissive.setRGB(...data.emissive, THREE.SRGBColorSpace);
      m.emissiveIntensity = data.emissiveIntensity;
      if (data.opacity < 1) {
        m.opacity = data.opacity;
        m.transparent = true;
        m.depthWrite = false;
      }
      for (const [slot, ti] of Object.entries(data.maps) as [MapSlot, number][]) {
        const tex = this.textures[ti];
        if (tex) this.setMap(m, slot, tex);
      }
    }
    applyXray(m, xray);
    this.fileMats.set(key, this.track(prepare(m)));
    return m;
  }

  private setMap(m: THREE.MeshStandardMaterial, slot: MapSlot, tex: THREE.Texture): void {
    if (slot === 'specularMap') return; // no such map on the PBR material
    if (slot === 'map' && m.vertexColors) return;
    m[slot] = tex;
    if (slot === 'alphaMap') {
      m.transparent = true;
      m.depthWrite = false;
    }
    m.needsUpdate = true;
  }

  private async loadTextures(): Promise<void> {
    const list = this.result.textures;
    const slotOf = new Map<number, MapSlot>();
    for (const mat of this.result.materials) for (const [slot, ti] of Object.entries(mat.maps) as [MapSlot, number][]) slotOf.set(ti, slot);
    await Promise.all(
      list.map(async (t: TextureData, i) => {
        if (!slotOf.has(i)) return;
        const name = t.fileName || t.relativeFileName || t.name;
        try {
          let bytes: ArrayBuffer | null = null;
          if (t.content && t.content.byteLength) bytes = t.content.slice().buffer;
          else {
            const f = this.files.get(baseName(t.fileName)) ?? this.files.get(baseName(t.relativeFileName));
            if (f) bytes = await f.arrayBuffer();
          }
          if (!bytes) {
            const missing = baseName(name) || `贴图 ${i + 1}`;
            if (!this.missingTextures.includes(missing)) this.missingTextures.push(missing);
            return;
          }
          const tex = await decodeTexture(bytes, name);
          if (this.disposed) {
            tex.dispose();
            return;
          }
          tex.colorSpace = COLOR_SLOTS.has(slotOf.get(i)!) ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          tex.wrapS = t.wrapU === 0 ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
          tex.wrapT = t.wrapV === 0 ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
          tex.repeat.set(t.scale[0] || 1, t.scale[1] || 1);
          tex.offset.set(t.translation[0], t.translation[1]);
          tex.anisotropy = 4;
          this.textures[i] = tex;
          // materials made before the texture arrived
          for (const [key, m] of this.fileMats) {
            const data = this.result.materials[Number(key.split(':')[0])];
            if (!data) continue;
            for (const [slot, ti] of Object.entries(data.maps) as [MapSlot, number][]) if (ti === i) this.setMap(m, slot, tex);
          }
          this.onChange();
        } catch (e) {
          console.warn('texture', name, e);
          this.missingTextures.push(`${baseName(name)}（无法解码）`);
        }
      }),
    );
    if (this.missingTextures.length) this.onChange();
  }

  /** The image of texture `i` as stored (embedded, or the file picked with the FBX), for exports. */
  async textureBytes(i: number): Promise<Uint8Array | null> {
    const t = this.result.textures[i];
    if (!t) return null;
    if (t.content?.byteLength) return t.content;
    const f = this.files.get(baseName(t.fileName)) ?? this.files.get(baseName(t.relativeFileName));
    return f ? new Uint8Array(await f.arrayBuffer()) : null;
  }

  /** Section planes apply to every material of the model. */
  setClipping(planes: THREE.Plane[] | null): void {
    this.clipping = planes;
    for (const m of this.all) {
      m.clippingPlanes = planes;
      m.needsUpdate = true;
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const m of this.all) m.dispose();
    for (const t of this.textures) t?.dispose();
    for (const t of this.matcaps.values()) t.dispose();
  }
}

function applyXray(m: THREE.Material, xray: boolean): void {
  if (!xray) return;
  m.transparent = true;
  m.opacity = 0.22;
  m.depthWrite = false;
}
