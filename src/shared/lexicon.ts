export const COLLECTION = 'work.dbshare.database';

/** Space-type lexicon for private databases: one personal space per account. */
export const SPACE_TYPE = 'work.dbshare.space';

export const TITLE_MAX = 200;
export const DESCRIPTION_MAX = 2000;
export const LICENSE_MAX = 100;
export const EXAMPLES_MAX = 5;
export const EXAMPLE_LABEL_MAX = 64;
export const EXAMPLE_SQL_MAX = 2000;

export type ExampleQuery = { label: string; sql: string };

export const SCHEMA_TABLES_MAX = 64;
export const SCHEMA_COLUMNS_MAX = 64;
export const SCHEMA_NAME_MAX = 128;

export type SchemaColumn = { name: string; type: string };
// Named to avoid colliding with duck.ts's SchemaTable (the console's live shape).
export type SchemaFieldTable = { name: string; rowCount?: number; columns: SchemaColumn[] };
export type SchemaField = { tables: SchemaFieldTable[]; truncated?: boolean };

export type BlobRef = {
  $type: 'blob';
  ref: { $link: string };
  mimeType: string;
  size: number;
};

export type DatabaseRecord = {
  file: BlobRef;
  fileType: 'duckdb' | 'parquet' | 'sqlite';
  title: string;
  description?: string;
  license?: string;
  examples?: ExampleQuery[];
  schema?: SchemaField;
  createdAt: string;
};

/** atproto record-key syntax; anything else never reaches a URL surface. */
const RKEY_RE = /^(?!\.{1,2}$)[A-Za-z0-9._:~-]{1,512}$/;

export function isValidRkey(rkey: string): boolean {
  return RKEY_RE.test(rkey);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Extract the blob CID from any of the shapes it arrives in: wire JSON
 * ({$link}), dag-json ({"/"}), or an SDK-hydrated CID instance. */
function refToLink(ref: unknown): string | null {
  if (!isObject(ref)) return null;
  if (typeof ref['$link'] === 'string' && ref['$link'].length > 0) return ref['$link'];
  if (typeof ref['/'] === 'string' && (ref['/'] as string).length > 0) return ref['/'] as string;
  if ('code' in ref && 'version' in ref) {
    const s = String(ref);
    if (s.length > 0 && s !== '[object Object]') return s;
  }
  return null;
}

function asBlobRef(v: unknown): BlobRef | null {
  if (!isObject(v)) return null;
  // Wire records carry $type:'blob'; @atproto/api hydrates blobs into BlobRef
  // class instances that drop $type, so only reject an explicit wrong $type.
  if ('$type' in v && v['$type'] !== 'blob') return null;
  const link = refToLink(v['ref']);
  if (link === null) return null;
  if (typeof v['mimeType'] !== 'string' || typeof v['size'] !== 'number') return null;
  if (!Number.isSafeInteger(v['size']) || v['size'] < 0) return null;
  return { $type: 'blob', ref: { $link: link }, mimeType: v['mimeType'], size: v['size'] };
}

// ISO-8601 datetime, as the lexicon's `format: datetime` requires. Keeps the
// Explore sort key and pagination cursor well-formed.
const DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isDatetime(s: string): boolean {
  return DATETIME_RE.test(s) && !Number.isNaN(Date.parse(s));
}

function clamp(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Normalize a record's createdAt for use as the Explore sort key: canonical
 * UTC form (lexicographically sortable), clamped to `nowIso` so a
 * future-dated record cannot pin itself to the top of the feed.
 */
export function sortableCreatedAt(createdAt: string, nowIso: string): string {
  const t = Date.parse(createdAt);
  if (Number.isNaN(t)) return nowIso;
  const iso = new Date(t).toISOString();
  return iso > nowIso ? nowIso : iso;
}

/**
 * Tolerant validation for records read from the open network: unknown extra
 * fields are dropped, over-length strings are clamped, and a missing or
 * mistyped required field rejects the record (returns null) without throwing.
 */
export function validateDatabaseRecord(v: unknown): DatabaseRecord | null {
  if (!isObject(v)) return null;

  const file = asBlobRef(v['file']);
  if (file === null) return null;

  const fileType = v['fileType'];
  if (fileType !== 'duckdb' && fileType !== 'parquet' && fileType !== 'sqlite') return null;

  if (typeof v['title'] !== 'string' || typeof v['createdAt'] !== 'string') return null;
  if (!isDatetime(v['createdAt'])) return null;

  const out: DatabaseRecord = {
    file,
    fileType,
    title: clamp(v['title'], TITLE_MAX),
    createdAt: v['createdAt'],
  };

  if (v['description'] !== undefined) {
    if (typeof v['description'] !== 'string') return null;
    out.description = clamp(v['description'], DESCRIPTION_MAX);
  }
  if (v['license'] !== undefined) {
    if (typeof v['license'] !== 'string') return null;
    out.license = clamp(v['license'], LICENSE_MAX);
  }
  // Forgiving by design: a malformed examples field must never invalidate
  // the record — drop what doesn't fit and keep the rest.
  if (Array.isArray(v['examples'])) {
    const examples: ExampleQuery[] = [];
    for (const item of v['examples']) {
      if (examples.length >= EXAMPLES_MAX) break;
      if (!isObject(item)) continue;
      if (typeof item['label'] !== 'string' || typeof item['sql'] !== 'string') continue;
      examples.push({
        label: clamp(item['label'], EXAMPLE_LABEL_MAX),
        sql: clamp(item['sql'], EXAMPLE_SQL_MAX),
      });
    }
    if (examples.length > 0) out.examples = examples;
  }
  // Same forgiving stance for schema: publisher-asserted, drop what doesn't fit.
  if (isObject(v['schema']) && Array.isArray((v['schema'] as Record<string, unknown>)['tables'])) {
    const rawTables = (v['schema'] as Record<string, unknown>)['tables'] as unknown[];
    let truncated = rawTables.length > SCHEMA_TABLES_MAX;
    const tables: SchemaFieldTable[] = [];
    for (const t of rawTables) {
      if (tables.length >= SCHEMA_TABLES_MAX) break;
      if (!isObject(t) || typeof t['name'] !== 'string') continue;
      const rawCols = Array.isArray(t['columns']) ? t['columns'] : [];
      if (rawCols.length > SCHEMA_COLUMNS_MAX) truncated = true;
      const columns: SchemaColumn[] = [];
      for (const c of rawCols) {
        if (columns.length >= SCHEMA_COLUMNS_MAX) break;
        if (!isObject(c) || typeof c['name'] !== 'string' || typeof c['type'] !== 'string') continue;
        columns.push({ name: clamp(c['name'], SCHEMA_NAME_MAX), type: clamp(c['type'], SCHEMA_NAME_MAX) });
      }
      const table: SchemaFieldTable = { name: clamp(t['name'], SCHEMA_NAME_MAX), columns };
      if (typeof t['rowCount'] === 'number' && Number.isSafeInteger(t['rowCount']) && t['rowCount'] >= 0) {
        table.rowCount = t['rowCount'];
      }
      tables.push(table);
    }
    if (tables.length > 0) out.schema = truncated ? { tables, truncated: true } : { tables };
  }
  return out;
}

/** Explore-index counts derived from a record's publisher-asserted schema. */
export function schemaCounts(rec: DatabaseRecord): {
  tableCount: number | null;
  rowCount: number | null;
} {
  if (!rec.schema) return { tableCount: null, rowCount: null };
  let rowCount: number | null = null;
  for (const t of rec.schema.tables) {
    if (t.rowCount !== undefined) rowCount = (rowCount ?? 0) + t.rowCount;
  }
  return { tableCount: rec.schema.tables.length, rowCount };
}
