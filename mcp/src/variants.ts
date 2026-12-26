/**
 * Closed MCP variant & profile registry, HTTP path/query/header resolution, and listing overlay application
 * (E-026 S-204, E-031 S-058).
 *
 * Per ADR 0007, this layer words nothing: every variant's and profile's instructions, tool descriptions, parameter
 * descriptions, and JSON next_calls rules are authored in Python (`service/mcp_text.py`, `features/mcp_v2_defs.py`,
 * `features/mcp_core_defs.py`) and exported into `mcp/src/listing.json` (`variants`, `profiles`).
 */

import type { NextRule } from './next.js';

export const MCP_VARIANTS = ['v1', 'v2'] as const;
export type McpVariant = (typeof MCP_VARIANTS)[number];
export const DEFAULT_MCP_VARIANT: McpVariant = 'v1';
export const MCP_VARIANT_HEADER = 'x-heatshot-mcp-variant';

export const MCP_PROFILES = ['full', 'core', 'directory'] as const;
export type McpProfile = (typeof MCP_PROFILES)[number];
export const DEFAULT_MCP_PROFILE: McpProfile = 'full';
export const MCP_PROFILE_HEADER = 'x-heatshot-mcp-profile';

/** Internal MCP resource path header forwarded from this layer to Python API `/v1/whoami` (derived strictly from
 * request pathname; never trusted from external callers). */
export const MCP_RESOURCE_HEADER = 'x-heatshot-mcp-resource';
export const MCP_RESOURCE_PATHS = ['/mcp', '/mcp/v1', '/mcp/v2', '/mcp/core', '/mcp/directory'] as const;
export type McpResourcePath = (typeof MCP_RESOURCE_PATHS)[number];

export function isMcpVariant(value: string): value is McpVariant {
  return (MCP_VARIANTS as readonly string[]).includes(value);
}

export function isMcpProfile(value: string): value is McpProfile {
  return (MCP_PROFILES as readonly string[]).includes(value);
}

/** Validate a variant name from CLI, environment, or server options; throws naming allowed variants on invalid input. */
export function parseMcpVariant(value: string, source = 'variant'): McpVariant {
  const trimmed = value.trim();
  if (!isMcpVariant(trimmed)) {
    throw new Error(`unknown MCP ${source} ${JSON.stringify(trimmed)}; allowed: ${MCP_VARIANTS.join(', ')}`);
  }
  return trimmed;
}

/** Validate a profile name from environment or server options; throws naming allowed profiles on invalid input. */
export function parseMcpProfile(value: string, source = 'profile'): McpProfile {
  const trimmed = value.trim();
  if (!isMcpProfile(trimmed)) {
    throw new Error(`unknown MCP ${source} ${JSON.stringify(trimmed)}; allowed: ${MCP_PROFILES.join(', ')}`);
  }
  return trimmed;
}

/** Fail-closed HTTP 400 JSON error for an unknown `X-Heatshot-Mcp-Variant` header value. */
export function unknownVariantResponse(raw: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 'unknown_mcp_variant',
        message: `unknown MCP variant ${JSON.stringify(raw)}; allowed: ${MCP_VARIANTS.join(', ')}`,
        allowed: [...MCP_VARIANTS],
      },
    }),
    { status: 400, headers: { 'Content-Type': 'application/json' } }
  );
}

/** Fail-closed HTTP 400 JSON error for an unknown or conflicting `?profile=` / `X-Heatshot-Mcp-Profile` value. */
export function unknownProfileResponse(raw: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 'unknown_mcp_profile',
        message: `unknown MCP profile ${JSON.stringify(raw)}; allowed: ${MCP_PROFILES.join(', ')}`,
        allowed: [...MCP_PROFILES],
      },
    }),
    { status: 400, headers: { 'Content-Type': 'application/json' } }
  );
}

export type HttpVariantResolution =
  | { ok: true; variant: McpVariant }
  | { ok: false; status: 404 }
  | { ok: false; status: 400; raw: string };

/**
 * Resolve the MCP variant for an incoming HTTP request (backward-compatible helper preserved for existing callers):
 * - `/mcp` or `/mcp/` -> optional `X-Heatshot-Mcp-Variant` header override (400 if unknown/blank), else `defaultVariant`
 * - `/mcp/v1`, `/mcp/v1/` -> `v1` (explicit path takes precedence over header)
 * - `/mcp/v2`, `/mcp/v2/` -> `v2` (explicit path takes precedence over header)
 * - any other path or unknown subpath (e.g. `/mcp/v99`, `/mcp/foo`, `/MCP`) -> 404 (fail closed)
 */
export function resolveHttpVariant(
  pathname: string,
  headers: Headers,
  endpoint = '/mcp',
  defaultVariant: McpVariant = DEFAULT_MCP_VARIANT
): HttpVariantResolution {
  const cleanEndpoint = endpoint.replace(/\/$/, '') || '/';
  const cleanPath = pathname.replace(/\/$/, '') || '/';
  if (cleanPath === cleanEndpoint) {
    const raw = headers.get(MCP_VARIANT_HEADER);
    if (raw === null) return { ok: true, variant: defaultVariant };
    const trimmed = raw.trim();
    if (isMcpVariant(trimmed)) return { ok: true, variant: trimmed };
    return { ok: false, status: 400, raw: trimmed };
  }
  const prefix = cleanEndpoint === '/' ? '/' : `${cleanEndpoint}/`;
  if (cleanPath.startsWith(prefix)) {
    const sub = cleanPath.slice(prefix.length);
    if (isMcpVariant(sub)) return { ok: true, variant: sub };
  }
  return { ok: false, status: 404 };
}

export type HttpRouteResolution =
  | { ok: true; variant: McpVariant; profile: McpProfile; resourcePath: McpResourcePath }
  | { ok: false; status: 404 }
  | { ok: false; status: 400; kind: 'variant' | 'profile'; raw: string };

function resolveVariantHeader(
  headers: Headers,
  defaultVariant: McpVariant
): { ok: true; variant: McpVariant } | { ok: false; raw: string } {
  const raw = headers.get(MCP_VARIANT_HEADER);
  if (raw === null) return { ok: true, variant: defaultVariant };
  const trimmed = raw.trim();
  if (isMcpVariant(trimmed)) return { ok: true, variant: trimmed };
  return { ok: false, raw: trimmed };
}

function resolveProfileParamAndHeader(
  url: URL,
  headers: Headers,
  defaultProfile: McpProfile
): { ok: true; profile: McpProfile } | { ok: false; raw: string } {
  const queryVals = url.searchParams.getAll('profile');
  let queryProfile: McpProfile | undefined;
  if (queryVals.length > 0) {
    // Reject multiple values or any unknown/blank value fail-closed.
    const trimmed = queryVals[0].trim();
    if (queryVals.length > 1 || !isMcpProfile(trimmed)) {
      return { ok: false, raw: queryVals.length > 1 ? queryVals.join(',') : trimmed };
    }
    queryProfile = trimmed;
  }
  const rawHeader = headers.get(MCP_PROFILE_HEADER);
  let headerProfile: McpProfile | undefined;
  if (rawHeader !== null) {
    // Always validate X-Heatshot-Mcp-Profile even when ?profile= is also supplied.
    const trimmed = rawHeader.trim();
    if (!isMcpProfile(trimmed)) {
      return { ok: false, raw: trimmed };
    }
    headerProfile = trimmed;
  }
  if (queryProfile !== undefined && headerProfile !== undefined && queryProfile !== headerProfile) {
    return { ok: false, raw: `${queryProfile} vs ${headerProfile}` };
  }
  return { ok: true, profile: queryProfile ?? headerProfile ?? defaultProfile };
}

/**
 * Derive the closed MCP OAuth resource path strictly from a request pathname (never from caller headers).
 */
export function resourcePathFromPathname(pathname: string, endpoint = '/mcp'): McpResourcePath {
  const cleanEndpoint = endpoint.replace(/\/$/, '') || '/';
  const cleanPath = pathname.replace(/\/$/, '') || '/';
  const prefix = cleanEndpoint === '/' ? '/' : `${cleanEndpoint}/`;
  if (cleanPath.startsWith(prefix)) {
    const sub = cleanPath.slice(prefix.length);
    if (sub === 'v1') return '/mcp/v1';
    if (sub === 'v2') return '/mcp/v2';
    if (sub === 'core') return '/mcp/core';
    if (sub === 'directory') return '/mcp/directory';
  }
  return '/mcp';
}

/**
 * Resolve `(variant, profile, resourcePath)` orthogonally for an incoming HTTP request (fail-closed):
 * - `/mcp`, `/mcp/` -> header/default variant + `?profile=` / `X-Heatshot-Mcp-Profile` / default profile (`resourcePath: '/mcp'`);
 *   conflicting or invalid `?profile=` / `X-Heatshot-Mcp-Profile` fails closed with HTTP 400
 * - `/mcp/v1`, `/mcp/v1/` -> `v1` + `?profile=` / header / default profile (`resourcePath: '/mcp/v1'`)
 * - `/mcp/v2`, `/mcp/v2/` -> `v2` + `?profile=` / header / default profile (`resourcePath: '/mcp/v2'`)
 * - `/mcp/core`, `/mcp/core/` -> header/default variant + `core` profile (`resourcePath: '/mcp/core'`);
 *   any `?profile=` or `X-Heatshot-Mcp-Profile` value other than `'core'` (including `'full'`, blank, uppercase, or bogus) fails closed with HTTP 400
 * - any unknown subpath (e.g. `/mcp/v99`, `/mcp/foo`, `/mcp/core/extra`, `/MCP/core`) -> HTTP 404
 */
export function resolveHttpRoute(
  url: URL,
  headers: Headers,
  endpoint = '/mcp',
  defaultVariant: McpVariant = DEFAULT_MCP_VARIANT,
  defaultProfile: McpProfile = DEFAULT_MCP_PROFILE
): HttpRouteResolution {
  const cleanEndpoint = endpoint.replace(/\/$/, '') || '/';
  const cleanPath = url.pathname.replace(/\/$/, '') || '/';

  if (cleanPath === cleanEndpoint) {
    const v = resolveVariantHeader(headers, defaultVariant);
    if (!v.ok) return { ok: false, status: 400, kind: 'variant', raw: v.raw };
    const p = resolveProfileParamAndHeader(url, headers, defaultProfile);
    if (!p.ok) return { ok: false, status: 400, kind: 'profile', raw: p.raw };
    if (p.profile === 'directory' && v.variant !== 'v1') {
      return { ok: false, status: 400, kind: 'variant', raw: v.variant };
    }
    return { ok: true, variant: v.variant, profile: p.profile, resourcePath: '/mcp' };
  }

  const prefix = cleanEndpoint === '/' ? '/' : `${cleanEndpoint}/`;
  if (cleanPath.startsWith(prefix)) {
    const sub = cleanPath.slice(prefix.length);
    if (isMcpVariant(sub)) {
      const p = resolveProfileParamAndHeader(url, headers, defaultProfile);
      if (!p.ok) return { ok: false, status: 400, kind: 'profile', raw: p.raw };
      if (p.profile === 'directory' && sub !== 'v1') {
        return { ok: false, status: 400, kind: 'variant', raw: sub };
      }
      const resourcePath: McpResourcePath = sub === 'v1' ? '/mcp/v1' : '/mcp/v2';
      return { ok: true, variant: sub, profile: p.profile, resourcePath };
    }
    if (sub === 'core') {
      const v = resolveVariantHeader(headers, defaultVariant);
      if (!v.ok) return { ok: false, status: 400, kind: 'variant', raw: v.raw };
      const p = resolveProfileParamAndHeader(url, headers, 'core');
      if (!p.ok) return { ok: false, status: 400, kind: 'profile', raw: p.raw };
      if (p.profile !== 'core') {
        return { ok: false, status: 400, kind: 'profile', raw: p.profile };
      }
      return { ok: true, variant: v.variant, profile: 'core', resourcePath: '/mcp/core' };
    }
    if (sub === 'directory') {
      // Pin variant strictly to v1 on /mcp/directory so v2's local-zip guidance can never activate.
      const rawVar = headers.get(MCP_VARIANT_HEADER);
      if (rawVar !== null && rawVar.trim() !== 'v1') {
        return { ok: false, status: 400, kind: 'variant', raw: rawVar.trim() };
      }
      const p = resolveProfileParamAndHeader(url, headers, 'directory');
      if (!p.ok) return { ok: false, status: 400, kind: 'profile', raw: p.raw };
      if (p.profile !== 'directory') {
        return { ok: false, status: 400, kind: 'profile', raw: p.profile };
      }
      return { ok: true, variant: 'v1', profile: 'directory', resourcePath: '/mcp/directory' };
    }
  }

  return { ok: false, status: 404 };
}

/**
 * Apply `param_path -> description` overrides onto a cloned `inputSchema`, matching Python's
 * `service/mcp_lint.py:apply_param_overrides` traversal through `properties`, `items`, and `anyOf`.
 */
export function applyParamOverrides(
  schema: Record<string, unknown>,
  overrides: Record<string, string>
): Record<string, unknown> {
  const out = structuredClone(schema);

  const apply = (node: unknown, segs: string[], desc: string): number => {
    if (!node || typeof node !== 'object' || Array.isArray(node) || !segs.length) return 0;
    const obj = node as Record<string, unknown>;
    const [seg, ...rest] = segs;
    let hits = 0;
    const props = obj.properties;
    if (props && typeof props === 'object' && !Array.isArray(props) && Object.prototype.hasOwnProperty.call(props, seg)) {
      const target = (props as Record<string, unknown>)[seg];
      if (target && typeof target === 'object' && !Array.isArray(target)) {
        if (!rest.length) {
          (target as Record<string, unknown>).description = desc;
          hits += 1;
        } else {
          hits += apply(target, rest, desc);
        }
      }
    }
    if (obj.items && typeof obj.items === 'object' && !Array.isArray(obj.items)) {
      hits += apply(obj.items, segs, desc);
    }
    if (Array.isArray(obj.anyOf)) {
      for (const branch of obj.anyOf) {
        if (branch && typeof branch === 'object' && !Array.isArray(branch)) {
          hits += apply(branch, segs, desc);
        }
      }
    }
    return hits;
  };

  for (const [path, desc] of Object.entries(overrides)) {
    const segs = path.split('.').filter(Boolean);
    if (!segs.length || apply(out, segs, desc) === 0) {
      throw new Error(`parameter override path ${JSON.stringify(path)} matched no property in inputSchema`);
    }
  }
  return out;
}

/**
 * Remove named top-level properties (and their `required` entries) from a cloned `inputSchema`, matching Python's
 * `service/mcp_lint.py:apply_drop_params`.
 */
export function applyDropParams(
  schema: Record<string, unknown>,
  dropParams: readonly string[]
): Record<string, unknown> {
  const out = structuredClone(schema);
  const props = out.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    throw new Error('inputSchema has no properties object for drop_params');
  }
  const propMap = props as Record<string, unknown>;
  for (const param of dropParams) {
    if (!Object.prototype.hasOwnProperty.call(propMap, param)) {
      throw new Error(`drop_params names property ${JSON.stringify(param)} not present in inputSchema.properties`);
    }
    delete propMap[param];
    if (Array.isArray(out.required)) {
      out.required = (out.required as unknown[]).filter((r) => r !== param);
      if ((out.required as unknown[]).length === 0) delete out.required;
    }
  }
  return out;
}

/**
 * Apply/narrow `enum` constraints on named top-level properties of a cloned `inputSchema`, supporting both
 * direct `{type: "string"}` schemas and nullable `anyOf: [{type: "string"}, {type: "null"}]`, matching Python's
 * `service/mcp_lint.py:apply_param_enums`.
 */
export function applyParamEnums(
  schema: Record<string, unknown>,
  paramEnums: Record<string, readonly string[]>
): Record<string, unknown> {
  const out = structuredClone(schema);
  const props = out.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    throw new Error('inputSchema has no properties object for param_enums');
  }
  const propMap = props as Record<string, unknown>;
  for (const [param, rawValues] of Object.entries(paramEnums)) {
    const target = propMap[param];
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      throw new Error(`param_enums names property ${JSON.stringify(param)} not present in inputSchema.properties`);
    }
    const values = [...rawValues];
    if (!values.length) {
      throw new Error(`param_enums[${JSON.stringify(param)}] must be a non-empty list of strings`);
    }
    const obj = target as Record<string, unknown>;
    if (obj.type === 'string' || Object.prototype.hasOwnProperty.call(obj, 'enum')) {
      obj.enum = values;
    } else if (Array.isArray(obj.anyOf)) {
      let matched = 0;
      for (const branch of obj.anyOf) {
        if (branch && typeof branch === 'object' && !Array.isArray(branch)) {
          const b = branch as Record<string, unknown>;
          if (b.type === 'string' || Object.prototype.hasOwnProperty.call(b, 'enum')) {
            b.enum = values;
            matched += 1;
          }
        }
      }
      if (matched === 0) {
        throw new Error(`param_enums[${JSON.stringify(param)}] anyOf has no string branch`);
      }
    } else {
      throw new Error(`param_enums[${JSON.stringify(param)}] is neither a string property nor a nullable string anyOf`);
    }
  }
  return out;
}

export type VariantOverlay = {
  instructions?: string;
  descriptions?: Record<string, string>;
  params?: Record<string, Record<string, string>>;
  next_calls?: Record<string, NextRule[]>;
};

export type ProfileOverlay = VariantOverlay & {
  tools?: string[];
  drop_params?: Record<string, string[]>;
  param_enums?: Record<string, Record<string, string[]>>;
};

export type ResolvedVariantListing = {
  instructions: string;
  tools: any[];
  nextCalls: Record<string, NextRule[]>;
};

/** Resolve `(instructions, tools, nextCalls)` for `(variant, profile)` from `listing.json` without mutating `v1` or `v2`. */
export function resolveVariantListing(
  rawListing: any,
  variant: McpVariant,
  profile: McpProfile = DEFAULT_MCP_PROFILE
): ResolvedVariantListing {
  const baseNext = (rawListing.next_calls ?? {}) as Record<string, NextRule[]>;
  let resolved: ResolvedVariantListing;
  if (variant === DEFAULT_MCP_VARIANT) {
    resolved = {
      instructions: rawListing.instructions as string,
      tools: rawListing.tools as any[],
      nextCalls: baseNext,
    };
  } else {
    const ov = ((rawListing.variants ?? {})[variant] ?? {}) as VariantOverlay;
    const descriptions = ov.descriptions ?? {};
    const params = ov.params ?? {};
    const tools = (rawListing.tools as any[]).map((def) => {
      const hasDesc = Object.prototype.hasOwnProperty.call(descriptions, def.name);
      const hasParams = Object.prototype.hasOwnProperty.call(params, def.name);
      if (!hasDesc && !hasParams) return def;
      return {
        ...def,
        ...(hasDesc ? { description: descriptions[def.name] } : {}),
        ...(hasParams ? { inputSchema: applyParamOverrides(def.inputSchema ?? {}, params[def.name]) } : {}),
      };
    });
    resolved = {
      instructions: ov.instructions ?? (rawListing.instructions as string),
      tools,
      nextCalls: { ...baseNext, ...(ov.next_calls ?? {}) },
    };
  }

  if (profile === DEFAULT_MCP_PROFILE) {
    return resolved;
  }

  const prof = ((rawListing.profiles ?? {})[profile] ?? null) as ProfileOverlay | null;
  if (!prof || !Array.isArray(prof.tools) || !prof.tools.length) {
    throw new Error(`profile ${JSON.stringify(profile)} is missing from listing.profiles`);
  }

  const byName = new Map<string, any>(resolved.tools.map((t) => [t.name, t]));
  const descriptions = prof.descriptions ?? {};
  const dropParams = prof.drop_params ?? {};
  const paramEnums = prof.param_enums ?? {};
  const params = prof.params ?? {};
  const allowed = new Set<string>();
  const coreTools: any[] = [];
  for (const name of prof.tools) {
    const def = byName.get(name);
    if (!def) throw new Error(`profile ${JSON.stringify(profile)} names unknown tool ${JSON.stringify(name)}`);
    if (allowed.has(name)) continue;
    allowed.add(name);
    const hasDesc = Object.prototype.hasOwnProperty.call(descriptions, name);
    const hasDrop = Object.prototype.hasOwnProperty.call(dropParams, name);
    const hasEnums = Object.prototype.hasOwnProperty.call(paramEnums, name);
    const hasParams = Object.prototype.hasOwnProperty.call(params, name);
    if (!hasDesc && !hasDrop && !hasEnums && !hasParams) {
      coreTools.push(def);
      continue;
    }
    let nextSchema = (def.inputSchema ?? {}) as Record<string, unknown>;
    if (hasDrop) nextSchema = applyDropParams(nextSchema, dropParams[name]);
    if (hasEnums) nextSchema = applyParamEnums(nextSchema, paramEnums[name]);
    if (hasParams) nextSchema = applyParamOverrides(nextSchema, params[name]);
    coreTools.push({
      ...def,
      ...(hasDesc ? { description: descriptions[name] } : {}),
      ...(hasDrop || hasEnums || hasParams ? { inputSchema: nextSchema } : {}),
    });
  }

  const scopedNext: Record<string, NextRule[]> = {};
  for (const [toolName, rules] of Object.entries(resolved.nextCalls)) {
    if (!allowed.has(toolName)) continue;
    const kept = (rules ?? []).filter((r) => allowed.has(r.name));
    if (kept.length) scopedNext[toolName] = kept;
  }
  for (const [toolName, rules] of Object.entries(prof.next_calls ?? {})) {
    if (!allowed.has(toolName)) continue;
    scopedNext[toolName] = rules;
  }

  return {
    instructions: prof.instructions ?? resolved.instructions,
    tools: coreTools,
    nextCalls: scopedNext,
  };
}
