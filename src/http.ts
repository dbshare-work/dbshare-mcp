import { config } from './config.js';

export interface ExploreItem {
  did: string;
  handle: string | null;
  rkey: string;
  title: string;
  description: string | null;
  fileType: string;
  sizeBytes: number | null;
  tableCount: number | null;
  createdAt: string;
}

export interface ExplorePage {
  items: ExploreItem[];
  nextCursor: string | null;
}

export interface DatasetMeta {
  did: string;
  handle?: string | null;
  rkey: string;
  title: string;
  description?: string | null;
  license?: string | null;
  fileType: string;
  size?: number;
  mime?: string;
  createdAt?: string;
  examples?: { label: string; sql: string }[];
  schema?: unknown;
  pds?: string;
  downloadUrl?: string;
  pageUrl?: string;
  visibility: 'public' | 'private';
  /** Private datasets only: the personal space and blob cid the bytes live at. */
  space?: string;
  cid?: string;
}

export async function getDatasetPublic(
  ref: { id: string; rkey: string },
  fetchImpl: typeof fetch = fetch,
): Promise<DatasetMeta | null> {
  const base = config().serviceUrl;
  const res = await fetchImpl(
    `${base}/api/db/${encodeURIComponent(ref.id)}/${encodeURIComponent(ref.rkey)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`metadata request failed: HTTP ${res.status}`);
  const meta = (await res.json()) as Omit<DatasetMeta, 'visibility'>;
  return { ...meta, visibility: 'public' };
}

export async function searchDatasets(
  p: { q?: string; type?: string; cursor?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<ExplorePage> {
  const u = new URL(`${config().serviceUrl}/api/explore`);
  if (p.q) u.searchParams.set('q', p.q);
  if (p.type) u.searchParams.set('type', p.type);
  if (p.cursor) u.searchParams.set('cursor', p.cursor);
  const res = await fetchImpl(u);
  if (!res.ok) throw new Error(`explore request failed: HTTP ${res.status}`);
  return (await res.json()) as ExplorePage;
}
