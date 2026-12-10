import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Resolve a single 302/301 hop (e.g. /dl → PDS getBlob URL) without
 * fetching the body; non-redirects return the input unchanged. */
export async function resolveOneRedirect(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl(url, { method: 'HEAD', redirect: 'manual' });
  await res.body?.cancel().catch(() => {});
  if (res.status >= 301 && res.status <= 308) {
    const loc = res.headers.get('location');
    if (loc) return new URL(loc, url).toString();
  }
  return url;
}

export class FileTooLargeError extends Error {}

/** Stream a URL to a tmp file; reject if Content-Length or the streamed
 * total exceeds capBytes. Follows redirects. Caller owns deletion. */
export async function downloadCapped(
  url: string,
  capBytes: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl(url);
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > capBytes) {
    await res.body.cancel().catch(() => {});
    throw new FileTooLargeError(
      `File too large: ${declared} bytes exceeds the ${capBytes}-byte cap`,
    );
  }
  const dir = await mkdtemp(join(tmpdir(), 'dbshare-mcp-'));
  const path = join(dir, 'dataset');
  let total = 0;
  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > capBytes) {
        controller.error(
          new FileTooLargeError(`File too large: stream exceeds the ${capBytes}-byte cap`),
        );
        return;
      }
      controller.enqueue(chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(res.body.pipeThrough(counted) as import('node:stream/web').ReadableStream),
      createWriteStream(path),
    );
    return path;
  } catch (e) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

export async function removeTmp(path: string): Promise<void> {
  // downloads live one-per-directory; remove the directory
  await rm(join(path, '..'), { recursive: true, force: true }).catch(() => {});
}
