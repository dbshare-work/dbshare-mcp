import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runQuery, extractSchema, type EngineSource } from '../src/engine.js';

// Fixtures are built once by DuckDB itself: a .duckdb database, a parquet
// export of it, a sqlite export of it, and a loose CSV used to probe lockdown.
let dir: string;
let duckdbPath: string;
let parquetPath: string;
let sqlitePath: string;
let csvPath: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dbshare-mcp-fixtures-'));
  duckdbPath = join(dir, 'fix.duckdb');
  parquetPath = join(dir, 'fix.parquet');
  sqlitePath = join(dir, 'fix.sqlite');
  csvPath = join(dir, 'loose.csv');
  writeFileSync(csvPath, 'a,b\n1,2\n');
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const inst = await DuckDBInstance.create(duckdbPath);
  const conn = await inst.connect();
  await conn.run("CREATE TABLE people (name VARCHAR, age INTEGER)");
  await conn.run("INSERT INTO people VALUES ('ada', 36), ('grace', 85), ('alan', 41)");
  await conn.run(`COPY people TO '${parquetPath}' (FORMAT parquet)`);
  await conn.run(`ATTACH '${sqlitePath}' AS sq (TYPE sqlite)`);
  await conn.run('CREATE TABLE sq.people AS SELECT * FROM people');
  await conn.run('DETACH sq');
  conn.closeSync();
  inst.closeSync();
}, 30_000);

const src = (kind: EngineSource['kind'], location: string): EngineSource => ({ kind, location });

describe('runQuery', () => {
  it('parquet source exposes a view named data', async () => {
    const out = await runQuery(src('parquet', parquetPath), 'SELECT count(*) AS n FROM data', {});
    expect(out.columns).toEqual(['n']);
    expect(Number(out.rows[0][0])).toBe(3);
  });

  it('duckdb source attaches as shared', async () => {
    const out = await runQuery(
      src('duckdb', duckdbPath),
      'SELECT name FROM shared.people ORDER BY name LIMIT 1',
      {},
    );
    expect(out.rows[0][0]).toBe('ada');
  });

  it('sqlite source attaches as shared', async () => {
    const out = await runQuery(
      src('sqlite', sqlitePath),
      'SELECT count(*) AS n FROM shared.people',
      {},
    );
    expect(Number(out.rows[0][0])).toBe(3);
  });

  it('returns JSON-serializable rows (no BigInt leaks from count/aggregates)', async () => {
    const out = await runQuery(src('duckdb', duckdbPath), 'SELECT count(*) AS n, max(age) AS m FROM people', {});
    expect(() => JSON.stringify(out)).not.toThrow();
    expect(out.rows[0][0]).toBe(3);
  });

  it('caps rows at maxRows and flags truncated', async () => {
    const out = await runQuery(src('duckdb', duckdbPath), 'SELECT * FROM people', { maxRows: 2 });
    expect(out.rows.length).toBe(2);
    expect(out.truncated).toBe(true);
  });

  it('refuses local file reads when allowLocal is false', async () => {
    await expect(
      runQuery(src('duckdb', duckdbPath), `SELECT * FROM read_csv('${csvPath}')`, {
        allowLocal: false,
      }),
    ).rejects.toThrow(/disabled|denied|not allowed|permission/i);
  });

  it('refuses remote URL reads from SQL over a local source (no exfiltration channel)', async () => {
    await expect(
      runQuery(src('duckdb', duckdbPath), "SELECT * FROM read_csv('https://127.0.0.1:1/x.csv')", {
        allowLocal: false,
      }),
    ).rejects.toThrow(/disabled by configuration/i);
  });

  it('refuses INSTALL over a local source', async () => {
    await expect(
      runQuery(src('duckdb', duckdbPath), 'INSTALL spatial', { allowLocal: false }),
    ).rejects.toThrow(/disabled by configuration|disabled through configuration/i);
  });

  it('attaches sqlite read-only: INSERT from SQL is refused', async () => {
    await expect(
      runQuery(src('sqlite', sqlitePath), "INSERT INTO shared.people VALUES ('eve', 1)", {}),
    ).rejects.toThrow(/read.?only/i);
  });

  it('permits local file reads when allowLocal is true', async () => {
    const out = await runQuery(
      src('duckdb', duckdbPath),
      `SELECT * FROM read_csv('${csvPath}')`,
      { allowLocal: true },
    );
    expect(out.rows.length).toBe(1);
  });
});

describe('result payload caps', () => {
  it('caps the serialized payload, not just the row count', async () => {
    const out = await runQuery(
      src('duckdb', duckdbPath),
      "SELECT repeat('x', 100000) AS big FROM range(200)",
      { maxRows: 200 },
    );
    expect(JSON.stringify(out).length).toBeLessThan(1_500_000);
    expect(out.truncated).toBe(true);
  });

  it('truncates an oversized single cell instead of returning it whole', async () => {
    const out = await runQuery(src('duckdb', duckdbPath), "SELECT repeat('y', 100000) AS c", {});
    const cell = String(out.rows[0][0]);
    expect(cell.length).toBeLessThan(20_000);
    expect(cell).toContain('…');
  });
});

describe('extractSchema', () => {
  it('captures tables, columns, and rowCount in the lexicon shape', async () => {
    const schema = await extractSchema(src('duckdb', duckdbPath));
    expect(schema).not.toBeNull();
    const t = schema!.tables.find((t) => t.name === 'people')!;
    expect(t.rowCount).toBe(3);
    expect(t.columns).toEqual([
      { name: 'name', type: expect.any(String) },
      { name: 'age', type: expect.any(String) },
    ]);
  });
});
