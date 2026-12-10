# dbshare-mcp

MCP server for [dbshare.work](https://dbshare.work) — DuckDB, Parquet, and
SQLite datasets shared over the AT Protocol. Gives any MCP client (Claude
Desktop, Claude Code, …) dataset discovery, metadata, SQL via an embedded
DuckDB, and management of your own datasets, public and private.

## Setup

**Claude Code** (one step):

```
/plugin install dbshare --marketplace dbshare-work/dbshare-mcp
```

or register just the server:

```
claude mcp add dbshare -- npx -y dbshare-mcp
```

**Claude Desktop or any MCP client** — add to your MCP configuration:

```json
{
  "mcpServers": {
    "dbshare": {
      "command": "npx",
      "args": ["-y", "dbshare-mcp"],
      "env": {
        "DBSHARE_HANDLE": "you.example.com",
        "DBSHARE_APP_PASSWORD": "xxxx-xxxx-xxxx-xxxx"
      }
    }
  }
}
```

Both env vars are optional. Without them you get the read-only public
tools; with them (an [app password](https://bsky.app/settings/app-passwords)
for your atproto account) you also get private datasets and management.
Credentials go only to your own PDS — never to dbshare.work.

## Tools

| Tool | Auth | What it does |
| --- | --- | --- |
| `search_datasets` | — | Search the public explore feed (`q`, `type`, `cursor`) |
| `get_dataset` | — | Metadata, schema, and sample queries for one dataset |
| `query` | — | Run SQL with an embedded DuckDB (remote range reads where possible) |
| `whoami` | ✓ | Verify credentials; reports whether private data is reachable |
| `list_my_datasets` | ✓ | Your datasets, public + private merged |
| `upload_dataset` | ✓ | Publish a local file, `visibility` public or private |
| `update_dataset` | ✓ | PATCH metadata (omitted keeps, empty clears) |
| `replace_file` | ✓ | Swap the file behind a dataset, same format, link survives |
| `delete_dataset` | ✓ | Delete one of your datasets |

## Semantics worth knowing

- Query naming matches the dbshare.work browser console: DuckDB/SQLite
  databases attach as `shared`, Parquet is a view named `data` — stored
  sample queries run unchanged.
- SQL is treated as untrusted (sample queries are stranger-authored):
  local file access is disabled by default. Set `DBSHARE_ALLOW_LOCAL=1`
  to allow joins against your own local files.
- Private datasets live in your atproto personal space: access-controlled,
  not encrypted, never listed on Explore. They are fetched (≤200 MB)
  through your authenticated session and queried locally.
- `DBSHARE_MAX_DOWNLOAD_BYTES` caps full downloads (default 200 MB).

## Privacy Policy

dbshare-mcp runs entirely on your machine and collects no data.

- **Data collection:** none. The server has no telemetry, analytics, or
  logging to any remote service.
- **Credentials:** your handle and app password are read from local
  environment variables and sent only to your own PDS (the atproto server
  that hosts your account) to create a session. They are never sent to
  dbshare.work or any other party.
- **Data flow:** public dataset lookups call the dbshare.work public API;
  dataset bytes are fetched directly from the host serving them (your PDS,
  or the publisher's). Private dataset contents travel only between your
  machine and your own PDS.
- **Storage and retention:** downloaded dataset bytes are written to a
  temporary file for the duration of a query and deleted afterward.
  Nothing is retained between runs.
- **Third-party sharing:** none.
- **Contact:** marketing@dbshare.work
