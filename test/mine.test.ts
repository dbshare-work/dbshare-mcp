import { describe, expect, it } from 'vitest';
import { listMyDatasets } from '../src/space.js';
import type { Session } from '../src/session.js';

const DID = 'did:plc:owner';
const SPACE = 'did:space:abc';

const rec = (title: string, createdAt: string, fileType = 'parquet') => ({
  file: { $type: 'blob', ref: { $link: `cid-${title}` }, mimeType: 'application/vnd.apache.parquet', size: 8 },
  fileType,
  title,
  createdAt,
});

function fakeSession(opts: { pub: { rkey: string; value: unknown }[]; priv: { rkey: string; cid: string; value: unknown }[] }) {
  const calls: string[] = [];
  const agent = {
    com: {
      atproto: {
        repo: {
          listRecords: async () => {
            calls.push('repo.listRecords');
            return {
              data: {
                records: opts.pub.map((r) => ({
                  uri: `at://${DID}/work.dbshare.database/${r.rkey}`,
                  cid: 'c',
                  value: r.value,
                })),
              },
            };
          },
        },
        space: {
          listSpaces: async () => {
            calls.push('space.listSpaces');
            return { data: { spaces: [{ space: SPACE }] } };
          },
          listRecords: async () => {
            calls.push('space.listRecords');
            return { data: { records: opts.priv } };
          },
        },
      },
    },
  };
  const session: Session = { agent: agent as never, did: DID, pds: 'https://p.test', handle: 'owner.test' };
  return { session, calls };
}

describe('listMyDatasets', () => {
  it('merges public and private, flags visibility, sorts createdAt desc', async () => {
    const { session } = fakeSession({
      pub: [{ rkey: 'p1', value: rec('Older Public', '2026-01-01T00:00:00.000Z') }],
      priv: [{ rkey: 'v1', cid: 'c1', value: rec('Newer Private', '2026-06-01T00:00:00.000Z') }],
    });
    const out = await listMyDatasets(session, { includePrivate: true });
    expect(out.map((d) => [d.title, d.visibility])).toEqual([
      ['Newer Private', 'private'],
      ['Older Public', 'public'],
    ]);
  });

  it('includePrivate:false skips space calls entirely', async () => {
    const { session, calls } = fakeSession({
      pub: [{ rkey: 'p1', value: rec('Pub', '2026-01-01T00:00:00.000Z') }],
      priv: [],
    });
    const out = await listMyDatasets(session, { includePrivate: false });
    expect(out).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith('space.'))).toHaveLength(0);
  });
});
