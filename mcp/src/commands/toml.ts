/**
 * Dependency-free, fail-closed TOML 1.0 structural validator and `[mcp_servers.heatshot]` updater
 * for OpenAI Codex (`~/.codex/config.toml`) and xAI Grok Build (`~/.config/grok/config.toml`).
 *
 * Guarantees:
 * - Rejects malformed TOML (unclosed headers, strings, arrays, inline tables, invalid bare values,
 *   multiline inline tables, trailing garbage) before writing.
 * - Tracks a full-document canonical key/table path tree: rejects duplicate keys (including inside
 *   inline tables), leaf-vs-table collisions (e.g. `[mcp_servers.heatshot.url]`), dotted/inline-vs-
 *   explicit subtable redefinitions, and `[[mcp_servers.heatshot]]` / `[[mcp_servers]]` array tables.
 * - Replaces bare, double-quoted, or literal-quoted `url` keys without duplication and strips
 *   stdio-only `command` / `args` keys when converting an existing `[mcp_servers.heatshot]` block to HTTP.
 * - Masks all `headers`, `http_headers`, and `env` values (dropping trailing comments on masked lines
 *   and handling triple-quoted strings safely) in scoped `heatshotBefore` / `heatshotAfter` snippets.
 */

export interface TomlUpsertResult {
  next: string;
  changed: boolean;
  heatshotBefore: string | null;
  heatshotAfter: string;
}

const KEY_SEG = `(?:[A-Za-z0-9_-]+|"(?:[^"\\\\]|\\\\.)*"|'[^']*')`;
const DOTTED_KEY_RE = new RegExp(`^${KEY_SEG}(?:\\s*\\.\\s*${KEY_SEG})*$`);
const TABLE_HEADER_RE = new RegExp(
  `^\\s*(\\[\\[?)\\s*(${KEY_SEG}(?:\\s*\\.\\s*${KEY_SEG})*)\\s*(\\]\\]?)(?:\\s*(?:#.*)?)?$`,
);

function parseKeySegments(raw: string): string[] {
  const segs: string[] = [];
  let i = 0;
  const s = raw.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
    if (s[i] === '"') {
      let j = i + 1;
      let escaped = false;
      while (j < s.length) {
        if (escaped) escaped = false;
        else if (s[j] === '\\') escaped = true;
        else if (s[j] === '"') break;
        j += 1;
      }
      if (j >= s.length) throw new Error(`Unclosed quoted key in TOML: ${raw}`);
      segs.push(JSON.parse(s.slice(i, j + 1)));
      i = j + 1;
    } else if (s[i] === "'") {
      const j = s.indexOf("'", i + 1);
      if (j === -1) throw new Error(`Unclosed literal key in TOML: ${raw}`);
      segs.push(s.slice(i + 1, j));
      i = j + 1;
    } else {
      let j = i;
      while (j < s.length && /[A-Za-z0-9_-]/.test(s[j])) j += 1;
      if (j === i) throw new Error(`Invalid TOML key segment near: ${s.slice(i)}`);
      segs.push(s.slice(i, j));
      i = j;
    }
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
    if (i < s.length) {
      if (s[i] !== '.') throw new Error(`Expected '.' in TOML dotted key: ${raw}`);
      i += 1;
    }
  }
  if (segs.length === 0) throw new Error(`Empty TOML key: ${raw}`);
  return segs;
}

/** Find the index of the top-level `=` separating key and value on a TOML assignment line, or -1. */
function findAssignmentEquals(line: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '#') return -1;
    else if (ch === '=') return i;
  }
  return -1;
}

interface ScanState {
  inTripleDouble: boolean;
  inTripleSingle: boolean;
  bracketDepth: number;
  braceDepth: number;
}

/** Advance scanner state across a single value/continuation line, throwing on unclosed single-line strings,
 * mismatched brackets, or multiline inline tables (invalid in TOML 1.0). */
function scanValueFragment(fragment: string, state: ScanState, lineNo: number): void {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let i = 0;
  while (i < fragment.length) {
    if (state.inTripleDouble) {
      if (fragment.startsWith('"""', i)) {
        // TOML allows up to 2 extra quotes at the end of a triple-quoted basic string ("""" or """"").
        let extra = 0;
        while (extra < 2 && fragment[i + 3 + extra] === '"') extra += 1;
        state.inTripleDouble = false;
        i += 3 + extra;
        continue;
      }
      if (fragment[i] === '\\' && i + 1 < fragment.length) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (state.inTripleSingle) {
      if (fragment.startsWith("'''", i)) {
        let extra = 0;
        while (extra < 2 && fragment[i + 3 + extra] === "'") extra += 1;
        state.inTripleSingle = false;
        i += 3 + extra;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = fragment[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (ch === '#') {
      if (state.braceDepth > 0) {
        throw new Error(`Malformed TOML on line ${lineNo}: comments are not allowed inside inline tables`);
      }
      break;
    }
    if (fragment.startsWith('"""', i)) {
      state.inTripleDouble = true;
      i += 3;
      continue;
    }
    if (fragment.startsWith("'''", i)) {
      state.inTripleSingle = true;
      i += 3;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '[') state.bracketDepth += 1;
    else if (ch === ']') {
      state.bracketDepth -= 1;
      if (state.bracketDepth < 0) throw new Error(`Malformed TOML on line ${lineNo}: unexpected ']'`);
    } else if (ch === '{') state.braceDepth += 1;
    else if (ch === '}') {
      state.braceDepth -= 1;
      if (state.braceDepth < 0) throw new Error(`Malformed TOML on line ${lineNo}: unexpected '}'`);
    }
    i += 1;
  }
  if (inDouble || inSingle) {
    throw new Error(`Malformed TOML on line ${lineNo}: unclosed string literal`);
  }
  if (state.braceDepth > 0) {
    throw new Error(`Malformed TOML on line ${lineNo}: multiline inline tables are invalid in TOML 1.0`);
  }
}

// ---------------------------------------------------------------------------
// Strict TOML 1.0 value parser (recursive descent; zero dependencies)
// ---------------------------------------------------------------------------

type ParsedValueKind = 'inline_table' | 'scalar_or_array';

const TOML_NUMBER_OR_DATE_RE = new RegExp(
  '^(?:' +
    // Booleans
    'true|false|' +
    // RFC 3339 Offset Date-Time, Local Date-Time, Local Date, Local Time
    '\\d{4}-\\d{2}-\\d{2}(?:[Tt ]\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:[Zz]|[+-]\\d{2}:\\d{2})?)?|' +
    '\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?|' +
    // Special floats
    '[+-]?(?:inf|nan)|' +
    // Hex / Octal / Binary integers
    '0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|' +
    '0o[0-7](?:_?[0-7])*|' +
    '0b[01](?:_?[01])*|' +
    // Decimal integers & floats (leading zero only as single 0 before . / e / E)
    '[+-]?(?:0|[1-9](?:_?\\d)*)(?:\\.\\d(?:_?\\d)*)?(?:[eE][+-]?\\d(?:_?\\d)*)?' +
    ')$',
);

class ValueParser {
  private pos = 0;

  constructor(
    private readonly src: string,
    private readonly lineNo: number,
  ) {}

  private skipInlineWs(): void {
    while (this.pos < this.src.length && (this.src[this.pos] === ' ' || this.src[this.pos] === '\t')) {
      this.pos += 1;
    }
  }

  private skipArrayWsAndComments(): void {
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        this.pos += 1;
      } else if (ch === '#') {
        while (this.pos < this.src.length && this.src[this.pos] !== '\n') this.pos += 1;
      } else {
        break;
      }
    }
  }

  private parseBasicEscape(): void {
    if (this.pos >= this.src.length) {
      throw new Error(`Malformed TOML on line ${this.lineNo}: trailing backslash escape`);
    }
    const ch = this.src[this.pos];
    if (ch === 'b' || ch === 't' || ch === 'n' || ch === 'f' || ch === 'r' || ch === '"' || ch === '\\') {
      this.pos += 1;
      return;
    }
    if (ch === 'u') {
      const hex = this.src.slice(this.pos + 1, this.pos + 5);
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) {
        throw new Error(`Malformed TOML on line ${this.lineNo}: invalid \\u escape`);
      }
      this.pos += 5;
      return;
    }
    if (ch === 'U') {
      const hex = this.src.slice(this.pos + 1, this.pos + 9);
      if (!/^[0-9A-Fa-f]{8}$/.test(hex)) {
        throw new Error(`Malformed TOML on line ${this.lineNo}: invalid \\U escape`);
      }
      this.pos += 9;
      return;
    }
    throw new Error(`Malformed TOML on line ${this.lineNo}: invalid escape sequence \\${ch}`);
  }

  private parseTripleDoubleString(): void {
    this.pos += 3;
    while (this.pos < this.src.length) {
      if (this.src.startsWith('"""', this.pos)) {
        let extra = 0;
        while (extra < 2 && this.src[this.pos + 3 + extra] === '"') extra += 1;
        this.pos += 3 + extra;
        return;
      }
      const ch = this.src[this.pos];
      if (ch === '\\') {
        this.pos += 1;
        // Line-ending backslash trims trailing whitespace and newlines inside multiline basic string.
        let ws = this.pos;
        while (ws < this.src.length && (this.src[ws] === ' ' || this.src[ws] === '\t')) ws += 1;
        if (this.src[ws] === '\n' || this.src[ws] === '\r') {
          this.pos = ws;
          while (
            this.pos < this.src.length &&
            (this.src[this.pos] === ' ' ||
              this.src[this.pos] === '\t' ||
              this.src[this.pos] === '\n' ||
              this.src[this.pos] === '\r')
          ) {
            this.pos += 1;
          }
          continue;
        }
        this.parseBasicEscape();
        continue;
      }
      this.pos += 1;
    }
    throw new Error(`Malformed TOML on line ${this.lineNo}: unclosed multiline basic string`);
  }

  private parseTripleSingleString(): void {
    this.pos += 3;
    while (this.pos < this.src.length) {
      if (this.src.startsWith("'''", this.pos)) {
        let extra = 0;
        while (extra < 2 && this.src[this.pos + 3 + extra] === "'") extra += 1;
        this.pos += 3 + extra;
        return;
      }
      this.pos += 1;
    }
    throw new Error(`Malformed TOML on line ${this.lineNo}: unclosed multiline literal string`);
  }

  private parseBasicString(): string {
    const start = this.pos;
    this.pos += 1;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === '\n' || ch === '\r') {
        throw new Error(`Malformed TOML on line ${this.lineNo}: unclosed basic string`);
      }
      if (ch === '\\') {
        this.pos += 1;
        this.parseBasicEscape();
        continue;
      }
      if (ch === '"') {
        this.pos += 1;
        return this.src.slice(start, this.pos);
      }
      this.pos += 1;
    }
    throw new Error(`Malformed TOML on line ${this.lineNo}: unclosed basic string`);
  }

  private parseLiteralString(): string {
    const start = this.pos;
    this.pos += 1;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === '\n' || ch === '\r') {
        throw new Error(`Malformed TOML on line ${this.lineNo}: unclosed literal string`);
      }
      if (ch === "'") {
        this.pos += 1;
        return this.src.slice(start, this.pos);
      }
      this.pos += 1;
    }
    throw new Error(`Malformed TOML on line ${this.lineNo}: unclosed literal string`);
  }

  private parseArray(): void {
    this.pos += 1; // '['
    this.skipArrayWsAndComments();
    if (this.src[this.pos] === ']') {
      this.pos += 1;
      return;
    }
    while (this.pos < this.src.length) {
      this.parseValue();
      this.skipArrayWsAndComments();
      if (this.src[this.pos] === ',') {
        this.pos += 1;
        this.skipArrayWsAndComments();
        if (this.src[this.pos] === ']') {
          this.pos += 1;
          return;
        }
        continue;
      }
      if (this.src[this.pos] === ']') {
        this.pos += 1;
        return;
      }
      throw new Error(`Malformed TOML array on line ${this.lineNo}: expected ',' or ']'`);
    }
    throw new Error(`Malformed TOML array on line ${this.lineNo}: unclosed '['`);
  }

  private parseInlineKeySegments(): string[] {
    const segs: string[] = [];
    while (this.pos < this.src.length) {
      this.skipInlineWs();
      const ch = this.src[this.pos];
      if (ch === '"') {
        const raw = this.parseBasicString();
        segs.push(JSON.parse(raw));
      } else if (ch === "'") {
        const raw = this.parseLiteralString();
        segs.push(raw.slice(1, -1));
      } else {
        const start = this.pos;
        while (this.pos < this.src.length && /[A-Za-z0-9_-]/.test(this.src[this.pos])) this.pos += 1;
        if (this.pos === start) {
          throw new Error(`Malformed TOML inline table key on line ${this.lineNo}`);
        }
        segs.push(this.src.slice(start, this.pos));
      }
      this.skipInlineWs();
      if (this.src[this.pos] === '.') {
        this.pos += 1;
        continue;
      }
      break;
    }
    if (segs.length === 0) {
      throw new Error(`Empty TOML inline table key on line ${this.lineNo}`);
    }
    return segs;
  }

  private parseInlineTable(): void {
    this.pos += 1; // '{'
    this.skipInlineWs();
    if (this.src[this.pos] === '\n' || this.src[this.pos] === '\r') {
      throw new Error(`Malformed TOML on line ${this.lineNo}: multiline inline tables are invalid in TOML 1.0`);
    }
    if (this.src[this.pos] === '}') {
      this.pos += 1;
      return;
    }

    // Track keys inside this inline table to fail closed on duplicates and prefix/leaf collisions.
    type InlineNode = { kind: 'dotted'; children: Map<string, InlineNode> } | { kind: 'leaf' };
    const root = new Map<string, InlineNode>();

    while (this.pos < this.src.length) {
      const segs = this.parseInlineKeySegments();
      this.skipInlineWs();
      if (this.src[this.pos] !== '=') {
        throw new Error(`Malformed TOML inline table on line ${this.lineNo}: expected '=' after key`);
      }
      this.pos += 1;
      this.skipInlineWs();
      if (this.src[this.pos] === '\n' || this.src[this.pos] === '\r') {
        throw new Error(`Malformed TOML on line ${this.lineNo}: multiline inline tables are invalid in TOML 1.0`);
      }

      // Insert into inline table key tree
      let cur = root;
      for (let k = 0; k < segs.length - 1; k += 1) {
        const seg = segs[k];
        const existing = cur.get(seg);
        if (!existing) {
          const nextNode: InlineNode = { kind: 'dotted', children: new Map() };
          cur.set(seg, nextNode);
          cur = nextNode.children;
        } else if (existing.kind === 'dotted') {
          cur = existing.children;
        } else {
          throw new Error(`Duplicate TOML key "${segs.join('.')}" in inline table on line ${this.lineNo}`);
        }
      }
      const leaf = segs[segs.length - 1];
      if (cur.has(leaf)) {
        throw new Error(`Duplicate TOML key "${segs.join('.')}" in inline table on line ${this.lineNo}`);
      }
      cur.set(leaf, { kind: 'leaf' });

      this.parseValue();
      this.skipInlineWs();
      if (this.src[this.pos] === '\n' || this.src[this.pos] === '\r') {
        throw new Error(`Malformed TOML on line ${this.lineNo}: multiline inline tables are invalid in TOML 1.0`);
      }
      if (this.src[this.pos] === ',') {
        this.pos += 1;
        this.skipInlineWs();
        if (this.src[this.pos] === '}') {
          throw new Error(`Malformed TOML inline table on line ${this.lineNo}: trailing comma is invalid in TOML 1.0`);
        }
        continue;
      }
      if (this.src[this.pos] === '}') {
        this.pos += 1;
        return;
      }
      throw new Error(`Malformed TOML inline table on line ${this.lineNo}: expected ',' or '}'`);
    }
    throw new Error(`Malformed TOML inline table on line ${this.lineNo}: unclosed '{'`);
  }

  parseValue(): ParsedValueKind {
    this.skipInlineWs();
    if (this.pos >= this.src.length) {
      throw new Error(`Malformed TOML on line ${this.lineNo}: missing value`);
    }
    if (this.src.startsWith('"""', this.pos)) {
      this.parseTripleDoubleString();
      return 'scalar_or_array';
    }
    if (this.src.startsWith("'''", this.pos)) {
      this.parseTripleSingleString();
      return 'scalar_or_array';
    }
    const ch = this.src[this.pos];
    if (ch === '"') {
      this.parseBasicString();
      return 'scalar_or_array';
    }
    if (ch === "'") {
      this.parseLiteralString();
      return 'scalar_or_array';
    }
    if (ch === '[') {
      this.parseArray();
      return 'scalar_or_array';
    }
    if (ch === '{') {
      this.parseInlineTable();
      return 'inline_table';
    }

    // Bare scalar: boolean, number, or RFC 3339 date/time (note: local/offset datetime may contain a single space between date and time).
    const start = this.pos;
    while (this.pos < this.src.length && !/[\s,\[\]{}#]/.test(this.src[this.pos])) {
      this.pos += 1;
    }
    // Check for RFC 3339 datetime with space separator: YYYY-MM-DD HH:MM:SS...
    if (
      /^\d{4}-\d{2}-\d{2}$/.test(this.src.slice(start, this.pos)) &&
      this.src[this.pos] === ' ' &&
      /^\d{2}:\d{2}:\d{2}/.test(this.src.slice(this.pos + 1))
    ) {
      this.pos += 1;
      while (this.pos < this.src.length && !/[\s,\[\]{}#]/.test(this.src[this.pos])) {
        this.pos += 1;
      }
    }
    const token = this.src.slice(start, this.pos);
    if (!token || !TOML_NUMBER_OR_DATE_RE.test(token)) {
      throw new Error(`Malformed TOML value on line ${this.lineNo}: invalid token ${JSON.stringify(token || this.src.slice(start, start + 16))}`);
    }
    return 'scalar_or_array';
  }

  assertTrailingClean(): void {
    this.skipInlineWs();
    if (this.pos < this.src.length && this.src[this.pos] !== '#') {
      throw new Error(
        `Malformed TOML value on line ${this.lineNo}: unexpected trailing content ${JSON.stringify(this.src.slice(this.pos, this.pos + 24))}`,
      );
    }
  }
}

function validateCompleteTomlValue(rawValue: string, lineNo: number): ParsedValueKind {
  const parser = new ValueParser(rawValue, lineNo);
  const kind = parser.parseValue();
  parser.assertTrailingClean();
  return kind;
}

// ---------------------------------------------------------------------------
// Full-document canonical key / table path tree (TOML 1.0 collision rules)
// ---------------------------------------------------------------------------

type TomlTableNode = {
  kind: 'implicit_table' | 'explicit_table' | 'dotted_table';
  ownerSection: number; // -1 for root/implicit
  children: Map<string, TomlTreeNode>;
};

type TomlArrayTableNode = {
  kind: 'array_table';
  items: TomlTableNode[];
};

type TomlTreeNode =
  | TomlTableNode
  | TomlArrayTableNode
  | { kind: 'inline_table' }
  | { kind: 'leaf' };

interface ParsedSection {
  headerLine: number;
  endLine: number; // exclusive
  segments: string[];
  isArray: boolean;
}

interface AnalyzedToml {
  lines: string[];
  sections: ParsedSection[];
  topLevelInlineMcpServers: boolean;
  dottedHeatshotInMcpServers: boolean;
  arrayTableMcpServers: boolean;
  arrayTableHeatshot: boolean;
  heatshotUrlSubtable: boolean;
}

function openTableHeader(
  root: TomlTableNode,
  segments: string[],
  isArray: boolean,
  sectionIdx: number,
  lineNo: number,
): TomlTableNode {
  let cur: TomlTableNode = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    const existing = cur.children.get(seg);
    if (!existing) {
      const created: TomlTableNode = { kind: 'implicit_table', ownerSection: -1, children: new Map() };
      cur.children.set(seg, created);
      cur = created;
    } else if (existing.kind === 'array_table') {
      cur = existing.items[existing.items.length - 1];
    } else if (
      existing.kind === 'implicit_table' ||
      existing.kind === 'explicit_table' ||
      existing.kind === 'dotted_table'
    ) {
      cur = existing;
    } else {
      throw new Error(
        `TOML table [${segments.join('.')}] conflicts with existing key "${segments.slice(0, i + 1).join('.')}" on line ${lineNo}`,
      );
    }
  }

  const last = segments[segments.length - 1];
  const existing = cur.children.get(last);
  if (isArray) {
    const item: TomlTableNode = { kind: 'explicit_table', ownerSection: sectionIdx, children: new Map() };
    if (!existing) {
      cur.children.set(last, { kind: 'array_table', items: [item] });
      return item;
    }
    if (existing.kind === 'array_table') {
      existing.items.push(item);
      return item;
    }
    throw new Error(
      `TOML array of tables [[${segments.join('.')}]] conflicts with existing table or key on line ${lineNo}`,
    );
  }

  if (!existing) {
    const created: TomlTableNode = { kind: 'explicit_table', ownerSection: sectionIdx, children: new Map() };
    cur.children.set(last, created);
    return created;
  }
  if (existing.kind === 'implicit_table') {
    existing.kind = 'explicit_table';
    existing.ownerSection = sectionIdx;
    return existing;
  }
  if (existing.kind === 'dotted_table') {
    throw new Error(
      `TOML table [${segments.join('.')}] redefines a table already created by dotted keys on line ${lineNo}`,
    );
  }
  if (existing.kind === 'inline_table') {
    throw new Error(
      `TOML table [${segments.join('.')}] conflicts with existing inline table on line ${lineNo}`,
    );
  }
  if (existing.kind === 'array_table') {
    throw new Error(
      `TOML table [${segments.join('.')}] conflicts with array of tables [[${segments.join('.')}]] on line ${lineNo}`,
    );
  }
  if (existing.kind === 'explicit_table') {
    throw new Error(`Duplicate TOML table [${segments.join('.')}] on line ${lineNo}`);
  }
  throw new Error(`TOML table [${segments.join('.')}] conflicts with existing key on line ${lineNo}`);
}

function insertKeyAssignment(
  table: TomlTableNode,
  keySegs: string[],
  valueKind: ParsedValueKind,
  sectionIdx: number,
  lineNo: number,
): void {
  let cur: TomlTableNode = table;
  for (let k = 0; k < keySegs.length - 1; k += 1) {
    const seg = keySegs[k];
    const existing = cur.children.get(seg);
    if (!existing) {
      const created: TomlTableNode = { kind: 'dotted_table', ownerSection: sectionIdx, children: new Map() };
      cur.children.set(seg, created);
      cur = created;
    } else if (existing.kind === 'dotted_table' && existing.ownerSection === sectionIdx) {
      cur = existing;
    } else {
      throw new Error(
        `TOML dotted key "${keySegs.join('.')}" conflicts with existing table or key "${keySegs.slice(0, k + 1).join('.')}" on line ${lineNo}`,
      );
    }
  }
  const leaf = keySegs[keySegs.length - 1];
  if (cur.children.has(leaf)) {
    throw new Error(`Duplicate or conflicting TOML key "${keySegs.join('.')}" on line ${lineNo}`);
  }
  cur.children.set(leaf, valueKind === 'inline_table' ? { kind: 'inline_table' } : { kind: 'leaf' });
}

/**
 * Strictly validate TOML 1.0 syntax, values, and full-document key/table path tree,
 * collecting section boundaries and conflict flags.
 */
export function analyzeAndValidateToml(source: string): AnalyzedToml {
  const normalized = source.replace(/\r\n/g, '\n');
  const trimmedEnd = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  const lines = trimmedEnd === '' ? [] : trimmedEnd.split('\n');

  const state: ScanState = {
    inTripleDouble: false,
    inTripleSingle: false,
    bracketDepth: 0,
    braceDepth: 0,
  };

  const rootTable: TomlTableNode = { kind: 'explicit_table', ownerSection: -1, children: new Map() };
  let currentTable: TomlTableNode = rootTable;
  let currentSectionIdx = -1;

  const sections: ParsedSection[] = [];
  let currentSection: ParsedSection | null = null;
  let topLevelInlineMcpServers = false;
  let dottedHeatshotInMcpServers = false;
  let arrayTableMcpServers = false;
  let arrayTableHeatshot = false;
  let heatshotUrlSubtable = false;

  let pendingAssign: { keySegs: string[]; startLineNo: number; valueLines: string[] } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    // Inside a multiline value (triple-quoted string or multiline array).
    if (state.inTripleDouble || state.inTripleSingle || state.bracketDepth > 0 || state.braceDepth > 0) {
      scanValueFragment(line, state, lineNo);
      if (pendingAssign) {
        pendingAssign.valueLines.push(line);
        if (!state.inTripleDouble && !state.inTripleSingle && state.bracketDepth === 0 && state.braceDepth === 0) {
          const valKind = validateCompleteTomlValue(pendingAssign.valueLines.join('\n'), pendingAssign.startLineNo);
          insertKeyAssignment(currentTable, pendingAssign.keySegs, valKind, currentSectionIdx, pendingAssign.startLineNo);
          pendingAssign = null;
        }
      }
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('[')) {
      const m = TABLE_HEADER_RE.exec(line);
      if (!m) {
        throw new Error(`Malformed TOML table header on line ${lineNo}: ${trimmed}`);
      }
      const open = m[1];
      const close = m[3];
      if ((open === '[' && close !== ']') || (open === '[[' && close !== ']]')) {
        throw new Error(`Malformed TOML table header brackets on line ${lineNo}: ${trimmed}`);
      }
      const isArray = open === '[[';
      const segments = parseKeySegments(m[2]);

      const nextSectionIdx = sections.length;
      currentTable = openTableHeader(rootTable, segments, isArray, nextSectionIdx, lineNo);
      currentSectionIdx = nextSectionIdx;

      if (isArray) {
        if (segments.length === 1 && segments[0] === 'mcp_servers') arrayTableMcpServers = true;
        if (segments.length === 2 && segments[0] === 'mcp_servers' && segments[1] === 'heatshot') {
          arrayTableHeatshot = true;
        }
      }
      if (
        segments.length >= 3 &&
        segments[0] === 'mcp_servers' &&
        segments[1] === 'heatshot' &&
        segments[2] === 'url'
      ) {
        heatshotUrlSubtable = true;
      }

      if (currentSection) currentSection.endLine = i;
      currentSection = { headerLine: i, endLine: lines.length, segments, isArray };
      sections.push(currentSection);
      continue;
    }

    const eq = findAssignmentEquals(line);
    if (eq === -1) {
      throw new Error(`Malformed TOML line ${lineNo}: expected key = value or [table] header`);
    }
    const rawKey = line.slice(0, eq).trim();
    const rawVal = line.slice(eq + 1).trim();
    if (!rawKey || !DOTTED_KEY_RE.test(rawKey)) {
      throw new Error(`Malformed TOML key on line ${lineNo}: ${rawKey || '(empty)'}`);
    }
    if (!rawVal || rawVal.startsWith('#')) {
      throw new Error(`Malformed TOML assignment on line ${lineNo}: missing value for key ${rawKey}`);
    }

    const keySegs = parseKeySegments(rawKey);
    if (!currentSection && keySegs[0] === 'mcp_servers') {
      topLevelInlineMcpServers = true;
    }
    if (
      currentSection &&
      !currentSection.isArray &&
      currentSection.segments.length === 1 &&
      currentSection.segments[0] === 'mcp_servers' &&
      keySegs[0] === 'heatshot'
    ) {
      dottedHeatshotInMcpServers = true;
    }

    scanValueFragment(rawVal, state, lineNo);
    if (state.inTripleDouble || state.inTripleSingle || state.bracketDepth > 0 || state.braceDepth > 0) {
      pendingAssign = { keySegs, startLineNo: lineNo, valueLines: [rawVal] };
    } else {
      const valKind = validateCompleteTomlValue(rawVal, lineNo);
      insertKeyAssignment(currentTable, keySegs, valKind, currentSectionIdx, lineNo);
    }
  }

  if (currentSection) currentSection.endLine = lines.length;

  if (state.inTripleDouble || state.inTripleSingle) {
    throw new Error('Malformed TOML: unclosed multiline string at end of file');
  }
  if (state.bracketDepth !== 0) {
    throw new Error('Malformed TOML: unclosed array "[" at end of file');
  }
  if (state.braceDepth !== 0) {
    throw new Error('Malformed TOML: unclosed inline table "{" at end of file');
  }

  return {
    lines,
    sections,
    topLevelInlineMcpServers,
    dottedHeatshotInMcpServers,
    arrayTableMcpServers,
    arrayTableHeatshot,
    heatshotUrlSubtable,
  };
}

/**
 * Remove a key assignment (including multiline array/string continuations) from a section's lines.
 */
function stripKeysFromSectionLines(sectionLines: string[], keysToDrop: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const state: ScanState = {
    inTripleDouble: false,
    inTripleSingle: false,
    bracketDepth: 0,
    braceDepth: 0,
  };
  let dropping = false;

  for (let i = 0; i < sectionLines.length; i += 1) {
    const line = sectionLines[i];
    if (state.inTripleDouble || state.inTripleSingle || state.bracketDepth > 0 || state.braceDepth > 0) {
      scanValueFragment(line, state, i + 1);
      if (!dropping) out.push(line);
      if (!state.inTripleDouble && !state.inTripleSingle && state.bracketDepth === 0 && state.braceDepth === 0) {
        dropping = false;
      }
      continue;
    }

    if (i === 0) {
      out.push(line);
      continue;
    }

    const eq = findAssignmentEquals(line);
    if (eq !== -1) {
      const rawKey = line.slice(0, eq).trim();
      const rawVal = line.slice(eq + 1).trim();
      const segs = parseKeySegments(rawKey);
      scanValueFragment(rawVal, state, i + 1);
      if (segs.length === 1 && keysToDrop.has(segs[0])) {
        dropping = state.inTripleDouble || state.inTripleSingle || state.bracketDepth > 0 || state.braceDepth > 0;
        continue;
      }
    }
    out.push(line);
  }
  return out;
}

/**
 * Extract any trailing `# ...` comment outside ALL string literals (`"""`, `'''`, `"`, `'`)
 * on a single TOML value line.
 */
function extractTrailingComment(fragment: string): string {
  let inTripleDouble = false;
  let inTripleSingle = false;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < fragment.length; i += 1) {
    if (inTripleDouble) {
      if (fragment.startsWith('"""', i)) {
        let extra = 0;
        while (extra < 2 && fragment[i + 3 + extra] === '"') extra += 1;
        inTripleDouble = false;
        i += 2 + extra;
        continue;
      }
      if (fragment[i] === '\\' && i + 1 < fragment.length) {
        i += 1;
      }
      continue;
    }
    if (inTripleSingle) {
      if (fragment.startsWith("'''", i)) {
        let extra = 0;
        while (extra < 2 && fragment[i + 3 + extra] === "'") extra += 1;
        inTripleSingle = false;
        i += 2 + extra;
      }
      continue;
    }
    const ch = fragment[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (fragment.startsWith('"""', i)) {
      inTripleDouble = true;
      i += 2;
      continue;
    }
    if (fragment.startsWith("'''", i)) {
      inTripleSingle = true;
      i += 2;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '#') {
      let start = i;
      while (start > 0 && (fragment[start - 1] === ' ' || fragment[start - 1] === '\t')) start -= 1;
      return fragment.slice(start);
    }
  }
  return '';
}

/**
 * Replace an existing `url` key (bare `url`, double-quoted `"url"`, or literal `'url'`, including multiline values)
 * in a section's lines, or insert `url = ...` directly after the section header if absent.
 */
function replaceOrInsertUrlLine(sectionLines: string[], escapedUrl: string): string[] {
  const out: string[] = [];
  const state: ScanState = {
    inTripleDouble: false,
    inTripleSingle: false,
    bracketDepth: 0,
    braceDepth: 0,
  };
  let foundUrl = false;
  let skippingUrlContinuation = false;

  for (let i = 0; i < sectionLines.length; i += 1) {
    const line = sectionLines[i];
    if (state.inTripleDouble || state.inTripleSingle || state.bracketDepth > 0 || state.braceDepth > 0) {
      scanValueFragment(line, state, i + 1);
      if (!skippingUrlContinuation) out.push(line);
      if (!state.inTripleDouble && !state.inTripleSingle && state.bracketDepth === 0 && state.braceDepth === 0) {
        skippingUrlContinuation = false;
      }
      continue;
    }

    if (i === 0) {
      out.push(line);
      continue;
    }

    const eq = findAssignmentEquals(line);
    if (eq !== -1) {
      const rawKey = line.slice(0, eq).trim();
      const rawVal = line.slice(eq + 1).trim();
      const segs = parseKeySegments(rawKey);
      scanValueFragment(rawVal, state, i + 1);
      if (segs.length === 1 && segs[0] === 'url') {
        foundUrl = true;
        const indentMatch = /^\s*/.exec(line);
        const indent = indentMatch ? indentMatch[0] : '';
        const isMultiline =
          state.inTripleDouble || state.inTripleSingle || state.bracketDepth > 0 || state.braceDepth > 0;
        const trailingComment = isMultiline ? '' : extractTrailingComment(rawVal);
        out.push(`${indent}url = ${escapedUrl}${trailingComment}`);
        skippingUrlContinuation = isMultiline;
        continue;
      }
    }
    out.push(line);
  }

  if (!foundUrl) {
    out.splice(1, 0, `url = ${escapedUrl}`);
  }
  return out;
}

const STDIO_ONLY_KEYS = new Set(['command', 'args']);
const SENSITIVE_TOML_SECTIONS = new Set(['headers', 'http_headers', 'env']);

/**
 * Mask all values inside `headers`, `http_headers`, and `env` assignments (inline tables,
 * dotted keys, triple-quoted strings, or multiline structures) within a scoped TOML snippet.
 * Always drops trailing comments on masked lines so `#` inside or beside sensitive values can never leak.
 */
export function maskTomlHeadersAndEnv(snippet: string): string {
  const normalized = snippet.replace(/\r\n/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = (hadTrailingNewline ? normalized.slice(0, -1) : normalized).split('\n');
  const out: string[] = [];
  const state: ScanState = {
    inTripleDouble: false,
    inTripleSingle: false,
    bracketDepth: 0,
    braceDepth: 0,
  };
  let maskingMultiline = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (state.inTripleDouble || state.inTripleSingle || state.bracketDepth > 0 || state.braceDepth > 0) {
      scanValueFragment(line, state, i + 1);
      if (!maskingMultiline) out.push(line);
      if (!state.inTripleDouble && !state.inTripleSingle && state.bracketDepth === 0 && state.braceDepth === 0) {
        maskingMultiline = false;
      }
      continue;
    }

    const eq = findAssignmentEquals(line);
    if (eq !== -1) {
      const rawKey = line.slice(0, eq).trim();
      const rawVal = line.slice(eq + 1).trim();
      if (rawKey && DOTTED_KEY_RE.test(rawKey)) {
        const segs = parseKeySegments(rawKey);
        if (segs.length >= 1 && SENSITIVE_TOML_SECTIONS.has(segs[0].toLowerCase())) {
          scanValueFragment(rawVal, state, i + 1);
          const isMultiline =
            state.inTripleDouble || state.inTripleSingle || state.bracketDepth > 0 || state.braceDepth > 0;
          const indent = /^\s*/.exec(line)?.[0] ?? '';
          // Never preserve trailing comments on masked header/env lines (HI-148 defense in depth).
          if (segs.length === 1 && rawVal.trimStart().startsWith('{')) {
            out.push(`${indent}${rawKey} = { "[REDACTED]" = "[REDACTED]" }`);
          } else {
            out.push(`${indent}${rawKey} = "[REDACTED]"`);
          }
          maskingMultiline = isMultiline;
          continue;
        }
        scanValueFragment(rawVal, state, i + 1);
      }
    }
    out.push(line);
  }

  return out.join('\n') + (hadTrailingNewline ? '\n' : '');
}

/**
 * Fail-closed TOML upsert for `[mcp_servers.heatshot]`.
 * Validates existing TOML before modifying, rejects ambiguous inline/dotted `mcp_servers` declarations,
 * `[[mcp_servers.heatshot]]` arrays of tables, and `[mcp_servers.heatshot.url]` subtable collisions,
 * converts existing stdio `[mcp_servers.heatshot]` cleanly (stripping `command`/`args`), replaces bare
 * or quoted `url` keys without creating duplicates, and validates the resulting TOML before returning.
 */
export function upsertHeatshotToml(existing: string | null, mcpUrl: string): TomlUpsertResult {
  const escapedUrl = JSON.stringify(mcpUrl);
  const urlLine = `url = ${escapedUrl}`;
  const freshBlock = `[mcp_servers.heatshot]\n${urlLine}\n`;

  if (existing === null || existing.trim() === '') {
    return {
      next: freshBlock,
      changed: existing !== freshBlock,
      heatshotBefore: null,
      heatshotAfter: freshBlock,
    };
  }

  const analyzed = analyzeAndValidateToml(existing);

  if (analyzed.topLevelInlineMcpServers) {
    throw new Error(
      'Existing TOML defines top-level `mcp_servers` inline/dotted keys; convert them to standard `[mcp_servers.<name>]` tables before running `heatshot init`',
    );
  }
  if (analyzed.dottedHeatshotInMcpServers) {
    throw new Error(
      'Existing `[mcp_servers]` table already defines `heatshot` inline/dotted keys; remove or convert them to `[mcp_servers.heatshot]` before running `heatshot init`',
    );
  }
  if (analyzed.arrayTableHeatshot) {
    throw new Error(
      'Existing TOML defines `[[mcp_servers.heatshot]]` as an array of tables; convert it to a standard `[mcp_servers.heatshot]` table before running `heatshot init`',
    );
  }
  if (analyzed.arrayTableMcpServers) {
    throw new Error(
      'Existing TOML defines `[[mcp_servers]]` as an array of tables; convert it to standard `[mcp_servers.<name>]` tables before running `heatshot init`',
    );
  }
  if (analyzed.heatshotUrlSubtable) {
    throw new Error(
      'Existing TOML defines `[mcp_servers.heatshot.url]` as a subtable, which conflicts with `url = "..."`; remove or convert it before running `heatshot init`',
    );
  }

  const heatshotSection = analyzed.sections.find(
    (s) => !s.isArray && s.segments.length === 2 && s.segments[0] === 'mcp_servers' && s.segments[1] === 'heatshot',
  );

  if (heatshotSection) {
    const rawSectionLines = analyzed.lines.slice(heatshotSection.headerLine, heatshotSection.endLine);
    // Separate trailing blank lines that belong between sections.
    let contentEnd = rawSectionLines.length;
    while (contentEnd > 1 && rawSectionLines[contentEnd - 1].trim() === '') {
      contentEnd -= 1;
    }
    const bodyLines = rawSectionLines.slice(0, contentEnd);
    const trailingBlanks = rawSectionLines.slice(contentEnd);
    const rawBefore = bodyLines.join('\n') + '\n';

    // Strip stdio-only keys (`command`, `args`) so we never produce a broken mixed stdio+HTTP transport.
    const stripped = stripKeysFromSectionLines(bodyLines, STDIO_ONLY_KEYS);
    const cleaned = replaceOrInsertUrlLine(stripped, escapedUrl);

    const rawAfter = cleaned.join('\n') + '\n';
    const nextLines = [
      ...analyzed.lines.slice(0, heatshotSection.headerLine),
      ...cleaned,
      ...trailingBlanks,
      ...analyzed.lines.slice(heatshotSection.endLine),
    ];
    const next = nextLines.join('\n') + '\n';
    analyzeAndValidateToml(next);

    const changed = rawBefore !== rawAfter;
    return {
      next: changed ? next : existing,
      changed,
      heatshotBefore: maskTomlHeadersAndEnv(rawBefore),
      heatshotAfter: maskTomlHeadersAndEnv(rawAfter),
    };
  }

  const normalized = existing.replace(/\r\n/g, '\n');
  const body = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
  const separator = body.endsWith('\n\n') ? '' : '\n';
  const next = `${body}${separator}${freshBlock}`;
  analyzeAndValidateToml(next);

  return {
    next,
    changed: true,
    heatshotBefore: null,
    heatshotAfter: freshBlock,
  };
}
