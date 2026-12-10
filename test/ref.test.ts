import { describe, expect, it } from 'vitest';
import { parseRef } from '../src/ref.js';
import { getDatasetPublic } from '../src/http.js';

describe('parseRef', () => {
  const want = { id: 'alice.test', rkey: '3abc' };

  it('normalizes all accepted forms identically', () => {
    expect(parseRef('@alice.test/3abc')).toEqual(want);
    expect(parseRef('alice.test/3abc')).toEqual(want);
    expect(parseRef('https://dbshare.work/@alice.test/3abc')).toEqual(want);
    expect(parseRef('https://dbshare.work/%40alice.test/3abc')).toEqual(want);
  });

  it('accepts DID refs', () => {
    expect(parseRef('did:plc:abc123/3abc')).toEqual({ id: 'did:plc:abc123', rkey: '3abc' });
  });

  it('rejects garbage', () => {
    expect(parseRef('')).toBeNull();
    expect(parseRef('no-slash')).toBeNull();
    expect(parseRef('https://example.com/other')).toBeNull();
    expect(parseRef('a/b/c')).toBeNull();
  });
});

describe('getDatasetPublic', () => {
  it('returns meta with visibility public', async () => {
    const meta = { did: 'did:plc:abc', rkey: '3abc', title: 'T', fileType: 'parquet' };
    const stub = (async (url: string | URL) => {
      expect(String(url)).toBe('https://dbshare.work/api/db/alice.test/3abc');
      return new Response(JSON.stringify(meta), { status: 200 });
    }) as typeof fetch;
    const out = await getDatasetPublic({ id: 'alice.test', rkey: '3abc' }, stub);
    expect(out).toMatchObject({ ...meta, visibility: 'public' });
  });

  it('returns null on 404', async () => {
    const stub = (async () =>
      new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })) as typeof fetch;
    expect(await getDatasetPublic({ id: 'x.test', rkey: 'y' }, stub)).toBeNull();
  });
});
