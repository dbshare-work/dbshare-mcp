import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { uploadDataset } from '../src/publish.js';
import type { Session } from '../src/session.js';

const DID = 'did:plc:owner';
const SPACE = 'did:space:abc';
const BLOB = { $type: 'blob', ref: { $link: 'bafynew' }, mimeType: 'application/vnd.apache.parquet', size: 4 };

let parquetPath: string;
let bogusPath: string;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbshare-mcp-pub-'));
  parquetPath = join(dir, 'data.parquet');
  bogusPath = join(dir, 'claims.parquet');
  writeFileSync(bogusPath, 'not a parquet at all');
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  await conn.run("CREATE TABLE t AS SELECT 1 AS a");
  await conn.run(`COPY t TO '${parquetPath}' (FORMAT parquet)`);
  conn.closeSync();
  inst.closeSync();
}, 30_000);

/** Public surface: repo.uploadBlob + repo.createRecord. Private surface adds
 * space.*; repo.createRecord is absent in the private fake so any private
 * publish that touches the public repo crashes structurally. */
function fakeSession(kind: 'public' | 'private') {
  const calls: { nsid: string; params?: unknown }[] = [];
  const repo: Record<string, unknown> = {
    uploadBlob: async () => {
      calls.push({ nsid: 'uploadBlob' });
      return { data: { blob: BLOB } };
    },
  };
  if (kind === 'public') {
    repo.createRecord = async (params: unknown) => {
      calls.push({ nsid: 'repo.createRecord', params });
      return { data: { uri: `at://${DID}/work.dbshare.database/3newrkey`, cid: 'c' } };
    };
  }
  const agent = {
    com: {
      atproto: {
        repo,
        space: {
          listSpaces: async () => ({ data: { spaces: [{ space: SPACE }] } }),
          createRecord: async (params: unknown) => {
            calls.push({ nsid: 'space.createRecord', params });
            return { data: { uri: `at://${DID}/work.dbshare.database/3privrkey`, cid: 'c' } };
          },
        },
      },
    },
  };
  const session: Session = { agent: agent as never, did: DID, pds: 'https://p.test', handle: 'owner.test' };
  return { session, calls };
}

describe('uploadDataset', () => {
  it('refuses a sniff mismatch with the web wording', async () => {
    const { session } = fakeSession('public');
    await expect(
      uploadDataset(session, { filePath: bogusPath, title: 'X', visibility: 'public' }),
    ).rejects.toThrow(/Unrecognized file|does not match its/);
  });

  it('publishes public with a lexicon-shaped record and extracted schema', async () => {
    const { session, calls } = fakeSession('public');
    const out = await uploadDataset(session, {
      filePath: parquetPath,
      title: 'My Parquet',
      description: 'd',
      visibility: 'public',
    });
    expect(out).toMatchObject({ visibility: 'public' });
    expect(out.ref.endsWith('/3newrkey')).toBe(true);
    expect(out.pageUrl).toContain('/3newrkey');
    const rec = (calls.find((c) => c.nsid === 'repo.createRecord')!.params as { record: Record<string, unknown> }).record;
    expect(rec).toMatchObject({
      $type: 'work.dbshare.database',
      file: BLOB,
      fileType: 'parquet',
      title: 'My Parquet',
      description: 'd',
    });
    expect(typeof rec.createdAt).toBe('string');
    expect(rec.schema).toMatchObject({ tables: [{ name: 'data' }] });
  });

  it('schema failure still publishes', async () => {
    const { session, calls } = fakeSession('public');
    const out = await uploadDataset(
      session,
      { filePath: parquetPath, title: 'No Schema', visibility: 'public' },
      async () => {
        throw new Error('extractor exploded');
      },
    );
    expect(out.ref.endsWith('/3newrkey')).toBe(true);
    const rec = (calls.find((c) => c.nsid === 'repo.createRecord')!.params as { record: Record<string, unknown> }).record;
    expect(rec.schema).toBeUndefined();
  });

  it('private upload never calls repo.createRecord and returns no pageUrl', async () => {
    const { session, calls } = fakeSession('private');
    const out = await uploadDataset(session, {
      filePath: parquetPath,
      title: 'Secret',
      visibility: 'private',
    });
    expect(out.visibility).toBe('private');
    expect(out.pageUrl).toBeUndefined();
    expect(calls.some((c) => c.nsid === 'space.createRecord')).toBe(true);
  });
});
