import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/index.js';

// Directory review criteria: every tool carries a title and the applicable
// readOnlyHint / destructiveHint annotation.
const READ_ONLY = ['search_datasets', 'get_dataset', 'query', 'whoami', 'list_my_datasets'];
const DESTRUCTIVE = ['update_dataset', 'replace_file', 'delete_dataset'];
const ADDITIVE = ['upload_dataset'];

describe('tool annotations', () => {
  let tools: Map<string, { title?: string; annotations?: Record<string, unknown> }>;

  beforeAll(async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await buildServer().connect(serverT);
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientT);
    const res = await client.listTools();
    tools = new Map(res.tools.map((t) => [t.name, t]));
  });

  it('every tool has a human title', () => {
    for (const name of [...READ_ONLY, ...DESTRUCTIVE, ...ADDITIVE]) {
      expect(tools.get(name)?.title, name).toBeTruthy();
    }
  });

  it('read tools are annotated readOnlyHint', () => {
    for (const name of READ_ONLY) {
      expect(tools.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    }
  });

  it('mutating tools carry an explicit destructiveHint', () => {
    for (const name of DESTRUCTIVE) {
      const a = tools.get(name)?.annotations;
      expect(a?.readOnlyHint, name).toBe(false);
      expect(a?.destructiveHint, name).toBe(true);
    }
    for (const name of ADDITIVE) {
      const a = tools.get(name)?.annotations;
      expect(a?.readOnlyHint, name).toBe(false);
      expect(a?.destructiveHint, name).toBe(false);
    }
  });
});
