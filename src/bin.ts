#!/usr/bin/env node
// Dedicated bin entry: starts unconditionally. Never add an "am I the main
// module" guard here — npx launches bins through a .bin symlink, which makes
// process.argv[1] differ from import.meta.url and such guards silently no-op.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './index.js';

const server = buildServer();
await server.connect(new StdioServerTransport());
