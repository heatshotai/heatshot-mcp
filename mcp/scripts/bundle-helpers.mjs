#!/usr/bin/env node
/**
 * Bundle local-survey and virtual-clock helper scripts into `mcp/dist/assets/`
 * during `@heatshotai/mcp` build so published npm tarballs carry them directly
 * without ever falling back to untrusted CWD files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(MCP_DIR, '..');
const OUT_DIR = path.join(MCP_DIR, 'dist', 'assets');

const ASSETS = [
  {
    name: 'capture-survey.mjs',
    sources: [
      path.join(REPO_ROOT, 'tools', 'local-survey', 'capture-survey.mjs'),
      path.join(MCP_DIR, 'assets', 'capture-survey.mjs'),
    ],
  },
  {
    name: 'play_clock.js',
    sources: [
      path.join(REPO_ROOT, 'render', 'play_clock.js'),
      path.join(MCP_DIR, 'assets', 'play_clock.js'),
    ],
  },
];

const inMonorepo =
  fs.existsSync(path.join(REPO_ROOT, 'tools', 'local-survey')) ||
  fs.existsSync(path.join(REPO_ROOT, 'render'));
const hasLocalAssets = fs.existsSync(path.join(MCP_DIR, 'assets'));
const strict = inMonorepo || hasLocalAssets || process.env.HEATSHOT_REQUIRE_BUNDLED_HELPERS === '1';

fs.mkdirSync(OUT_DIR, { recursive: true });

for (const asset of ASSETS) {
  const found = asset.sources.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    if (strict) {
      console.error(
        `bundle-helpers: missing required source for ${asset.name} (checked: ${asset.sources.join(', ')})`,
      );
      process.exit(1);
    }
    continue;
  }
  const dest = path.join(OUT_DIR, asset.name);
  fs.copyFileSync(found, dest);
}
