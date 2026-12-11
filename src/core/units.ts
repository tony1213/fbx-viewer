import type { GlobalInfo } from './fbx/scene';

export type NamedUnit = 'mm' | 'cm' | 'm' | 'in' | 'ft';
export type LengthUnit = NamedUnit | 'custom';

export const UNIT_NAMES: Record<NamedUnit, string> = { mm: '毫米', cm: '厘米', m: '米', in: '英寸', ft: '英尺' };
export const MM_PER: Record<NamedUnit, number> = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 };

export interface UnitChoice {
  unit: LengthUnit;
  /** millimetres per file unit */
  mmPerUnit: number;
  /** file: GlobalSettings.UnitScaleFactor; zbrush: ZBrush export assumed to be in mm; user: chosen in the UI */
  source: 'file' | 'zbrush' | 'user';
}

/** The named unit for a UnitScaleFactor (centimetres per file unit), or 'custom'. */
export function unitOfScale(cmPerUnit: number): LengthUnit {
  for (const u of Object.keys(MM_PER) as NamedUnit[]) {
    if (Math.abs(MM_PER[u] - cmPerUnit * 10) <= 1e-6 * MM_PER[u]) return u;
  }
  return 'custom';
}

/**
 * What one file unit is in reality. FBX states it in GlobalSettings (UnitScaleFactor, cm per unit), but ZBrush has
 * no real units and always writes 1 (cm): sculpts are usually modelled in millimetres, so ZBrush exports with a
 * factor of 1 default to 1 unit = 1 mm. The user can override either guess.
 */
export function guessUnit(global: GlobalInfo, application: string): UnitChoice {
  if (/zbrush/i.test(application) && Math.abs(global.unitScaleFactor - 1) < 1e-9) return { unit: 'mm', mmPerUnit: 1, source: 'zbrush' };
  const unit = unitOfScale(global.unitScaleFactor);
  return { unit, mmPerUnit: unit === 'custom' ? global.unitScaleFactor * 10 : MM_PER[unit], source: 'file' };
}

export function unitChoice(unit: NamedUnit): UnitChoice {
  return { unit, mmPerUnit: MM_PER[unit], source: 'user' };
}

const num = (v: number, digits: number) => v.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** A length given in millimetres: "173.12 mm", or metres from 10 m on. */
export function formatLength(mm: number, digits = 2): string {
  if (!Number.isFinite(mm)) return '—';
  if (Math.abs(mm) >= 10_000) return `${num(mm / 1000, digits + 1)} m`;
  return `${num(mm, digits)} mm`;
}

/** An area given in mm²: mm² below 100 mm², cm² below 1 m², then m². */
export function formatArea(mm2: number): string {
  if (!Number.isFinite(mm2)) return '—';
  const a = Math.abs(mm2);
  if (a < 100) return `${num(mm2, 2)} mm²`;
  if (a < 1e6) return `${num(mm2 / 100, 2)} cm²`;
  return `${num(mm2 / 1e6, 3)} m²`;
}

/** A volume given in mm³: mm³ below 1 cm³, cm³ below 1 m³, then m³. */
export function formatVolume(mm3: number): string {
  if (!Number.isFinite(mm3)) return '—';
  const a = Math.abs(mm3);
  if (a < 1000) return `${num(mm3, 2)} mm³`;
  if (a < 1e9) return `${num(mm3 / 1000, 2)} cm³`;
  return `${num(mm3 / 1e9, 4)} m³`;
}
