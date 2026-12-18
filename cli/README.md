# `@heatshotai/cli` — Heatshot CLI

Non-interactive cross-agent CLI for [Heatshot](https://heatshot.ai) visual attention analysis and visit simulation.

- **Docs & quickstart:** [heatshot.ai/docs/mcp/overview](https://heatshot.ai/docs/mcp/overview) · [heatshot.ai/docs/quickstart/mcp](https://heatshot.ai/docs/quickstart/mcp)
- **Hosted MCP endpoint:** `https://api.heatshot.ai/mcp`
- **Official MCP Registry:** `ai.heatshot/mcp` ([registry.modelcontextprotocol.io](https://registry.modelcontextprotocol.io))
- **Portable `design-loop` workflow skill (`agentskills.io`):** `npx skills add heatshotai/heatshot-docs --skill design-loop`

## Commands

```bash
# Configure Heatshot MCP across Claude Code, Codex, Cursor, Meta Muse Code, xAI Grok Build, and Devin Desktop
npx @heatshotai/cli init --dry-run --json
npx @heatshotai/cli init --yes

# Authenticate via OAuth PKCE or headless RFC 8628 Device Authorization Grant
npx @heatshotai/cli login
npx @heatshotai/cli login --device

# Inspect API reachability, credentials, credits, and browser readiness
npx @heatshotai/cli doctor --json

# Run analyses and simulated visits directly from a terminal or CI shell
npx @heatshotai/cli analyze --url https://heatshot.ai --json
npx @heatshotai/cli simulate --url https://heatshot.ai --wait --json
npx @heatshotai/cli credits --json
```

All commands support `--yes`, `--dry-run`, and `--json`, and operate without blocking on TTY prompts when `CI=true` or in non-interactive shells.

## License

MIT License — see [`LICENSE`](./LICENSE) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
