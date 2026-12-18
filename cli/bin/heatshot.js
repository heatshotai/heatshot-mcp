#!/usr/bin/env node
/**
 * Thin `@heatshot/cli` executable delegating to `@heatshot/mcp/cli`.
 * Preserves argv, stdout/stderr, TTY/CI semantics, and exit codes.
 */
import '@heatshot/mcp/cli';
