export interface DatasetRef {
  id: string; // handle or DID
  rkey: string;
}

/**
 * Accepts `@handle/rkey`, `handle/rkey`, `did:plc:…/rkey`, and
 * dbshare page URLs (`https://dbshare.work/@handle/rkey`, `%40` included).
 */
export function parseRef(ref: string): DatasetRef | null {
  let s = ref.trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    s = decodeURIComponent(u.pathname).replace(/^\//, '');
    if (!s.startsWith('@') && !s.startsWith('did:')) return null;
  }
  const parts = s.split('/');
  if (parts.length === 3 && parts[0] === 'did:plc') {
    // did:plc:xyz/rkey splits into 3 on '/': not this shape — DIDs have no '/'.
    return null;
  }
  if (parts.length !== 2) return null;
  const [rawId, rkey] = parts;
  const id = rawId.startsWith('@') ? rawId.slice(1) : rawId;
  if (!id || !rkey) return null;
  const isDid = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/.test(id);
  const isHandle = /^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$/.test(id);
  if (!isDid && !isHandle) return null;
  if (!/^[A-Za-z0-9.~_:-]{1,512}$/.test(rkey)) return null;
  return { id, rkey };
}
