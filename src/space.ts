import { writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COLLECTION,
  SPACE_TYPE,
  validateDatabaseRecord,
  type DatabaseRecord,
} from './shared/lexicon.js';
import { FileTooLargeError } from './download.js';
import { getDatasetPublic, type DatasetMeta } from './http.js';
import type { Session } from './session.js';

/** Mirrors the web console's full-fetch ceiling (src/web/lib/space.ts). */
export const PRIVATE_FETCH_CAP_BYTES = 200 * 1024 * 1024;

export async function findPersonalSpace(session: Session): Promise<string | null> {
  const res = await session.agent.com.atproto.space.listSpaces({
    spaceDid: session.did,
    spaceType: SPACE_TYPE,
    limit: 1,
  });
  return res.data.spaces?.[0]?.space ?? null;
}

/** Find-or-create, racing safely: any create error re-lists once and only
 * rethrows the original when the space still isn't there. */
export async function ensurePersonalSpace(session: Session): Promise<string> {
  const existing = await findPersonalSpace(session);
  if (existing) return existing;
  try {
    const res = await session.agent.com.atproto.space.createSpace({
      spaceType: SPACE_TYPE,
      skey: 'self',
      policy: { $type: 'com.atproto.personalspace.policy' },
    });
    return res.data.space;
  } catch (e) {
    const relisted = await findPersonalSpace(session).catch(() => null);
    if (relisted) return relisted;
    throw e;
  }
}

function toPrivateMeta(session: Session, space: string, rkey: string, rec: DatabaseRecord): DatasetMeta {
  return {
    did: session.did,
    handle: session.handle,
    rkey,
    title: rec.title,
    description: rec.description ?? null,
    license: rec.license ?? null,
    fileType: rec.fileType,
    size: rec.file.size,
    mime: rec.file.mimeType,
    createdAt: rec.createdAt,
    examples: rec.examples ?? [],
    ...(rec.schema ? { schema: rec.schema } : {}),
    visibility: 'private',
    space,
    cid: rec.file.ref.$link,
  };
}

export async function listPrivateDatasets(session: Session): Promise<DatasetMeta[]> {
  const space = await findPersonalSpace(session);
  if (!space) return [];
  const out: DatasetMeta[] = [];
  let cursor: string | undefined;
  do {
    const res = await session.agent.com.atproto.space.listRecords({
      space,
      repo: session.did,
      collection: COLLECTION,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const r of res.data.records ?? []) {
      const rec = validateDatabaseRecord(r.value);
      if (rec) out.push(toPrivateMeta(session, space, r.rkey, rec));
    }
    cursor = res.data.cursor ?? undefined;
  } while (cursor);
  return out;
}

/** Public + private merged, newest first — mirrors the web Mine page. */
export async function listMyDatasets(
  session: Session,
  opts: { includePrivate?: boolean } = {},
): Promise<DatasetMeta[]> {
  const includePrivate = opts.includePrivate ?? true;
  const pub: DatasetMeta[] = [];
  let cursor: string | undefined;
  do {
    const res = await session.agent.com.atproto.repo.listRecords({
      repo: session.did,
      collection: COLLECTION,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const r of res.data.records ?? []) {
      const rec = validateDatabaseRecord(r.value);
      if (!rec) continue;
      const rkey = r.uri.split('/').pop()!;
      pub.push({
        did: session.did,
        handle: session.handle,
        rkey,
        title: rec.title,
        description: rec.description ?? null,
        license: rec.license ?? null,
        fileType: rec.fileType,
        size: rec.file.size,
        createdAt: rec.createdAt,
        examples: rec.examples ?? [],
        visibility: 'public',
      });
    }
    cursor = res.data.cursor ?? undefined;
  } while (cursor);
  const priv = includePrivate ? await listPrivateDatasets(session) : [];
  return [...pub, ...priv].sort((a, b) => ((a.createdAt ?? '') < (b.createdAt ?? '') ? 1 : -1));
}

export async function fetchPrivateRecord(
  session: Session,
  rkey: string,
): Promise<DatasetMeta | null> {
  const space = await findPersonalSpace(session);
  if (!space) return null;
  try {
    const res = await session.agent.com.atproto.space.getRecord({
      space,
      repo: session.did,
      collection: COLLECTION,
      rkey,
    });
    const rec = validateDatabaseRecord(res.data.value);
    return rec ? toPrivateMeta(session, space, rkey, rec) : null;
  } catch {
    return null;
  }
}

/** Authenticated space.getBlob to a tmp file; the declared record size is
 * checked BEFORE any bytes flow, like the web console. */
export async function privateBlobToTmp(
  session: Session,
  space: string,
  cid: string,
  declaredSize?: number,
): Promise<string> {
  if (declaredSize !== undefined && declaredSize > PRIVATE_FETCH_CAP_BYTES) {
    throw new FileTooLargeError(
      `File too large: ${declaredSize} bytes exceeds the ${PRIVATE_FETCH_CAP_BYTES}-byte private fetch cap`,
    );
  }
  const res = await session.agent.com.atproto.space.getBlob({ space, repo: session.did, cid });
  const bytes = res.data as Uint8Array;
  if (bytes.byteLength > PRIVATE_FETCH_CAP_BYTES) {
    throw new FileTooLargeError(
      `File too large: blob exceeds the ${PRIVATE_FETCH_CAP_BYTES}-byte private fetch cap`,
    );
  }
  const dir = await mkdtemp(join(tmpdir(), 'dbshare-mcp-'));
  const path = join(dir, 'dataset');
  await writeFile(path, bytes);
  return path;
}

/** Public first; on a miss, the user's own private records — and only
 * theirs. A private ref someone else asks about resolves exactly like a
 * nonexistent one. */
export async function resolveDataset(
  ref: { id: string; rkey: string },
  session: Session | null | (() => Promise<Session | null>),
  fetchImpl: typeof fetch = fetch,
): Promise<DatasetMeta | null> {
  const pub = await getDatasetPublic(ref, fetchImpl);
  if (pub) return pub;
  // Resolve the session only on a public miss: a public lookup must never
  // trigger a login (or a login retry with bad credentials).
  const sess = typeof session === 'function' ? await session() : session;
  if (!sess) return null;
  const isSelf = ref.id === sess.handle || ref.id === sess.did;
  if (!isSelf) return null;
  return fetchPrivateRecord(sess, ref.rkey);
}
