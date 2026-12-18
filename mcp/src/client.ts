/**
 * Which client is asking, for the one place the answer differs by client: the tool annotations ChatGPT is served
 * (listing.json `chatgpt_annotations`, exported from service/mcp_server.py: readOnlyHint false on the tools that spend
 * credits or keep what they are sent, OpenAI's definitions; the founder, 2026-11-15). Every other client gets the
 * listing exactly as before.
 *
 * ChatGPT connects through OpenAI's shared MCP client and names itself with a bare `openai-mcp`, in `clientInfo.name`
 * and in the User-Agent (`openai-mcp/1.0.0`); OpenAI's other surfaces add a label in both: `(Codex)`,
 * `(Responses API)`, `(Agent Builder)`. Taken from public servers that act on it: PostHog (posthog/posthog#92738,
 * "isChatGptClient": the unlabeled openai-mcp surface), Neon (mcp-server-neon#342: `openai-mcp/1.0.0` is chatgpt,
 * `openai-mcp/1.0.0 (Codex)` is codex) and Basic Memory (basic-memory#1035: `openai-mcp` / `openai-mcp/1.0.0` in
 * clientInfo, anything else fails closed). A `(ChatGPT)` label is accepted too (PostHog's analytics expect it; no
 * request is known to carry it).
 *
 * Fail closed: the name and the User-Agent must both look like ChatGPT when both are given (a name and an agent that
 * disagree is a client we cannot place); with one of them, it decides; with neither, the client is not ChatGPT.
 */

const OPENAI_MCP = /^openai-mcp(?:\/[0-9A-Za-z.+_-]*)?(?:\s*\(([^()]*)\))?(?:\/[0-9A-Za-z.+_-]*)?$/i;

/** Does one identifying string (a clientInfo name or a User-Agent) name ChatGPT's surface of OpenAI's client? */
export function namesChatGpt(value: string): boolean {
  const m = OPENAI_MCP.exec(value.trim());
  if (!m) return false;
  const label = m[1]?.trim();
  return !label || label.toLowerCase() === 'chatgpt';
}

/** The client of one request is ChatGPT: its clientInfo name and its User-Agent, as above. */
export function isChatGptClient(name: string | undefined, userAgent: string | undefined): boolean {
  const n = name?.trim() || undefined;
  const ua = userAgent?.trim() || undefined;
  if (n && ua) return namesChatGpt(n) && namesChatGpt(ua);
  if (n) return namesChatGpt(n);
  if (ua) return namesChatGpt(ua);
  return false;
}
