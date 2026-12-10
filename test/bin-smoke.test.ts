import { execSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

// The one test that exercises the SHIPPED entry point the way npx does:
// through a symlink. npm exposes bins via .bin symlinks, and Node keeps
// process.argv[1] as the symlink path — an entry guard comparing it to
// import.meta.url silently never starts the server.
const mcpDir = resolve(__dirname, '..');

let binPath: string;

beforeAll(() => {
  execSync('npm run build', { cwd: mcpDir, stdio: 'ignore' });
  const pkg = JSON.parse(readFileSync(join(mcpDir, 'package.json'), 'utf8')) as {
    bin: Record<string, string>;
  };
  binPath = join(mcpDir, pkg.bin['dbshare-mcp']);
}, 120_000);

describe('shipped bin', () => {
  it('starts and answers initialize when launched through a symlink', async () => {
    const linkDir = mkdtempSync(join(tmpdir(), 'dbshare-mcp-bin-'));
    const link = join(linkDir, 'dbshare-mcp');
    symlinkSync(binPath, link);

    const child = spawn(process.execPath, [link], { cwd: dirname(linkDir) });
    const out: Buffer[] = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } },
      }) + '\n',
    );

    const answered = await new Promise<boolean>((resolveP) => {
      const t = setTimeout(() => resolveP(false), 8000);
      child.stdout.on('data', () => {
        clearTimeout(t);
        resolveP(true);
      });
      child.on('exit', () => {
        clearTimeout(t);
        resolveP(Buffer.concat(out).length > 0);
      });
    });
    child.kill();
    expect(answered).toBe(true);
    expect(Buffer.concat(out).toString()).toContain('"serverInfo"');
  }, 20_000);
});
