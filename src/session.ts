import { AtpAgent } from '@atproto/api';
import type { McpConfig } from './config.js';

export class AuthRequiredError extends Error {
  constructor() {
    super(
      'This tool needs your atproto credentials. Set DBSHARE_HANDLE to your handle and ' +
        'DBSHARE_APP_PASSWORD to an app password (create one in your Bluesky settings), ' +
        'then restart the MCP server. Read-only public tools work without them.',
    );
  }
}

export interface Session {
  agent: AtpAgent;
  did: string;
  pds: string;
  handle: string;
}

export interface Resolvers {
  resolveHandle(handle: string): Promise<string>;
  resolvePds(did: string): Promise<string>;
}

export const defaultResolvers: Resolvers = {
  async resolveHandle(handle) {
    const r = await fetch(
      `https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
    );
    const d = (await r.json()) as { did?: string };
    if (!d.did) throw new Error(`could not resolve handle ${handle}`);
    return d.did;
  },
  async resolvePds(did) {
    const doc = (await (await fetch(`https://plc.directory/${did}`)).json()) as {
      service?: { id: string; serviceEndpoint: string }[];
    };
    const pds = doc.service?.find((s) => s.id.endsWith('atproto_pds'))?.serviceEndpoint;
    if (!pds) throw new Error(`no PDS in DID document for ${did}`);
    return pds;
  },
};

export type LoginFn = (service: string, identifier: string, password: string) => Promise<AtpAgent>;

export const defaultLogin: LoginFn = async (service, identifier, password) => {
  const agent = new AtpAgent({ service });
  await agent.login({ identifier, password });
  return agent;
};

export const LOGIN_RETRY_COOLDOWN_MS = 60_000;

/** Lazy, cached session: credentials go only to the user's own PDS. A failed
 * login is held for a cooldown instead of retried per call — PDSes rate-limit
 * createSession, and an agent loop with a bad password would hammer it. */
export function createSessionFactory(
  resolvers: Resolvers = defaultResolvers,
  login: LoginFn = defaultLogin,
  now: () => number = Date.now,
): (cfg: McpConfig) => Promise<Session> {
  let cached: Promise<Session> | null = null;
  let lastFailure: { at: number; error: unknown } | null = null;
  return (cfg) => {
    if (!cfg.handle || !cfg.appPassword) return Promise.reject(new AuthRequiredError());
    if (!cached && lastFailure && now() - lastFailure.at < LOGIN_RETRY_COOLDOWN_MS) {
      return Promise.reject(lastFailure.error);
    }
    cached ??= (async () => {
      const did = await resolvers.resolveHandle(cfg.handle!);
      const pds = await resolvers.resolvePds(did);
      const agent = await login(pds, cfg.handle!, cfg.appPassword!);
      lastFailure = null;
      return { agent, did, pds, handle: cfg.handle! };
    })().catch((e) => {
      cached = null;
      lastFailure = { at: now(), error: e };
      throw e;
    });
    return cached;
  };
}

export const getSession = createSessionFactory();

export async function whoami(
  session: Session,
): Promise<{ handle: string; did: string; pds: string; privateReady: boolean }> {
  let privateReady = true;
  try {
    await session.agent.com.atproto.space.listSpaces({ spaceDid: session.did, limit: 1 });
  } catch {
    privateReady = false;
  }
  return { handle: session.handle, did: session.did, pds: session.pds, privateReady };
}
