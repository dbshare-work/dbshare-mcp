import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ensurePersonalSpace,
  fetchPrivateRecord,
  findPersonalSpace,
  listPrivateDatasets,
  privateBlobToTmp,
  PRIVATE_FETCH_CAP_BYTES,
  resolveDataset,
} from '../src/space.js';
import { removeTmp } from '../src/download.js';
import type { Session } from '../src/session.js';

const DID = 'did:plc:owner';
const SPACE = 'did:space:abc';

const REC = {
  file: { $type: 'blob', ref: { $link: 'bafyblob1' }, mimeType: 'application/x-sqlite3', size: 64 },
  fileType: 'sqlite',
  title: 'Private One',
  createdAt: '2026-12-01T00:00:00.000Z',
};

type Call = { nsid: string; params: unknown };

function fakeSession(opts: {
  spaces?: { space: string }[];
  createSpaceError?: Error;
  spacesAfterCreateFail?: { space: string }[];
  records?: { rkey: string; cid: string; value?: unknown }[];
  blobBytes?: Uint8Array;
}) {
  const calls: Call[] = [];
  let listCount = 0;
  const agent = {
    com: {
      atproto: {
        space: {
          listSpaces: async (params: unknown) => {
            calls.push({ nsid: 'listSpaces', params });
            listCount += 1;
            const spaces =
              listCount > 1 && opts.spacesAfterCreateFail
                ? opts.spacesAfterCreateFail
                : (opts.spaces ?? []);
            return { data: { spaces } };
          },
          createSpace: async (params: unknown) => {
            calls.push({ nsid: 'createSpace', params });
            if (opts.createSpaceError) throw opts.createSpaceError;
            return { data: { space: SPACE } };
          },
          listRecords: async (params: unknown) => {
            calls.push({ nsid: 'listRecords', params });
            return { data: { records: opts.records ?? [] } };
          },
          getRecord: async (params: unknown) => {
            calls.push({ nsid: 'getRecord', params });
            const p = params as { rkey: string };
            const hit = (opts.records ?? []).find((r) => r.rkey === p.rkey);
            if (!hit) throw new Error('RecordNotFound');
            return { data: { uri: `at://x/work.dbshare.database/${p.rkey}`, cid: hit.cid, value: hit.value } };
          },
          getBlob: async (params: unknown) => {
            calls.push({ nsid: 'getBlob', params });
            return { data: opts.blobBytes ?? new Uint8Array([1, 2, 3]) };
          },
        },
      },
    },
  };
  const session: Session = { agent: agent as never, did: DID, pds: 'https://p.test', handle: 'owner.test' };
  return { session, calls };
}

describe('personal space', () => {
  it('ensurePersonalSpace pins skey self and the personalspace policy', async () => {
    const { session, calls } = fakeSession({ spaces: [] });
    const space = await ensurePersonalSpace(session);
    expect(space).toBe(SPACE);
    const create = calls.find((c) => c.nsid === 'createSpace')!;
    expect(create.params).toMatchObject({
      spaceType: 'work.dbshare.space',
      skey: 'self',
      policy: { $type: 'com.atproto.personalspace.policy' },
    });
  });

  it('create-race recovers by re-listing', async () => {
    const { session } = fakeSession({
      spaces: [],
      createSpaceError: new Error('AlreadyExists'),
      spacesAfterCreateFail: [{ space: SPACE }],
    });
    expect(await ensurePersonalSpace(session)).toBe(SPACE);
  });

  it('findPersonalSpace returns null without a space', async () => {
    const { session } = fakeSession({ spaces: [] });
    expect(await findPersonalSpace(session)).toBeNull();
  });
});

describe('privateBlobToTmp', () => {
  it('refuses declaredSize over the cap before fetching', async () => {
    const { session, calls } = fakeSession({ spaces: [{ space: SPACE }] });
    await expect(
      privateBlobToTmp(session, SPACE, 'bafyblob1', PRIVATE_FETCH_CAP_BYTES + 1),
    ).rejects.toThrow(/too large/i);
    expect(calls.filter((c) => c.nsid === 'getBlob')).toHaveLength(0);
  });

  it('writes blob bytes to a tmp file', async () => {
    const bytes = new Uint8Array([7, 7, 7, 7]);
    const { session } = fakeSession({ spaces: [{ space: SPACE }], blobBytes: bytes });
    const path = await privateBlobToTmp(session, SPACE, 'bafyblob1', 4);
    expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
    await removeTmp(path);
    expect(existsSync(path)).toBe(false);
  });
});

describe('listPrivateDatasets', () => {
  it('skips hostile records and keeps valid ones', async () => {
    const { session } = fakeSession({
      spaces: [{ space: SPACE }],
      records: [
        { rkey: 'good', cid: 'c1', value: REC },
        { rkey: 'bad', cid: 'c2', value: { title: 42 } },
      ],
    });
    const out = await listPrivateDatasets(session);
    expect(out.map((d) => d.rkey)).toEqual(['good']);
    expect(out[0].visibility).toBe('private');
  });
});

describe('resolveDataset', () => {
  const publicMiss = (async () => new Response('{"error":"not_found"}', { status: 404 })) as typeof fetch;

  it('unauthed private ref yields the same not_found as a bogus rkey', async () => {
    const miss = await resolveDataset({ id: 'owner.test', rkey: 'real-private' }, null, publicMiss);
    const bogus = await resolveDataset({ id: 'owner.test', rkey: 'zzz-bogus' }, null, publicMiss);
    expect(miss).toEqual(bogus);
    expect(miss).toBeNull();
  });

  it('a public hit never invokes the session provider (no login for public lookups)', async () => {
    const publicHit = (async () =>
      new Response(JSON.stringify({ did: 'did:plc:x', rkey: 'r', title: 'T', fileType: 'parquet' }), {
        status: 200,
      })) as typeof fetch;
    const provider = async () => {
      throw new Error('provider must not be called on a public hit');
    };
    const meta = await resolveDataset({ id: 'anyone.test', rkey: 'r' }, provider, publicHit);
    expect(meta).toMatchObject({ visibility: 'public' });
  });

  it('a public miss invokes the provider and resolves the private record', async () => {
    const { session } = fakeSession({
      spaces: [{ space: SPACE }],
      records: [{ rkey: 'real-private', cid: 'c1', value: REC }],
    });
    const meta = await resolveDataset(
      { id: 'owner.test', rkey: 'real-private' },
      async () => session,
      publicMiss,
    );
    expect(meta).toMatchObject({ visibility: 'private' });
  });

  it('authed owner ref resolves privately without downloadUrl/pageUrl', async () => {
    const { session } = fakeSession({
      spaces: [{ space: SPACE }],
      records: [{ rkey: 'real-private', cid: 'c1', value: REC }],
    });
    const meta = await resolveDataset({ id: 'owner.test', rkey: 'real-private' }, session, publicMiss);
    expect(meta).toMatchObject({ visibility: 'private', title: 'Private One', fileType: 'sqlite' });
    expect(meta!.downloadUrl).toBeUndefined();
    expect(meta!.pageUrl).toBeUndefined();
    expect(meta!.space).toBe(SPACE);
    expect(meta!.cid).toBe('bafyblob1');
  });

  it('authed ref for someone else does not touch space endpoints', async () => {
    const { session, calls } = fakeSession({ spaces: [{ space: SPACE }] });
    const meta = await resolveDataset({ id: 'other.test', rkey: 'x' }, session, publicMiss);
    expect(meta).toBeNull();
    expect(calls).toHaveLength(0);
  });
});
