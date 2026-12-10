import {
  SCHEMA_COLUMNS_MAX,
  SCHEMA_TABLES_MAX,
  type SchemaField,
  type SchemaFieldTable,
} from './shared/lexicon.js';

export interface EngineSource {
  kind: 'duckdb' | 'parquet' | 'sqlite';
  location: string; // https URL or local path
}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
}

export const MAX_ROWS_DEFAULT = 200;
export const MAX_ROWS_HARD_CAP = 10_000;
/** Soft cap on the serialized result: rows past it are dropped (truncated=true). */
export const MAX_RESULT_BYTES = 1_000_000;
/** A single cell never exceeds this many characters. */
export const MAX_CELL_CHARS = 8_192;

const q = (s: string) => s.replace(/'/g, "''");

/** DuckDB hands back BigInt for 64-bit integers and rich objects for
 * temporal/decimal types; results must survive JSON.stringify. */
function jsonSafe(v: unknown): unknown {
  if (typeof v === 'bigint') {
    return v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : v.toString();
  }
  if (typeof v === 'string') {
    return v.length > MAX_CELL_CHARS ? `${v.slice(0, MAX_CELL_CHARS)}…[cell truncated]` : v;
  }
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Date) return v.toISOString();
  // DuckDB value wrappers (DECIMAL, TIMESTAMP, LIST, …) all stringify sensibly.
  const s = String(v);
  return s.length > MAX_CELL_CHARS ? `${s.slice(0, MAX_CELL_CHARS)}…[cell truncated]` : s;
}

/** Open a fresh in-memory DuckDB, attach the source under the web console's
 * names (duckdb/sqlite → `shared`, parquet → view `data`), then lock the
 * session down before any caller SQL runs. */
async function openSession(src: EngineSource, allowLocal: boolean) {
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  try {
    if (src.kind === 'parquet') {
      // Remote parquet stays a lazy view (httpfs range reads survive the
      // lockdown, which only disables LocalFileSystem). A local parquet file
      // would be read lazily AFTER lockdown and fail, so materialize it —
      // local parquet only arrives via capped downloads, so this is bounded.
      if (/^https?:\/\//i.test(src.location) || allowLocal) {
        await conn.run(`CREATE VIEW data AS SELECT * FROM read_parquet('${q(src.location)}')`);
      } else {
        await conn.run(`CREATE TABLE data AS SELECT * FROM read_parquet('${q(src.location)}')`);
      }
    } else if (src.kind === 'duckdb') {
      await conn.run(`ATTACH '${q(src.location)}' AS shared (READ_ONLY)`);
      await conn.run('USE shared');
    } else {
      await conn.run(`ATTACH '${q(src.location)}' AS shared (TYPE sqlite, READ_ONLY)`);
      await conn.run('USE shared');
    }
    // Lockdown AFTER attach: stored examples are stranger-authored SQL.
    // Local sources get the full posture (no filesystem, no network, no
    // extension installs). Remote sources must keep httpfs reads working, so
    // they lose the local filesystem and extension installs instead — load
    // httpfs BEFORE disabling autoinstall or the lazy view strands itself.
    const remote = /^https?:\/\//i.test(src.location);
    if (!allowLocal) {
      if (remote) {
        await conn.run('INSTALL httpfs');
        await conn.run('LOAD httpfs');
        await conn.run("SET disabled_filesystems='LocalFileSystem'");
        await conn.run('SET autoinstall_known_extensions=false');
        await conn.run('SET allow_community_extensions=false');
      } else {
        // enable_external_access=false blocks NEW file/URL opens (read_csv,
        // ATTACH, INSTALL) while the already-attached database keeps its
        // access — disabled_filesystems would strand the sqlite scanner's
        // lazy reads of the attached file itself.
        await conn.run('SET enable_external_access=false');
      }
    }
    await conn.run('SET lock_configuration=true');
    return { inst, conn };
  } catch (e) {
    conn.closeSync();
    inst.closeSync();
    throw e;
  }
}

export async function runQuery(
  src: EngineSource,
  sql: string,
  opts: { maxRows?: number; allowLocal?: boolean },
): Promise<QueryResult> {
  const maxRows = Math.min(Math.max(1, opts.maxRows ?? MAX_ROWS_DEFAULT), MAX_ROWS_HARD_CAP);
  const { inst, conn } = await openSession(src, opts.allowLocal ?? false);
  try {
    const reader = await conn.runAndReadUntil(sql, maxRows + 1);
    const columns = reader.columnNames();
    const all = reader.getRows();
    let truncated = all.length > maxRows;
    const rows: unknown[][] = [];
    let bytes = 0;
    for (const r of all.slice(0, maxRows)) {
      const safe = r.map(jsonSafe);
      bytes += JSON.stringify(safe).length;
      if (bytes > MAX_RESULT_BYTES && rows.length > 0) {
        truncated = true;
        break;
      }
      rows.push(safe);
    }
    return { columns, rows, truncated };
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

/** Publish-time schema capture, same shape and caps as the web extractor
 * (src/web/lib/duck.ts): never throws, null when nothing usable. */
export async function extractSchema(src: EngineSource): Promise<SchemaField | null> {
  try {
    const { inst, conn } = await openSession(src, true);
    try {
      const listSql =
        src.kind === 'parquet'
          ? "SELECT 'data' AS tbl"
          : "SELECT table_name AS tbl FROM information_schema.tables WHERE table_catalog = 'shared' ORDER BY table_name";
      const names = (await (await conn.runAndReadAll(listSql)).getRows()).map((r) => String(r[0]));
      const out: SchemaField = {
        tables: [],
        ...(names.length > SCHEMA_TABLES_MAX ? { truncated: true } : {}),
      };
      for (const name of names.slice(0, SCHEMA_TABLES_MAX)) {
        const colsReader = await conn.runAndReadAll(
          `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = '${q(name)}' ORDER BY ordinal_position`,
        );
        const cols = colsReader.getRows().map((r) => ({ name: String(r[0]), type: String(r[1]) }));
        const entry: SchemaFieldTable = { name, columns: cols.slice(0, SCHEMA_COLUMNS_MAX) };
        if (cols.length > SCHEMA_COLUMNS_MAX) out.truncated = true;
        try {
          const n = Number(
            (await (await conn.runAndReadAll(`SELECT count(*) FROM "${name.replace(/"/g, '""')}"`)).getRows())[0][0],
          );
          if (Number.isSafeInteger(n) && n >= 0) entry.rowCount = n;
        } catch {
          // uncountable table: omit rowCount
        }
        out.tables.push(entry);
      }
      return out.tables.length > 0 ? out : null;
    } finally {
      conn.closeSync();
      inst.closeSync();
    }
  } catch {
    return null;
  }
}
