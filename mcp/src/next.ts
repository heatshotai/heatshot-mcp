/**
 * The next calls of a JSON tool's answer (`next_calls: [{name, arguments, why}]`, S-171), filled from the declarative
 * rules the API defines (listing.json `next_calls`, exported from service/compact.py JSON_NEXT_RULES). This evaluates
 * the rules exactly as service/compact.py apply_rules does and words nothing itself (ADR 0007): every name, argument
 * template and `why` comes from the listing.
 *
 * A rule: {name, arguments, why, when?}. In arguments, {"$from": "<root>.<path>"} takes a value of the answer (`resp`)
 * or of the call's arguments (`args`); a path segment `*` takes the first entry (of a list or an object's values, in
 * order) where the rest of the path resolves; a value that does not resolve (absent or null) leaves the rule out.
 * `when`: {path, equals | not_equals | present}, or a list of them that must all hold.
 */

export type NextCall = { name: string; arguments: Record<string, unknown>; why: string };
type When = { path: string; equals?: unknown; not_equals?: unknown; present?: boolean };
export type NextRule = { name: string; arguments: unknown; why: string; when?: When | When[] };

const MISSING = Symbol('missing');
type Roots = { resp: unknown; args: unknown };

function resolve(value: unknown, segs: string[]): unknown {
  if (!segs.length) return value === null || value === undefined ? MISSING : value;
  const [seg, ...rest] = segs;
  if (seg === '*') {
    const entries = Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : [];
    for (const v of entries) {
      const r = resolve(v, rest);
      if (r !== MISSING) return r;
    }
    return MISSING;
  }
  if (Array.isArray(value)) {
    return /^\d+$/.test(seg) && Number(seg) < value.length ? resolve(value[Number(seg)], rest) : MISSING;
  }
  if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, seg)) {
    return resolve((value as Record<string, unknown>)[seg], rest);
  }
  return MISSING;
}

function path(p: string, roots: Roots): unknown {
  const [root, ...segs] = p.split('.');
  return resolve((roots as Record<string, unknown>)[root], segs);
}

function fill(value: unknown, roots: Roots): unknown {
  if (Array.isArray(value)) {
    const out = value.map((v) => fill(v, roots));
    return out.some((v) => v === MISSING) ? MISSING : out;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$from') return path(String((value as { $from: string }).$from), roots);
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      const r = fill((value as Record<string, unknown>)[k], roots);
      if (r === MISSING) return MISSING;
      out[k] = r;
    }
    return out;
  }
  return value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function holds(when: When | When[] | undefined, roots: Roots): boolean {
  if (!when) return true;
  if (Array.isArray(when)) return when.every((w) => holds(w, roots));
  const v = path(when.path, roots);
  if ('equals' in when) return v !== MISSING && deepEqual(v, when.equals);
  if ('not_equals' in when) return v === MISSING || !deepEqual(v, when.not_equals);
  return (v !== MISSING) === Boolean(when.present);
}

/** The next calls the rules give for one answer. */
export function nextCalls(rules: NextRule[] | undefined, resp: unknown, args: unknown): NextCall[] {
  const roots: Roots = { resp: resp ?? {}, args: args ?? {} };
  const out: NextCall[] = [];
  for (const r of rules ?? []) {
    if (!holds(r.when, roots)) continue;
    const a = fill(r.arguments, roots);
    if (a && a !== MISSING && typeof a === 'object' && !Array.isArray(a)) {
      out.push({ name: r.name, arguments: a as Record<string, unknown>, why: r.why });
    }
  }
  return out;
}
