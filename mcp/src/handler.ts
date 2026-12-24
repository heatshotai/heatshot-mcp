/**
 * The Web-standard entry for a function host (a Vercel Node function): one stateless MCP request in, one response out.
 * The multi-variant & multi-profile router (`/mcp`, `/mcp/v1`, `/mcp/v2`, `/mcp/core`, `?profile=core`, plus
 * `X-Heatshot-Mcp-Variant` / `X-Heatshot-Mcp-Profile`) is built once per instance and reused across requests.
 */

import { resolveHeatshotMcpMppTarget } from './payments/index.js';
import { createHeatshotMcpRouter, type McpVariantRouter } from './server.js';

let router: McpVariantRouter | undefined;

export async function handle(request: Request): Promise<Response> {
  router ??= createHeatshotMcpRouter({
    logger: console,
    mpp: { resolveTarget: resolveHeatshotMcpMppTarget },
  });
  return router.fetch(request);
}

export { handle as GET, handle as POST, handle as OPTIONS, handle as DELETE };
