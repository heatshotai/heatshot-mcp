# Heatshot MCP Server & CLI

Open-source [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server (`@heatshotai/mcp`) and cross-agent CLI (`@heatshotai/cli`) for [Heatshot](https://heatshot.ai).

Heatshot (heatshot.ai) gives AI coding agents and product teams 20 deterministic MCP tools to test websites, app screens, static ads, and videos before launch. Run simulated desktop and mobile user visits, measure visual attention heatmaps and text contrast, audit static-ad CTA visibility and craft preference, analyze video attention with audio/speech pacing and First-6-Second Hook Benchmarks across 21 industries, benchmark against selected best designs in category, and compare variants via Streamable HTTP OAuth (https://api.heatshot.ai/mcp). Setup guide: https://heatshot.ai/mcp.

- **Documentation:** [heatshot.ai/docs/mcp/overview](https://heatshot.ai/docs/mcp/overview) · [MCP Quickstart](https://heatshot.ai/docs/quickstart/mcp)
- **Hosted Streamable HTTP MCP endpoint:** `https://api.heatshot.ai/mcp`
- **Official MCP Registry:** `ai.heatshot/mcp` ([registry.modelcontextprotocol.io](https://registry.modelcontextprotocol.io))
- **Portable `design-loop` workflow skill (`agentskills.io`):**
  ```bash
  npx skills add heatshotai/heatshot-docs --skill design-loop
  ```

## Quick start

Configure Heatshot MCP across Claude Code, OpenAI Codex, Cursor, Meta Muse Code, xAI Grok Build, and Devin Desktop in one command:

```bash
npx @heatshotai/cli init --yes
```

Or connect directly to the hosted Streamable HTTP endpoint (`https://api.heatshot.ai/mcp`, OAuth 2.1 + PKCE or `HEATSHOT_API_KEY` Bearer token):

```bash
# Claude Code
claude mcp add --transport http heatshot https://api.heatshot.ai/mcp

# OpenAI Codex
codex mcp add heatshot --url https://api.heatshot.ai/mcp
codex mcp login heatshot

# Run the MCP server over stdio via npm
HEATSHOT_API_KEY="$HEATSHOT_API_KEY" npx @heatshotai/mcp
```

See [heatshot.ai/docs/quickstart/mcp](https://heatshot.ai/docs/quickstart/mcp) for full client setup instructions.

## Packages in this repository

| Package | Path | Description |
| --- | --- | --- |
| `@heatshotai/mcp` | [`mcp/`](./mcp) | Thin TypeScript MCP server (stdio & stateless Streamable HTTP over `https://api.heatshot.ai`) with 20 tool schemas, local pre-send argument validation, and workflow prompts. |
| `@heatshotai/cli` | [`cli/`](./cli) | Cross-agent CLI (`init`, `login`, `doctor`, `analyze`, `simulate`, `credits`, `capture-local`) with `--yes`, `--dry-run`, and `--json` support. |

## Self-host or run from source

Requires **Node.js >= 22** and **pnpm**.

```bash
pnpm install
pnpm build
pnpm test

# Run the MCP server over stdio with an API key (get one at https://heatshot.ai/account)
HEATSHOT_API_KEY="$HEATSHOT_API_KEY" node mcp/dist/cli.js

# Run a standalone stateless Streamable HTTP MCP server (no internal deployment bindings required)
node mcp/dist/cli.js --http --port 8787

# Run CLI commands directly
node cli/bin/heatshot.js init --dry-run --json
node cli/bin/heatshot.js doctor --json
```

All visual attention and visitor-simulation model inference, credit metering, and report generation run server-side in the Heatshot HTTP API. This repository contains the open-source thin MCP client, standalone transport runtime, tool definitions, and CLI.

## License

MIT License — see [`LICENSE`](./LICENSE) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).

Directory listings: [Glama MCP Directory](https://glama.ai/mcp/servers/heatshotai/heatshot-mcp) · [LobeHub MCP Marketplace](https://lobehub.com/mcp/heatshotai-heatshot-mcp/)

[![MCP Badge](https://lobehub.com/badge/mcp/heatshotai-heatshot-mcp)](https://lobehub.com/mcp/heatshotai-heatshot-mcp/)
