/**
 * The MCP prompts the server offers (`prompts/list`, `prompts/get`): the agent-skill mirror (E-023, S-176), one prompt
 * per workflow skill, so hosts without Claude Code plugins get the same workflows. With prompts the server advertises
 * the `prompts` capability (mcp/src/runtime.ts registers the prompt handlers only when there are prompts); the tools
 * and every tool answer are unchanged.
 *
 * The seam: `loadPrompts()` is synchronous and called once when the server is created (server.ts passes its result to
 * the runtime unless the caller gives `prompts` itself, as the tests do); E-023 replaces only its body. A prompt's
 * messages are built from the arguments the client passes; the runtime checks the required ones first.
 */

export type McpPromptArgument = { name: string; description?: string; required?: boolean };

export type McpPromptMessage = {
  role: 'user' | 'assistant';
  content: { type: 'text'; text: string };
};

export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: McpPromptArgument[];
  /** The prompt's messages for the given arguments (every required argument present, as strings). */
  messages: (args: Record<string, string>) => McpPromptMessage[];
}

// The workflow skills' prompts mirror (E-023, S-176): generated from agent-skills/skills/*/SKILL.md by
// `python3 tools/skills/skillgen.py` (its --check fails when this file is stale). Every word a prompt says comes
// from there: this layer words nothing (ADR 0007), it only appends the user's arguments by the file's own `render` rule.
import generated from './prompts.json' with { type: 'json' };

type GeneratedPrompt = {
  name: string;
  title: string;
  description: string;
  arguments: McpPromptArgument[];
  text: string;
};

type Generated = {
  render: { task_heading: string; labels: Record<string, string> };
  prompts: GeneratedPrompt[];
};

const FILE = generated as unknown as Generated;

/** A prompt's text with the user's arguments, by prompts.json's `render` rule (skillgen.render, the same bytes): the
 * text, then, when any argument is a string not empty after trimming, the task heading and one "- <label>: <value>"
 * line per given argument, in the prompt's argument order. Unknown arguments are ignored. */
export function renderPrompt(prompt: GeneratedPrompt, args: Record<string, string>): string {
  const lines: string[] = [];
  for (const a of prompt.arguments) {
    const v = args[a.name];
    if (typeof v === 'string' && v.trim()) lines.push(`- ${FILE.render.labels[a.name] ?? a.name}: ${v.trim()}`);
  }
  return lines.length ? `${prompt.text}\n${FILE.render.task_heading}\n\n${lines.join('\n')}\n` : prompt.text;
}

/** The prompts this server offers: one per workflow skill, from the generated prompts.json. */
export function loadPrompts(): McpPrompt[] {
  return FILE.prompts.map((p) => ({
    name: p.name,
    title: p.title,
    description: p.description,
    arguments: p.arguments.map((a) => ({ ...a })),
    messages: (args: Record<string, string>) => [{ role: 'user', content: { type: 'text', text: renderPrompt(p, args) } }],
  }));
}
