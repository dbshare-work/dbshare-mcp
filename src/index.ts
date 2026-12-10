#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getDatasetPublic, searchDatasets } from './http.js';
import { parseRef } from './ref.js';
import { queryDataset } from './query.js';
import { MAX_ROWS_HARD_CAP } from './engine.js';
import { config } from './config.js';
import { getSession, whoami, type Session } from './session.js';
import { listMyDatasets, privateBlobToTmp, resolveDataset } from './space.js';
import { deleteDataset, NotFoundError, replaceFile, updateDataset, uploadDataset } from './publish.js';
import { removeTmp } from './download.js';

/** Session if configured, null otherwise — public tools must keep working
 * with no credentials at all. */
async function optionalSession(): Promise<Session | null> {
  try {
    return await getSession(config());
  } catch {
    return null;
  }
}

export const NOT_FOUND = { error: 'not_found' } as const;

const json = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
});

export function buildServer(): McpServer {
  const server = new McpServer({ name: 'dbshare-mcp', version: '0.1.0' });

  server.registerTool(
    'search_datasets',
    {
      title: 'Search datasets',
      annotations: { readOnlyHint: true },
      description:
        'Search the dbshare.work explore feed of publicly shared DuckDB/Parquet/SQLite datasets. ' +
        'Returns items with did, handle, rkey, title, description, fileType, sizeBytes, tableCount, createdAt, and a nextCursor for paging.',
      inputSchema: {
        q: z.string().max(200).optional().describe('Substring search over title and description'),
        type: z.enum(['duckdb', 'parquet', 'sqlite']).optional().describe('Filter by file type'),
        cursor: z.string().optional().describe('nextCursor from a previous page'),
      },
    },
    async (p) => json(await searchDatasets(p)),
  );

  server.registerTool(
    'get_dataset',
    {
      title: 'Get dataset details',
      annotations: { readOnlyHint: true },
      description:
        'Load one dataset’s metadata: title, description, file type, size, owner, schema (tables and columns captured at publish), ' +
        'sample queries, and the download URL. ref accepts "@handle/rkey", "did/rkey", or a dbshare.work page URL.',
      inputSchema: {
        ref: z.string().describe('"@handle/rkey", "did/rkey", or https://dbshare.work/@handle/rkey'),
      },
    },
    async ({ ref }) => {
      const parsed = parseRef(ref);
      if (!parsed) return json(NOT_FOUND);
      const meta = await resolveDataset(parsed, optionalSession);
      return json(meta ?? NOT_FOUND);
    },
  );

  server.registerTool(
    'query',
    {
      title: 'Run SQL on a dataset',
      annotations: { readOnlyHint: true },
      description:
        'Run SQL against a dataset with an embedded DuckDB. DuckDB databases attach as "shared", SQLite as "shared", ' +
        'Parquet is a view named "data" — the same names the dataset’s stored sample queries use. ' +
        'Local file access from SQL is disabled unless the server runs with DBSHARE_ALLOW_LOCAL=1.',
      inputSchema: {
        ref: z.string().describe('"@handle/rkey", "did/rkey", or a dbshare.work page URL'),
        sql: z.string().describe('SQL to execute'),
        maxRows: z.number().int().min(1).max(MAX_ROWS_HARD_CAP).optional()
          .describe('Row cap for the result (default 200)'),
      },
    },
    async ({ ref, sql, maxRows }) => {
      const parsed = parseRef(ref);
      if (!parsed) return json(NOT_FOUND);
      const meta = await resolveDataset(parsed, optionalSession);
      if (!meta) return json(NOT_FOUND);
      if (meta.visibility === 'private' && meta.space && meta.cid) {
        // meta came back private, so the session resolved during lookup.
        const session = (await optionalSession())!;
        const path = await privateBlobToTmp(session, meta.space, meta.cid, meta.size);
        try {
          return json(await queryDataset({ ...meta, localPath: path }, sql, { maxRows }));
        } finally {
          await removeTmp(path);
        }
      }
      return json(await queryDataset(meta, sql, { maxRows }));
    },
  );

  server.registerTool(
    'whoami',
    {
      title: 'Check credentials',
      annotations: { readOnlyHint: true },
      description:
        'Verify the configured dbshare.work credentials: returns handle, did, pds, and privateReady ' +
        '(whether private datasets are reachable). Use this to debug setup.',
      inputSchema: {},
    },
    async () => json(await whoami(await getSession(config()))),
  );

  server.registerTool(
    'list_my_datasets',
    {
      title: 'List my datasets',
      annotations: { readOnlyHint: true },
      description:
        'List the signed-in user’s datasets, public and private merged newest-first, each flagged with visibility. Requires credentials.',
      inputSchema: {
        includePrivate: z.boolean().optional().describe('Include private datasets (default true)'),
      },
    },
    async ({ includePrivate }) =>
      json(await listMyDatasets(await getSession(config()), { includePrivate })),
  );

  server.registerTool(
    'upload_dataset',
    {
      title: 'Publish a dataset',
      annotations: { readOnlyHint: false, destructiveHint: false },
      description:
        'Publish a DuckDB, Parquet, or SQLite file from the local filesystem as a dataset on the user’s own PDS. ' +
        'visibility "public" lists it on dbshare.work; "private" stores it in the user’s personal space (access-controlled, not encrypted, never listed). ' +
        'Schema and row counts are captured automatically. Requires credentials.',
      inputSchema: {
        filePath: z.string().describe('Absolute path to the .duckdb/.parquet/.sqlite file'),
        title: z.string().min(1).max(200).describe('Dataset title'),
        description: z.string().max(2000).optional(),
        license: z.string().max(100).optional(),
        visibility: z.enum(['public', 'private']).describe('public: listed and downloadable by anyone; private: only you'),
      },
    },
    async (p) => json(await uploadDataset(await getSession(config()), p)),
  );

  const notFoundAware = <T,>(fn: () => Promise<T>) =>
    fn().then(json, (e) => {
      if (e instanceof NotFoundError) return json(NOT_FOUND);
      throw e;
    });

  server.registerTool(
    'update_dataset',
    {
      title: 'Edit dataset metadata',
      annotations: { readOnlyHint: false, destructiveHint: true },
      description:
        'Edit a dataset’s metadata (your own only). PATCH semantics: omitted fields keep their current values; ' +
        'an empty string clears description/license, an empty array clears examples; title can only be replaced.',
      inputSchema: {
        ref: z.string().describe('"@handle/rkey", "did/rkey", or page URL — must be your dataset'),
        title: z.string().max(200).optional(),
        description: z.string().max(2000).optional().describe('Empty string clears it'),
        license: z.string().max(100).optional().describe('Empty string clears it'),
        examples: z
          .array(z.object({ label: z.string().max(64), sql: z.string().max(2000) }))
          .max(5)
          .optional()
          .describe('Empty array clears them'),
      },
    },
    async (p) => notFoundAware(async () => updateDataset(await getSession(config()), p)),
  );

  server.registerTool(
    'replace_file',
    {
      title: 'Replace a dataset’s file',
      annotations: { readOnlyHint: false, destructiveHint: true },
      description:
        'Replace a dataset’s file with a new one of the same format (your own only). The link and all metadata survive; schema is re-captured.',
      inputSchema: {
        ref: z.string().describe('The dataset to update — must be yours'),
        filePath: z.string().describe('Absolute path to the replacement file'),
      },
    },
    async (p) => notFoundAware(async () => replaceFile(await getSession(config()), p)),
  );

  server.registerTool(
    'delete_dataset',
    {
      title: 'Delete a dataset',
      annotations: { readOnlyHint: false, destructiveHint: true },
      description: 'Delete a dataset record from your PDS (public or private). The blob becomes unreferenced and is garbage-collected by the PDS.',
      inputSchema: {
        ref: z.string().describe('The dataset to delete — must be yours'),
      },
    },
    async (p) => notFoundAware(async () => deleteDataset(await getSession(config()), p)),
  );

  return server;
}

