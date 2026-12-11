/** Element types of FBX array properties: float32, float64, int32, int64, bool (one byte). */
export type ArrayType = 'f' | 'd' | 'i' | 'l' | 'b';

/**
 * An array property.
 * - Binary files: reading the node tree only records where the stored bytes are; `decodeArray` inflates them on demand.
 * - ASCII files: the values were parsed while reading (`values`).
 */
export interface FbxArray {
  readonly kind: 'array';
  readonly type: ArrayType;
  /** number of elements */
  readonly length: number;
  /** 0 = stored as is, 1 = zlib */
  readonly encoding: number;
  /** position and length of the stored (possibly compressed) bytes in the file */
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly values?: Float64Array | Int32Array;
}

/** Raw bytes ('R' properties, e.g. embedded image data): a view into the file's bytes. */
export interface FbxRaw {
  readonly kind: 'raw';
  readonly bytes: Uint8Array;
}

/** 'L' (int64) properties are bigints, so 64-bit object ids keep every digit. */
export type FbxValue = number | bigint | string | boolean | FbxArray | FbxRaw;

export interface FbxNode {
  name: string;
  props: FbxValue[];
  children: FbxNode[];
}

export interface FbxDocument {
  /** e.g. 7500 for FBX 7.5 */
  version: number;
  binary: boolean;
  /** top-level nodes (FBXHeaderExtension, GlobalSettings, Objects, Connections, …) */
  nodes: FbxNode[];
  /** the whole file: binary arrays are decoded from here */
  bytes: Uint8Array<ArrayBuffer>;
}

export const isArray = (v: FbxValue | undefined): v is FbxArray => typeof v === 'object' && v !== null && (v as FbxArray).kind === 'array';
export const isRaw = (v: FbxValue | undefined): v is FbxRaw => typeof v === 'object' && v !== null && (v as FbxRaw).kind === 'raw';

export function childNode(node: FbxNode | undefined, name: string): FbxNode | undefined {
  if (!node) return undefined;
  for (const c of node.children) if (c.name === name) return c;
  return undefined;
}

export function childNodes(node: FbxNode | undefined, name: string): FbxNode[] {
  return node ? node.children.filter((c) => c.name === name) : [];
}

export function topNode(doc: FbxDocument, name: string): FbxNode | undefined {
  return doc.nodes.find((n) => n.name === name);
}

/** A property value as a number (ints, floats, int64, bools); NaN otherwise. */
export function num(v: FbxValue | undefined): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  return NaN;
}

export function str(v: FbxValue | undefined): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  return '';
}

/**
 * Properties70 of a node: name → values (the P entry's props after name, type, label and flags).
 * FBX 6 style "Properties60" with "Property" entries is read the same way (three header props).
 */
export function properties(node: FbxNode | undefined): Map<string, FbxValue[]> {
  const out = new Map<string, FbxValue[]>();
  if (!node) return out;
  const p70 = childNode(node, 'Properties70');
  if (p70) {
    for (const p of p70.children) if (p.name === 'P' && p.props.length) out.set(str(p.props[0]), p.props.slice(4));
    return out;
  }
  const p60 = childNode(node, 'Properties60');
  if (p60) for (const p of p60.children) if (p.name === 'Property' && p.props.length) out.set(str(p.props[0]), p.props.slice(3));
  return out;
}

export function propNumber(props: Map<string, FbxValue[]>, name: string, fallback: number): number {
  const v = props.get(name);
  const n = v ? num(v[0]) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

export function propVector(props: Map<string, FbxValue[]>, name: string): [number, number, number] | null {
  const v = props.get(name);
  if (!v || v.length < 3) return null;
  const out: [number, number, number] = [num(v[0]), num(v[1]), num(v[2])];
  return out.every(Number.isFinite) ? out : null;
}

export function propString(props: Map<string, FbxValue[]>, name: string): string {
  const v = props.get(name);
  return v ? str(v[0]) : '';
}

/** Value of a node's first property, for leaf nodes like `Version: 232` or `MappingInformationType: "ByVertice"`. */
export function leaf(node: FbxNode | undefined, name: string): FbxValue | undefined {
  return childNode(node, name)?.props[0];
}

export class FbxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FbxError';
  }
}

export const corruptError = (detail?: string) =>
  new FbxError(`FBX 文件不完整或已损坏${detail ? `（${detail}）` : ''}。如果是下载或拷贝来的文件，请确认它完整无缺。`);
