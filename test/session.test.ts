import { describe, expect, it } from 'vitest';
import { AuthRequiredError, createSessionFactory, whoami } from '../src/session.js';

const CFG = {
  serviceUrl: 'https://dbshare.work',
  allowLocal: false,
  maxDownloadBytes: 1,
};

function fakeResolvers() {
  return {
    resolveHandle: async (handle: string) => `did:plc:fake${handle.length}`,
    resolvePds: async (_did: string) => 'https://pds.example.test',
  };
}

describe('getSession', () => {
  it('names DBSHARE_HANDLE and DBSHARE_APP_PASSWORD when unconfigured', async () => {
    const getSession = createSessionFactory(fakeResolvers(), async () => {
      throw new Error('should not login');
    });
    await expect(getSession({ ...CFG })).rejects.toThrow(AuthRequiredError);
    await expect(getSession({ ...CFG })).rejects.toThrow(/DBSHARE_HANDLE.*DBSHARE_APP_PASSWORD/s);
  });

  it('logs in against the resolved PDS, not bsky.social, and caches the session', async () => {
    const logins: { service: string; identifier: string }[] = [];
    const fakeAgent = { ok: true };
    const getSession = createSessionFactory(fakeResolvers(), async (service, identifier) => {
      logins.push({ service, identifier });
      return fakeAgent as never;
    });
    const cfg = { ...CFG, handle: 'alice.test', appPassword: 'xxxx' };
    const s1 = await getSession(cfg);
    const s2 = await getSession(cfg);
    expect(logins).toEqual([{ service: 'https://pds.example.test', identifier: 'alice.test' }]);
    expect(s1.did).toBe('did:plc:fake10');
    expect(s1.pds).toBe('https://pds.example.test');
    expect(s1.agent).toBe(fakeAgent);
    expect(s2).toBe(s1);
  });
});

describe('login failure cooldown', () => {
  it('does not retry a failed login within the cooldown, retries after it', async () => {
    let now = 1_000_000;
    let attempts = 0;
    const getSession = createSessionFactory(
      fakeResolvers(),
      async () => {
        attempts += 1;
        throw new Error('Invalid identifier or password');
      },
      () => now,
    );
    const cfg = { ...CFG, handle: 'alice.test', appPassword: 'wrong' };
    await expect(getSession(cfg)).rejects.toThrow(/Invalid identifier/);
    await expect(getSession(cfg)).rejects.toThrow(/Invalid identifier/);
    expect(attempts).toBe(1);
    now += 61_000;
    await expect(getSession(cfg)).rejects.toThrow(/Invalid identifier/);
    expect(attempts).toBe(2);
  });
});

describe('whoami', () => {
  const base = { did: 'did:plc:x', pds: 'https://p.test', handle: 'a.test' };

  it('reports privateReady true when listSpaces succeeds', async () => {
    const session = {
      ...base,
      agent: { com: { atproto: { space: { listSpaces: async () => ({ data: { spaces: [] } }) } } } },
    };
    expect(await whoami(session as never)).toEqual({ ...base, privateReady: true });
  });

  it('reports privateReady false when listSpaces throws', async () => {
    const session = {
      ...base,
      agent: {
        com: {
          atproto: {
            space: {
              listSpaces: async () => {
                throw new Error('Missing required scope "space:…"');
              },
            },
          },
        },
      },
    };
    expect((await whoami(session as never)).privateReady).toBe(false);
  });
});
