import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { COLLECTION, type ExampleQuery, type SchemaField } from './shared/lexicon.js';
import { MIME, sniffFileType } from './shared/sniff.js';
import { config } from './config.js';
import { extractSchema as engineExtract, type EngineSource } from './engine.js';
import { ensurePersonalSpace, findPersonalSpace } from './space.js';
import { parseRef } from './ref.js';
import type { Session } from './session.js';

export class NotFoundError extends Error {
  constructor() {
    super('not_found');
  }
}

type RawRecord = Record<string, unknown>;

interface OwnedRecord {
  rkey: string;
  value: RawRecord;
  /** Present only for private records: the personal space DID. */
  space?: string;
}

/** Owner-only resolution straight against the PDS: the user's public repo
 * first, their personal space second. Foreign refs never leave the process —
 * byte-identical behavior to a nonexistent record. */
async function resolveOwned(session: Session, ref: string): Promise<OwnedRecord> {
  const parsed = parseRef(ref);
  if (!parsed) throw new NotFoundError();
  if (parsed.id !== session.handle && parsed.id !== session.did) throw new NotFoundError();
  try {
    const res = await session.agent.com.atproto.repo.getRecord({
      repo: session.did,
      collection: COLLECTION,
      rkey: parsed.rkey,
    });
    return { rkey: parsed.rkey, value: res.data.value as RawRecord };
  } catch {
    // fall through to private
  }
  const space = await findPersonalSpace(session).catch(() => null);
  if (space) {
    try {
      const res = await session.agent.com.atproto.space.getRecord({
        space,
        repo: session.did,
        collection: COLLECTION,
        rkey: parsed.rkey,
      });
      return { rkey: parsed.rkey, value: res.data.value as RawRecord, space };
    } catch {
      // fall through to not found
    }
  }
  throw new NotFoundError();
}

async function putOwned(session: Session, owned: OwnedRecord): Promise<void> {
  const base = { repo: session.did, collection: COLLECTION, rkey: owned.rkey, record: owned.value };
  if (owned.space) {
    await session.agent.com.atproto.space.putRecord({ ...base, space: owned.space });
  } else {
    await session.agent.com.atproto.repo.putRecord(base);
  }
}

export type Extractor = (src: EngineSource) => Promise<SchemaField | null>;

export interface UploadParams {
  filePath: string;
  title: string;
  description?: string;
  license?: string;
  visibility: 'public' | 'private';
}

/** Sniff and refuse a contradicting extension — same wording as the web. */
export function checkPath(filePath: string, head: Uint8Array): 'duckdb' | 'parquet' | 'sqlite' {
  const sniffed = sniffFileType(head);
  if (sniffed === null) {
    throw new Error('Unrecognized file: expected a DuckDB, Parquet, or SQLite file');
  }
  const ext = basename(filePath).toLowerCase().split('.').pop();
  const sqliteExt = ext === 'sqlite' || ext === 'sqlite3' || ext === 'db';
  if (
    (ext === 'parquet' && sniffed !== 'parquet') ||
    (ext === 'duckdb' && sniffed !== 'duckdb') ||
    (sqliteExt && sniffed !== 'sqlite')
  ) {
    throw new Error(`File content (${sniffed}) does not match its .${ext} extension`);
  }
  return sniffed;
}

export async function uploadDataset(
  session: Session,
  params: UploadParams,
  extractor: Extractor = engineExtract,
): Promise<{ ref: string; visibility: 'public' | 'private'; pageUrl?: string }> {
  const bytes = new Uint8Array(await readFile(params.filePath));
  const sniffed = checkPath(params.filePath, bytes.slice(0, 16));

  // Schema capture reads the file from disk with a real DuckDB; a capture
  // failure must never block the publish (web parity).
  const [uploaded, schema] = await Promise.all([
    session.agent.com.atproto.repo.uploadBlob(bytes, { encoding: MIME[sniffed] }),
    extractor({ kind: sniffed, location: params.filePath }).catch(() => null),
  ]);

  const record: Record<string, unknown> = {
    $type: COLLECTION,
    file: uploaded.data.blob,
    fileType: sniffed,
    title: params.title,
    ...(params.description ? { description: params.description } : {}),
    ...(params.license ? { license: params.license } : {}),
    ...(schema ? { schema } : {}),
    createdAt: new Date().toISOString(),
  };

  let uri: string;
  if (params.visibility === 'private') {
    const space = await ensurePersonalSpace(session);
    const res = await session.agent.com.atproto.space.createRecord({
      space,
      repo: session.did,
      collection: COLLECTION,
      record,
    });
    uri = res.data.uri;
  } else {
    const res = await session.agent.com.atproto.repo.createRecord({
      repo: session.did,
      collection: COLLECTION,
      record,
    });
    uri = res.data.uri;
  }
  const rkey = uri.split('/').pop();
  if (!rkey) throw new Error('PDS returned an unexpected record uri');
  const ref = `@${session.handle}/${rkey}`;
  return {
    ref,
    visibility: params.visibility,
    ...(params.visibility === 'public'
      ? { pageUrl: `${config().serviceUrl}/@${session.handle}/${rkey}` }
      : {}),
  };
}

export interface UpdateParams {
  ref: string;
  title?: string;
  description?: string;
  license?: string;
  examples?: ExampleQuery[];
}

/** PATCH semantics: omitted keeps the current value; empty string (or [] for
 * examples) clears; title can only be replaced, never cleared. */
export async function updateDataset(session: Session, p: UpdateParams): Promise<{ ref: string }> {
  if (p.title !== undefined && p.title.trim() === '') {
    throw new Error('title cannot be cleared, only replaced');
  }
  const owned = await resolveOwned(session, p.ref);
  const v = owned.value;
  if (p.title !== undefined) v.title = p.title;
  for (const key of ['description', 'license'] as const) {
    const incoming = p[key];
    if (incoming === undefined) continue;
    if (incoming === '') delete v[key];
    else v[key] = incoming;
  }
  if (p.examples !== undefined) {
    if (p.examples.length === 0) delete v.examples;
    else v.examples = p.examples;
  }
  await putOwned(session, owned);
  return { ref: p.ref };
}

/** Swap the blob, keep the record (and so the rkey, page link, metadata).
 * The new file must be the same format; schema is re-extracted from it. */
export async function replaceFile(
  session: Session,
  p: { ref: string; filePath: string },
  extractor: Extractor = engineExtract,
): Promise<{ ref: string }> {
  const owned = await resolveOwned(session, p.ref);
  const bytes = new Uint8Array(await readFile(p.filePath));
  const sniffed = checkPath(p.filePath, bytes.slice(0, 16));
  const current = owned.value.fileType as string;
  if (sniffed !== current) {
    throw new Error(
      `Replacement file is ${sniffed}, but this dataset is ${current}; upload a new dataset instead`,
    );
  }
  const [uploaded, schema] = await Promise.all([
    session.agent.com.atproto.repo.uploadBlob(bytes, { encoding: MIME[sniffed] }),
    extractor({ kind: sniffed, location: p.filePath }).catch(() => null),
  ]);
  owned.value.file = uploaded.data.blob;
  if (schema) owned.value.schema = schema;
  else delete owned.value.schema;
  await putOwned(session, owned);
  return { ref: p.ref };
}

export async function deleteDataset(session: Session, p: { ref: string }): Promise<{ deleted: true }> {
  const owned = await resolveOwned(session, p.ref);
  const base = { repo: session.did, collection: COLLECTION, rkey: owned.rkey };
  if (owned.space) {
    await session.agent.com.atproto.space.deleteRecord({ ...base, space: owned.space });
  } else {
    await session.agent.com.atproto.repo.deleteRecord(base);
  }
  return { deleted: true };
}
