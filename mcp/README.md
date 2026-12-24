# `@heatshotai/mcp` — Heatshot MCP server

Heatshot (heatshot.ai) gives AI coding agents and product teams 20 deterministic MCP tools to test websites, app screens, static ads, and videos before launch. Run simulated desktop and mobile user visits, measure visual attention heatmaps and text contrast, audit static-ad CTA visibility and craft preference, analyze video attention with audio/speech pacing and First-6-Second Hook Benchmarks across 21 industries, benchmark against selected best designs in category, and compare variants via Streamable HTTP OAuth (https://api.heatshot.ai/mcp). Setup guide: https://heatshot.ai/mcp.

- **Docs & quickstart:** [heatshot.ai/docs/mcp/overview](https://heatshot.ai/docs/mcp/overview) · [heatshot.ai/docs/quickstart/mcp](https://heatshot.ai/docs/quickstart/mcp)
- **Hosted endpoint:** `https://api.heatshot.ai/mcp`
- **Official MCP Registry:** `ai.heatshot/mcp` ([registry.modelcontextprotocol.io](https://registry.modelcontextprotocol.io))
- **Portable `design-loop` workflow skill (`agentskills.io`):** `npx skills add heatshotai/heatshot-docs --skill design-loop`
- **CLI companion:** `npx @heatshotai/cli init` (non-interactive MCP setup, headless device login, `doctor`, `analyze`, `simulate`, and `credits`)
- **Architecture:** All visual attention and visitor-simulation model inference, credit metering, and answer generation run server-side in the Heatshot API. This package is a self-contained TypeScript thin client covering MCP transport (stdio and stateless Streamable HTTP), tool schemas, local argument validation, and prompt definitions.

## Quick usage

```bash
# Configure MCP across Claude Code, Codex, Cursor, Meta Muse Code, xAI Grok Build, and Devin Desktop
npx @heatshotai/cli init --yes

# Run the MCP server over stdio with an API key
HEATSHOT_API_KEY="$HEATSHOT_API_KEY" npx @heatshotai/mcp

# Run the standalone stateless Streamable HTTP MCP server
npx @heatshotai/mcp --http --port 8787
```

## Package layout

- `src/listing.json`: the 20 tool definitions exported from the API schema (6 upfront tools with `anthropic/alwaysLoad: true` and 14 deferred search tools). Generated from the API schema; never edited by hand.
- `src/prompts.json` & `src/prompts.ts`: workflow prompts served via MCP `prompts/list` and `prompts/get`.
- `src/runtime.ts`: stateless Streamable HTTP and stdio MCP runtime built on `@modelcontextprotocol/server`, supporting protocol revisions `2024-11-05` through `2025-11-25` plus `2026-07-28` (`server/discover`) on HTTP (see `THIRD_PARTY_NOTICES.md`).
- `src/tools.ts`, `src/tools_sim.ts`, `src/tools_session.ts`, `src/tools_visit_compare.ts`, `src/tools_video.ts`: thin tool handlers forwarding requests to the Heatshot HTTP API with local pre-send validation (`src/validate.ts`) and compact text/picture responses.
- `src/server.ts`: server factory and authentication bridge (forwards caller `Authorization` headers to the Heatshot API's credential check with short-lived hash-only caching; every tool call is verified by the API).
- `src/cli.ts` & `src/commands/`: CLI entry point for stdio, standalone `--http` serving, and `@heatshotai/cli` subcommands.
- `src/serve.ts` & `src/handler.ts`: Node HTTP and Web-standard `fetch(Request): Response` deployment entries.
- `server.json`: Official MCP Registry manifest (`ai.heatshot/mcp`).
- `scripts/agent-metadata-policy.mjs`: neutral tool-wording policy check.

## Configuration

| Environment variable | Purpose | Default |
| --- | --- | --- |
| `HEATSHOT_API_URL` | Heatshot HTTP API base URL | `https://api.heatshot.ai` |
| `HEATSHOT_API_KEY` | API key for stdio mode (sent as `Authorization: Bearer ...`) | Required for stdio tool calls (introspection works without a key) |
| `HEATSHOT_STANDALONE` / `HEATSHOT_SELF_HOSTED` | Set to `1` when self-hosting `createHeatshotMcpServer` / `createHeatshotMcpRouter` on serverless platforms without internal deployment bindings (automatically enabled by the CLI) | Off |
| `HEATSHOT_ACCOUNTS` / `HEATSHOT_FEEDBACK_REFUND` | Set both to `1` to include the conditional feedback-refund disclosure on `send_feedback` | Off |

## Local development & tests

```bash
pnpm install --ignore-workspace
npm test                                               # tsc build + node --test (fake loopback API, no network)
HEATSHOT_API_KEY="$HEATSHOT_API_KEY" node dist/cli.js  # stdio transport
node dist/cli.js --http --port 8787                    # standalone Streamable HTTP transport
```

## License

MIT License — see [`LICENSE`](./LICENSE) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).

Directory listings: [Glama MCP Directory](https://glama.ai/mcp/servers/heatshotai/heatshot-mcp) · [LobeHub MCP Marketplace](https://lobehub.com/mcp/heatshotai-heatshot-mcp/)

[![MCP Badge](https://lobehub.com/badge/mcp/heatshotai-heatshot-mcp)](https://lobehub.com/mcp/heatshotai-heatshot-mcp/)
