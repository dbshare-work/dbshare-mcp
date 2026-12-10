export const MIME = {
  duckdb: 'application/x-duckdb',
  parquet: 'application/vnd.apache.parquet',
  sqlite: 'application/x-sqlite3',
} as const;

const SQLITE_MAGIC = new TextEncoder().encode('SQLite format 3\0'); // 16 bytes

export function sniffFileType(bytes: Uint8Array): 'duckdb' | 'parquet' | 'sqlite' | null {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x41 && bytes[2] === 0x52 && bytes[3] === 0x31) {
    return 'parquet'; // "PAR1"
  }
  if (bytes.length >= 12 && bytes[8] === 0x44 && bytes[9] === 0x55 && bytes[10] === 0x43 && bytes[11] === 0x4b) {
    return 'duckdb'; // "DUCK" at offset 8
  }
  if (bytes.length >= SQLITE_MAGIC.length && SQLITE_MAGIC.every((b, i) => bytes[i] === b)) {
    return 'sqlite';
  }
  return null;
}
