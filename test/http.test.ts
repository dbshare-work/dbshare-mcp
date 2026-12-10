import { afterEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { searchDatasets } from '../src/http.js';

const PAGE = {
  items: [
    {
      did: 'did:plc:abc',
      handle: 'alice.test',
      rkey: '3abc',
      title: 'T',
      description: null,
      fileType: 'parquet',
      sizeBytes: 10,
      tableCount: 1,
      createdAt: '2026-01-01T00:00:00Z',
    },
  ],
  nextCursor: 'c2',
};

function stubFetch(capture: { url?: string }) {
  return async (url: string | URL) => {
    capture.url = String(url);
    return new Response(JSON.stringify(PAGE), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

afterEach(() => {
  delete process.env.DBSHARE_SERVICE_URL;
});

describe('config', () => {
  it('defaults serviceUrl to https://dbshare.work', () => {
    expect(config().serviceUrl).toBe('https://dbshare.work');
  });
});

describe('searchDatasets', () => {
  it('builds the explore URL with q/type/cursor and returns items+nextCursor verbatim', async () => {
    const cap: { url?: string } = {};
    const page = await searchDatasets(
      { q: 'tour de', type: 'duckdb', cursor: 'abc' },
      stubFetch(cap) as typeof fetch,
    );
    const u = new URL(cap.url!);
    expect(u.origin).toBe('https://dbshare.work');
    expect(u.pathname).toBe('/api/explore');
    expect(u.searchParams.get('q')).toBe('tour de');
    expect(u.searchParams.get('type')).toBe('duckdb');
    expect(u.searchParams.get('cursor')).toBe('abc');
    expect(page).toEqual(PAGE);
  });

  it('omits empty params', async () => {
    const cap: { url?: string } = {};
    await searchDatasets({}, stubFetch(cap) as typeof fetch);
    expect(new URL(cap.url!).search).toBe('');
  });
});
