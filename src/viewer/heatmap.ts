import * as THREE from 'three';

/**
 * Heat maps (wall thickness, deviation from another version): a per-vertex `heat` attribute coloured in the shader,
 * so the range and tolerance are uniforms shared by every heat material (changing them never recompiles).
 */
export const heatUniforms = {
  /** sequential scale: the values at its two ends; diverging scale: uHeatHi is the ± range */
  uHeatLo: { value: 0 },
  uHeatHi: { value: 1 },
  /** diverging scale: values within ± this are in tolerance (green) */
  uHeatTol: { value: 0 },
  /** 0: sequential (thickness), 1: diverging (deviation) */
  uHeatSigned: { value: 0 },
};

/** thin (red) to thick (blue) */
export const SEQUENTIAL = ['#d7263d', '#f46d43', '#fdd835', '#66bb6a', '#1e88e5'];
/** below −tolerance (−range … −tol), within, above (+tol … +range) */
export const DIVERGING = { below: ['#283593', '#29b6f6'], inside: '#43a047', above: ['#fdd835', '#d7263d'] };
export const NO_VALUE_COLOR = '#9aa0a6';

const vec3 = (hex: string) => {
  const c = new THREE.Color(hex);
  return `vec3(${c.r.toFixed(5)}, ${c.g.toFixed(5)}, ${c.b.toFixed(5)})`;
};

const HEAT_FRAGMENT = `
uniform float uHeatLo;
uniform float uHeatHi;
uniform float uHeatTol;
uniform float uHeatSigned;
varying float vHeat;
varying float vHeatOk;
vec3 heatColor(float v) {
  if (uHeatSigned < 0.5) {
    float t = clamp((v - uHeatLo) / max(uHeatHi - uHeatLo, 1e-12), 0.0, 1.0) * 4.0;
    if (t < 1.0) return mix(${vec3(SEQUENTIAL[0])}, ${vec3(SEQUENTIAL[1])}, t);
    if (t < 2.0) return mix(${vec3(SEQUENTIAL[1])}, ${vec3(SEQUENTIAL[2])}, t - 1.0);
    if (t < 3.0) return mix(${vec3(SEQUENTIAL[2])}, ${vec3(SEQUENTIAL[3])}, t - 2.0);
    return mix(${vec3(SEQUENTIAL[3])}, ${vec3(SEQUENTIAL[4])}, t - 3.0);
  }
  float a = abs(v);
  if (a <= uHeatTol) return ${vec3(DIVERGING.inside)};
  float s = clamp((a - uHeatTol) / max(uHeatHi - uHeatTol, 1e-12), 0.0, 1.0);
  return v > 0.0 ? mix(${vec3(DIVERGING.above[0])}, ${vec3(DIVERGING.above[1])}, s) : mix(${vec3(DIVERGING.below[1])}, ${vec3(DIVERGING.below[0])}, s);
}
`;

/** Adds the heat colouring to a material's shaders (after its other patches). */
export function patchHeat(shader: THREE.WebGLProgramParametersWithUniforms): void {
  Object.assign(shader.uniforms, heatUniforms);
  shader.vertexShader = shader.vertexShader
    .replace('void main() {', 'attribute float heat;\nvarying float vHeat;\nvarying float vHeatOk;\nvoid main() {')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvHeat = heat;\n\tvHeatOk = abs( heat ) < 1.0e29 ? 1.0 : 0.0;');
  shader.fragmentShader = shader.fragmentShader
    .replace('void main() {', `${HEAT_FRAGMENT}\nvoid main() {`)
    // a corner without a value greys the triangle (its interpolated value would be meaningless)
    .replace('#include <color_fragment>', `diffuseColor.rgb = vHeatOk > 0.999 ? heatColor( vHeat ) : ${vec3(NO_VALUE_COLOR)};`);
}

export type HeatScale =
  | { kind: 'thickness'; lo: number; hi: number }
  | {
      kind: 'deviation';
      /** ± range of the colour scale and the tolerance, file units */
      range: number;
      tol: number;
    };

export function setHeatScale(s: HeatScale): void {
  if (s.kind === 'thickness') {
    heatUniforms.uHeatSigned.value = 0;
    heatUniforms.uHeatLo.value = s.lo;
    heatUniforms.uHeatHi.value = s.hi;
    heatUniforms.uHeatTol.value = 0;
  } else {
    heatUniforms.uHeatSigned.value = 1;
    heatUniforms.uHeatLo.value = -s.range;
    heatUniforms.uHeatHi.value = s.range;
    heatUniforms.uHeatTol.value = Math.min(s.tol, s.range);
  }
}

const linear = (hex: string): number[] => {
  const c = new THREE.Color(hex);
  return [c.r, c.g, c.b];
};

/**
 * What the heat material shows (unlit) at the current scale, as vertex colours for export: linear RGBA, normalized
 * 16-bit (MeshData's colour format). Mixed the way heatColor() in the shader mixes.
 */
export function heatVertexColors(values: ArrayLike<number>): Uint16Array<ArrayBuffer> {
  const seq = SEQUENTIAL.map(linear);
  const below = DIVERGING.below.map(linear);
  const inside = linear(DIVERGING.inside);
  const above = DIVERGING.above.map(linear);
  const none = linear(NO_VALUE_COLOR);
  const lo = heatUniforms.uHeatLo.value;
  const hi = heatUniforms.uHeatHi.value;
  const tol = heatUniforms.uHeatTol.value;
  const signed = heatUniforms.uHeatSigned.value > 0.5;
  const out = new Uint16Array(values.length * 4);
  const put = (i: number, a: number[], b: number[], t: number) => {
    for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.round((a[c] + (b[c] - a[c]) * t) * 65535);
    out[i * 4 + 3] = 65535;
  };
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!(Math.abs(v) < 1e29)) put(i, none, none, 0);
    else if (!signed) {
      const t = Math.min(1, Math.max(0, (v - lo) / Math.max(hi - lo, 1e-12))) * 4;
      const s = Math.min(3, Math.floor(t));
      put(i, seq[s], seq[s + 1], t - s);
    } else {
      const a = Math.abs(v);
      if (a <= tol) put(i, inside, inside, 0);
      else {
        const s = Math.min(1, Math.max(0, (a - tol) / Math.max(hi - tol, 1e-12)));
        if (v > 0) put(i, above[0], above[1], s);
        else put(i, below[1], below[0], s);
      }
    }
  }
  return out;
}

/** CSS gradient of a scale (left to right), the same colours as the shader's. */
export function legendGradient(s: HeatScale): string {
  if (s.kind === 'thickness') return `linear-gradient(to right, ${SEQUENTIAL.join(', ')})`;
  const tol = Math.min(s.tol, s.range) / s.range;
  const a = ((1 - tol) / 2) * 100;
  const b = ((1 + tol) / 2) * 100;
  const { below, inside, above } = DIVERGING;
  return `linear-gradient(to right, ${below[0]} 0%, ${below[1]} ${a}%, ${inside} ${a}%, ${inside} ${b}%, ${above[0]} ${b}%, ${above[1]} 100%)`;
}
