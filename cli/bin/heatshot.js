#!/usr/bin/env node
/**
 * Thin `@heatshotai/cli` executable delegating to `@heatshotai/mcp/cli`.
 * Preserves argv, stdout/stderr, TTY/CI semantics, and exit codes.
 */
import '@heatshotai/mcp/cli';
