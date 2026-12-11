import type { NamedUnit } from './core/units';
import { SHADINGS, type Shading } from './viewer/materials';
import type { Projection } from './viewer/viewer';

export interface Settings {
  shading: Shading;
  projection: Projection;
  /** draw a simplified stand-in of big models while the view moves */
  lod: boolean;
  /** tint back faces */
  backface: boolean;
}

const KEY = 'fbx-viewer:settings';
const UNITS_KEY = 'fbx-viewer:units';
const DEFAULTS: Settings = { shading: 'original', projection: 'perspective', lod: true, backface: false };
const UNITS: NamedUnit[] = ['mm', 'cm', 'm', 'in', 'ft'];

/** Per-browser preferences. Storage may be unavailable (private mode) – then defaults are used. */
export function loadSettings(): Settings {
  const s = { ...DEFAULTS };
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
    if (raw.shading && SHADINGS.includes(raw.shading)) s.shading = raw.shading;
    if (raw.projection === 'perspective' || raw.projection === 'orthographic') s.projection = raw.projection;
    if (typeof raw.lod === 'boolean') s.lod = raw.lod;
    if (typeof raw.backface === 'boolean') s.backface = raw.backface;
  } catch {
    /* ignore */
  }
  return s;
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

const fileKey = (name: string, size: number) => `${name}|${size}`;

/** The unit the user chose for this file earlier (name + size identify the file), if any. */
export function savedUnit(name: string, size: number): NamedUnit | null {
  try {
    const all = JSON.parse(localStorage.getItem(UNITS_KEY) ?? '{}') as Record<string, string>;
    const u = all[fileKey(name, size)] as NamedUnit | undefined;
    return u && UNITS.includes(u) ? u : null;
  } catch {
    return null;
  }
}

/** Remembers a unit choice per file (the most recent 100 files). null forgets it. */
export function saveUnit(name: string, size: number, unit: NamedUnit | null): void {
  try {
    const all = JSON.parse(localStorage.getItem(UNITS_KEY) ?? '{}') as Record<string, string>;
    const key = fileKey(name, size);
    delete all[key];
    if (unit) all[key] = unit;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 100))) delete all[k];
    localStorage.setItem(UNITS_KEY, JSON.stringify(all));
  } catch {
    /* ignore */
  }
}
