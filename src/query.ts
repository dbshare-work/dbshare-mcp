import { config } from './config.js';
import { downloadCapped, removeTmp, resolveOneRedirect } from './download.js';
import { runQuery, type QueryResult } from './engine.js';
import type { DatasetMeta } from './http.js';

const KINDS = new Set(['duckdb', 'parquet', 'sqlite']);

/** Route a resolved dataset to the engine. Public parquet/duckdb attach
 * remotely (302 pre-resolved so DuckDB talks straight to the PDS); sqlite —
 * and anything already on disk (private path, Task 6) — attaches a local
 * file. Tmp files are always removed. */
export async function queryDataset(
  meta: DatasetMeta & { localPath?: string },
  sql: string,
  opts: { maxRows?: number; onTmpFile?: (p: string) => void } = {},
): Promise<QueryResult> {
  if (!KINDS.has(meta.fileType)) throw new Error(`unsupported fileType: ${meta.fileType}`);
  const kind = meta.fileType as 'duckdb' | 'parquet' | 'sqlite';
  const cfg = config();
  const common = { maxRows: opts.maxRows, allowLocal: cfg.allowLocal };

  if (meta.localPath) {
    return runQuery({ kind, location: meta.localPath }, sql, common);
  }
  if (!meta.downloadUrl) throw new Error('dataset has no download URL');

  const viaTmpFile = async () => {
    const path = await downloadCapped(meta.downloadUrl!, cfg.maxDownloadBytes);
    opts.onTmpFile?.(path);
    try {
      return await runQuery({ kind, location: path }, sql, common);
    } finally {
      await removeTmp(path);
    }
  };

  if (kind === 'sqlite') return viaTmpFile();

  const direct = await resolveOneRedirect(meta.downloadUrl);
  try {
    return await runQuery({ kind, location: direct }, sql, common);
  } catch (e) {
    // Remote attach needs cooperative hosts; PDS getBlob answers DuckDB's
    // ".wal" probe with HTTP 400 (unknown XRPC method), and some hosts lack
    // range support. Only transport-level failures fall back to a capped
    // download — SQL errors surface unchanged.
    if (e instanceof Error && /HTTP Error|IO Error/i.test(e.message)) {
      return viaTmpFile();
    }
    throw e;
  }
}
