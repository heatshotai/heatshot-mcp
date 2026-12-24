/**
 * Node HTTP entry for hosting the stateless MCP service at `/mcp` (v1 default, plus `/mcp/v1`, `/mcp/v2`, `/mcp/core`,
 * `?profile=core`, and `X-Heatshot-Mcp-Variant` / `X-Heatshot-Mcp-Profile` header selection). The default export is a
 * `node:http` server; it listens directly when running outside serverless hosting (`PORT`, default 3000) and forwards
 * tool calls to `HEATSHOT_API_URL`.
 */

import { resolveHeatshotMcpMppTarget } from './payments/index.js';
import { createHeatshotMcpRouter } from './server.js';

const server = createHeatshotMcpRouter({
  logger: console,
  standalone: false,
  mpp: { resolveTarget: resolveHeatshotMcpMppTarget },
}).createNodeServer({ endpoint: '/mcp' });

if (!process.env.VERCEL) {
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, process.env.HOST ?? '0.0.0.0', () =>
    console.error(`heatshot-mcp: serving /mcp (/mcp/v1, /mcp/v2) on :${port} -> ${process.env.HEATSHOT_API_URL ?? 'https://api.heatshot.ai'}`));
}

export default server;
