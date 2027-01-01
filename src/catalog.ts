// Canonical 51-model pricing catalog loader (SSOT backed by web/catalog.json).
import fs from 'node:fs';
import path from 'node:path';

export interface CatalogModel {
  model: string;
  label: string;
  vendor: string;
  category: 'coding' | 'reasoning' | 'chat' | 'image';
  endpoints: string[];
  codexOnly: boolean;
  claudeCodeOnly: boolean;
  fastTier: boolean;
  longContextThreshold: number | null;
  inputUnitsPer1M: number | null;
  outputUnitsPer1M: number | null;
  cacheReadUnitsPer1M: number | null;
  cacheWrite5mUnitsPer1M: number | null;
  perCallUnits: number | null;
  inputEur: number | null;
  outputEur: number | null;
  cacheReadEur: number | null;
  perCallEur: number | null;
  listUsd: [number, number] | null;
}

export interface CanonicalCatalog {
  version: number;
  checked: string;
  modelCount: number;
  eurPerUnit: number;
  defaultUsdPerEur: number;
  defaultBtcUsd: number;
  tiers: string[];
  bonuses: Record<string, number>;
  models: CatalogModel[];
}

const CATALOG_PATH = path.resolve(import.meta.dirname, '..', 'web', 'catalog.json');
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9._:-]{1,80}$/;
const VALID_CATEGORIES = new Set(['coding', 'reasoning', 'chat', 'image']);
let cachedCatalog: Readonly<CanonicalCatalog> | undefined;

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v);
    }
  }
  return value;
}

/** Load, validate, and freeze the canonical 51-model pricing catalog from web/catalog.json. */
export function loadCanonicalCatalog(): Readonly<CanonicalCatalog> {
  if (cachedCatalog) return cachedCatalog;
  const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8')) as CanonicalCatalog;
  if (
    !raw
    || typeof raw !== 'object'
    || !Array.isArray(raw.models)
    || !Number.isInteger(raw.modelCount)
    || raw.modelCount <= 0
    || raw.models.length !== raw.modelCount
    || !Number.isFinite(raw.eurPerUnit) || raw.eurPerUnit <= 0
    || !Number.isFinite(raw.defaultUsdPerEur) || raw.defaultUsdPerEur <= 0
    || !Number.isFinite(raw.defaultBtcUsd) || raw.defaultBtcUsd <= 0
  ) {
    throw new Error('Invalid canonical pricing catalog');
  }
  const seen = new Set<string>();
  for (const m of raw.models) {
    if (
      !m
      || typeof m.model !== 'string'
      || !SAFE_MODEL_ID_RE.test(m.model)
      || seen.has(m.model)
      || !VALID_CATEGORIES.has(m.category)
      || !Array.isArray(m.endpoints)
      || m.endpoints.length === 0
    ) {
      throw new Error(`Invalid canonical catalog model entry: ${String(m?.model)}`);
    }
    seen.add(m.model);
    if (m.category === 'image') {
      if (typeof m.perCallUnits !== 'number' || !Number.isFinite(m.perCallUnits) || m.perCallUnits < 0) {
        throw new Error(`Invalid per-call pricing for ${m.model}`);
      }
    } else if (
      typeof m.inputUnitsPer1M !== 'number' || !Number.isFinite(m.inputUnitsPer1M) || m.inputUnitsPer1M < 0
      || typeof m.outputUnitsPer1M !== 'number' || !Number.isFinite(m.outputUnitsPer1M) || m.outputUnitsPer1M < 0
    ) {
      throw new Error(`Invalid token pricing for ${m.model}`);
    }
  }
  cachedCatalog = deepFreeze(raw);
  return cachedCatalog;
}

/** Look up a canonical model entry by exact ID. */
export function getCatalogModel(modelId: string): CatalogModel | undefined {
  const clean = String(modelId ?? '').trim();
  if (!clean) return undefined;
  return loadCanonicalCatalog().models.find((m) => m.model === clean);
}
