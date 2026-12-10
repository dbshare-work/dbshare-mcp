import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { downloadCapped, resolveOneRedirect } from '../src/download.js';
import { queryDataset } from '../src/query.js';

// Build one sqlite fixture; serve it (and a redirect to it) from a stub server.
let server: Server;
let base: string;
let sqliteBytes: Buffer;
let duckdbBytes: Buffer;
let parquetBytes: Buffer | undefined;
const hits: string[] = [];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbshare-mcp-qp-'));
  const sqlitePath = join(dir, 'fix.sqlite');
  const duckdbPath = join(dir, 'fix.duckdb');
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const dinst = await DuckDBInstance.create(duckdbPath);
  const dconn = await dinst.connect();
  await dconn.run("CREATE TABLE stages (name VARCHAR)");
  await dconn.run("INSERT INTO stages VALUES ('alpe'), ('ventoux')");
  dconn.closeSync();
  dinst.closeSync();
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  await conn.run(`ATTACH '${sqlitePath}' AS sq (TYPE sqlite)`);
  await conn.run("CREATE TABLE sq.notes (body VARCHAR)");
  await conn.run("INSERT INTO sq.notes VALUES ('hello'), ('world')");
  await conn.run('DETACH sq');
  conn.closeSync();
  inst.closeSync();
  sqliteBytes = readFileSync(sqlitePath);
  duckdbBytes = readFileSync(duckdbPath);

  server = createServer((req, res) => {
    hits.push(req.url!);
    if (req.url === '/dl/redirect') {
      res.writeHead(302, { Location: `${base}/blob/target` });
      res.end();
    } else if (req.url === '/fix.duckdb') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(duckdbBytes);
    } else if (req.url === '/r.parquet' && parquetBytes) {
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d+)?/.exec(range);
        const start = Number(m![1]);
        const end = m![2] ? Math.min(Number(m![2]), parquetBytes.length - 1) : parquetBytes.length - 1;
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${start}-${end}/${parquetBytes.length}`,
          'Content-Length': String(end - start + 1),
        });
        res.end(parquetBytes.subarray(start, end + 1));
      } else {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(parquetBytes.length),
        });
        res.end(parquetBytes);
      }
    } else if (req.url?.endsWith('.wal')) {
      // A PDS answers the ".wal" probe with 400 InvalidRequest (unknown XRPC
      // method), which DuckDB treats as fatal — unlike a plain 404.
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'InvalidRequest' }));
    } else if (req.url === '/blob/target' || req.url === '/plain.sqlite') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(sqliteBytes);
    } else if (req.url === '/huge') {
      res.writeHead(200, { 'Content-Length': String(10 * 1024 * 1024 * 1024) });
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
}, 30_000);

afterAll(() => server.close());

describe('downloadCapped', () => {
  it('downloads to a tmp file within the cap', async () => {
    const p = await downloadCapped(`${base}/plain.sqlite`, 10 * 1024 * 1024);
    expect(readFileSync(p).equals(sqliteBytes)).toBe(true);
  });

  it('oversized Content-Length errors before body read', async () => {
    await expect(downloadCapped(`${base}/huge`, 1024)).rejects.toThrow(/too large|exceeds/i);
  });
});

describe('resolveOneRedirect', () => {
  it('resolves a 302 to its target without following further', async () => {
    expect(await resolveOneRedirect(`${base}/dl/redirect`)).toBe(`${base}/blob/target`);
    expect(await resolveOneRedirect(`${base}/plain.sqlite`)).toBe(`${base}/plain.sqlite`);
  });
});

describe('queryDataset (public)', () => {
  const meta = (fileType: string, downloadUrl: string) => ({
    did: 'did:plc:abc',
    rkey: '3abc',
    title: 'T',
    fileType,
    downloadUrl,
    visibility: 'public' as const,
  });

  it('remote parquet queries through the lazy view after lockdown (httpfs preloaded)', async () => {
    // The remote-source lockdown must not strand the lazy view: httpfs has to
    // be loaded BEFORE autoinstall is disabled, or the first read fails.
    const { DuckDBInstance } = await import('@duckdb/node-api');
    const dir = mkdtempSync(join(tmpdir(), 'dbshare-mcp-rp-'));
    const p = join(dir, 'r.parquet');
    const inst = await DuckDBInstance.create(':memory:');
    const conn = await inst.connect();
    await conn.run('CREATE TABLE t AS SELECT 42 AS answer');
    await conn.run(`COPY t TO '${p}' (FORMAT parquet)`);
    conn.closeSync();
    inst.closeSync();
    parquetBytes = readFileSync(p);
    const out = await queryDataset(meta('parquet', `${base}/r.parquet`), 'SELECT answer FROM data', {});
    expect(Number(out.rows[0][0])).toBe(42);
  });

  it('duckdb ref survives a host without range/wal support (download fallback)', async () => {
    const out = await queryDataset(
      meta('duckdb', `${base}/fix.duckdb`),
      'SELECT count(*) AS n FROM shared.stages',
      {},
    );
    expect(Number(out.rows[0][0])).toBe(2);
  });

  it('sqlite ref downloads via redirect then queries, and removes the tmp file', async () => {
    let tmpSeen: string | undefined;
    const out = await queryDataset(meta('sqlite', `${base}/dl/redirect`), 'SELECT count(*) AS n FROM shared.notes', {
      onTmpFile: (p: string) => (tmpSeen = p),
    });
    expect(Number(out.rows[0][0])).toBe(2);
    expect(hits).toContain('/blob/target');
    expect(tmpSeen).toBeDefined();
    expect(existsSync(tmpSeen!)).toBe(false);
  });
});
