import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { deleteDataset, NotFoundError, replaceFile, updateDataset } from '../src/publish.js';
import type { Session } from '../src/session.js';

const DID = 'did:plc:owner';
const SPACE = 'did:space:abc';

const fullRecord = () => ({
  $type: 'work.dbshare.database',
  file: { $type: 'blob', ref: { $link: 'bafyold' }, mimeType: 'application/vnd.apache.parquet', size: 4 },
  fileType: 'parquet',
  title: 'Original',
  description: 'keep me',
  license: 'MIT',
  examples: [{ label: 'ex', sql: 'SELECT 1' }],
  schema: { tables: [{ name: 'data', columns: [{ name: 'a', type: 'INTEGER' }] }] },
  createdAt: '2026-01-01T00:00:00.000Z',
});

function fakeSession(opts: { where: 'public' | 'private' | 'nowhere'; record?: Record<string, unknown> }) {
  const calls: { nsid: string; params?: unknown }[] = [];
  const record = opts.record ?? fullRecord();
  const agent = {
    com: {
      atproto: {
        repo: {
          getRecord: async (params: unknown) => {
            calls.push({ nsid: 'repo.getRecord', params });
            if (opts.where !== 'public') throw new Error('RecordNotFound');
            return { data: { uri: 'at://x/y/z', cid: 'c', value: record } };
          },
          putRecord: async (params: unknown) => {
            calls.push({ nsid: 'repo.putRecord', params });
            return { data: { uri: 'at://x/y/z', cid: 'c2' } };
          },
          deleteRecord: async (params: unknown) => {
            calls.push({ nsid: 'repo.deleteRecord', params });
            return { data: {} };
          },
          uploadBlob: async () => {
            calls.push({ nsid: 'uploadBlob' });
            return {
              data: { blob: { $type: 'blob', ref: { $link: 'bafynew' }, mimeType: 'application/vnd.apache.parquet', size: 9 } },
            };
          },
        },
        space: {
          listSpaces: async () => ({ data: { spaces: [{ space: SPACE }] } }),
          getRecord: async (params: unknown) => {
            calls.push({ nsid: 'space.getRecord', params });
            if (opts.where !== 'private') throw new Error('RecordNotFound');
            return { data: { uri: 'at://x/y/z', cid: 'c', value: record } };
          },
          putRecord: async (params: unknown) => {
            calls.push({ nsid: 'space.putRecord', params });
            return { data: { uri: 'at://x/y/z', cid: 'c2' } };
          },
          deleteRecord: async (params: unknown) => {
            calls.push({ nsid: 'space.deleteRecord', params });
            return { data: {} };
          },
        },
      },
    },
  };
  const session: Session = { agent: agent as never, did: DID, pds: 'https://p.test', handle: 'owner.test' };
  return { session, calls };
}

const putValue = (calls: { nsid: string; params?: unknown }[], nsid = 'repo.putRecord') =>
  (calls.find((c) => c.nsid === nsid)!.params as { record: Record<string, unknown> }).record;

describe('updateDataset', () => {
  it('title-only update preserves description, license, examples, schema', async () => {
    const { session, calls } = fakeSession({ where: 'public' });
    await updateDataset(session, { ref: '@owner.test/3abc', title: 'Renamed' });
    const v = putValue(calls);
    expect(v).toMatchObject({
      title: 'Renamed',
      description: 'keep me',
      license: 'MIT',
      examples: [{ label: 'ex', sql: 'SELECT 1' }],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(v.schema).toBeDefined();
    expect(v.file).toMatchObject({ ref: { $link: 'bafyold' } });
  });

  it('empty string clears description; [] clears examples', async () => {
    const { session, calls } = fakeSession({ where: 'public' });
    await updateDataset(session, { ref: '@owner.test/3abc', description: '', examples: [] });
    const v = putValue(calls);
    expect(v.description).toBeUndefined();
    expect(v.examples).toBeUndefined();
    expect(v.title).toBe('Original');
  });

  it('title cannot be cleared', async () => {
    const { session } = fakeSession({ where: 'public' });
    await expect(updateDataset(session, { ref: '@owner.test/3abc', title: '' })).rejects.toThrow(
      /title/i,
    );
  });

  it('foreign ref is not_found without touching the PDS', async () => {
    const { session, calls } = fakeSession({ where: 'public' });
    await expect(updateDataset(session, { ref: '@other.test/3abc', title: 'X' })).rejects.toThrow(
      NotFoundError,
    );
    expect(calls).toHaveLength(0);
  });

  it('private record routes through space.putRecord', async () => {
    const { session, calls } = fakeSession({ where: 'private' });
    await updateDataset(session, { ref: '@owner.test/3priv', title: 'New' });
    expect(calls.some((c) => c.nsid === 'space.putRecord')).toBe(true);
    expect(calls.some((c) => c.nsid === 'repo.putRecord')).toBe(false);
  });
});

describe('replaceFile', () => {
  let parquetPath: string;
  let sqlitePath: string;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dbshare-mcp-mg-'));
    parquetPath = join(dir, 'new.parquet');
    sqlitePath = join(dir, 'new.sqlite');
    const { DuckDBInstance } = await import('@duckdb/node-api');
    const inst = await DuckDBInstance.create(':memory:');
    const conn = await inst.connect();
    await conn.run('CREATE TABLE t AS SELECT 2 AS b');
    await conn.run(`COPY t TO '${parquetPath}' (FORMAT parquet)`);
    await conn.run(`ATTACH '${sqlitePath}' AS sq (TYPE sqlite)`);
    await conn.run('CREATE TABLE sq.t AS SELECT 2 AS b');
    await conn.run('DETACH sq');
    conn.closeSync();
    inst.closeSync();
  }, 30_000);

  it('replace with a different format errors naming both types', async () => {
    const { session } = fakeSession({ where: 'public' });
    await expect(replaceFile(session, { ref: '@owner.test/3abc', filePath: sqlitePath })).rejects.toThrow(
      /sqlite.*parquet|parquet.*sqlite/is,
    );
  });

  it('carries metadata forward and swaps the blob', async () => {
    const { session, calls } = fakeSession({ where: 'public' });
    await replaceFile(session, { ref: '@owner.test/3abc', filePath: parquetPath });
    const v = putValue(calls);
    expect(v.file).toMatchObject({ ref: { $link: 'bafynew' } });
    expect(v).toMatchObject({ title: 'Original', description: 'keep me', license: 'MIT' });
  });
});

describe('deleteDataset', () => {
  it('private delete routes through space.deleteRecord', async () => {
    const { session, calls } = fakeSession({ where: 'private' });
    await deleteDataset(session, { ref: '@owner.test/3priv' });
    expect(calls.some((c) => c.nsid === 'space.deleteRecord')).toBe(true);
    expect(calls.some((c) => c.nsid === 'repo.deleteRecord')).toBe(false);
  });

  it('missing ref is not_found', async () => {
    const { session } = fakeSession({ where: 'nowhere' });
    await expect(deleteDataset(session, { ref: '@owner.test/3gone' })).rejects.toThrow(NotFoundError);
  });
});
