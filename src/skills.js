// Core of dsh-self-improving-skills: skill file guards, YAML-subset frontmatter
// validation, path containment, atomic writes and an advisory lint pass.
// Everything here is self-contained (only node: builtins) so it can be tested
// without the dsh runtime.

import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import { fuzzyFindAndReplace, boundaryNote, isAlreadyApplied } from './fuzzy.js';

export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SKILL_NAME = 64;
export const MAX_CATEGORY_LENGTH = 64;
export const MAX_SKILL_CHARS = 100_000;
export const MAX_SKILL_BYTES = 1_048_576;
export const MAX_FILE_BYTES = 1_048_576;
export const MAX_DESCRIPTION = 500;
export const ALLOWED_SUBDIRS = new Set(['references', 'templates', 'scripts', 'assets']);
export const LEGACY_INVOCATION_KEYS = ['disableModelInvocation', 'modelInvocable', 'userInvocable'];
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

/** A user-facing guard rejection. Tool layer turns it into a tool error. */
export class SkillError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SkillError';
  }
}

export function validateCategory(category) {
  if (category === undefined || category === null || category === '') return null;
  if (typeof category !== 'string') throw new SkillError('category must be a string');
  if (category.length > MAX_CATEGORY_LENGTH) throw new SkillError(`category is longer than ${MAX_CATEGORY_LENGTH} chars`);
  if (category.includes('..') || category.startsWith('/') || category.endsWith('/') || category.includes('\\')) {
    throw new SkillError('category must be a relative lowercase path without traversal');
  }
  const parts = category.split('/');
  for (const part of parts) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(part)) {
      throw new SkillError(`invalid category "${category}": use lowercase letters, digits, dots, underscores or hyphens`);
    }
  }
  return category;
}

// ---------------------------------------------------------------------------
// YAML subset (mappings, sequences, quoted/plain scalars, flow lists/maps)
// ---------------------------------------------------------------------------

class YamlError extends Error {}

function stripComment(s) {
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") {
        if (s[i + 1] === "'") i++;
        else quote = null;
      }
    } else if (quote === '"') {
      if (c === '"') {
        let backslashes = 0;
        for (let j = i - 1; j >= 0 && s[j] === '\\'; j--) backslashes++;
        if (backslashes % 2 === 0) quote = null;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trimEnd();
    }
  }
  return s.trimEnd();
}

function splitKeyValue(text) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") {
        if (text[i + 1] === "'") i++;
        else quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (c === '"') {
        let backslashes = 0;
        for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) backslashes++;
        if (backslashes % 2 === 0) quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (depth < 0) return null;
    } else if (c === ':' && depth === 0 && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      return { key: text.slice(0, i).trim(), rest: text.slice(i + 1).trim() };
    }
  }
  return null;
}

function parseSingleQuoted(s, start) {
  let out = '';
  let i = start + 1;
  for (;;) {
    if (i >= s.length) throw new YamlError('unterminated single-quoted string');
    const c = s[i];
    if (c === "'") {
      if (s[i + 1] === "'") { out += "'"; i += 2; continue; }
      return { value: out, end: i + 1 };
    }
    out += c;
    i++;
  }
}

function parseDoubleQuoted(s, start) {
  let i = start + 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '"') break;
    i++;
  }
  if (i >= s.length) throw new YamlError('unterminated double-quoted string');
  const raw = s.slice(start, i + 1);
  try {
    return { value: JSON.parse(raw), end: i + 1 };
  } catch {
    throw new YamlError('invalid escape in double-quoted string');
  }
}

function plainScalar(raw) {
  const s = raw.trim();
  if (s === '') return null;
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (s === 'null' || s === 'Null' || s === 'NULL' || s === '~') return null;
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(s)) return Number(s);
  if (/^(?:&|\*|!|%|@|`)/.test(s)) throw new YamlError(`unsupported YAML feature in scalar "${s}"`);
  if (/: /.test(s)) throw new YamlError(`plain scalar contains ": ": "${s}" (quote it)`);
  return s;
}

class FlowParser {
  constructor(text) { this.s = text; this.i = 0; }

  ws() { while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++; }

  parseValue(endChars) {
    this.ws();
    if (this.i >= this.s.length) throw new YamlError('unterminated flow collection');
    const c = this.s[this.i];
    if (c === '[') return this.parseSeq();
    if (c === '{') return this.parseMap();
    if (c === "'") { const r = parseSingleQuoted(this.s, this.i); this.i = r.end; return r.value; }
    if (c === '"') { const r = parseDoubleQuoted(this.s, this.i); this.i = r.end; return r.value; }
    const start = this.i;
    while (this.i < this.s.length && !endChars.includes(this.s[this.i])) this.i++;
    return plainScalar(this.s.slice(start, this.i));
  }

  parseSeq() {
    this.i++; // [
    const arr = [];
    this.ws();
    if (this.s[this.i] === ']') { this.i++; return arr; }
    for (;;) {
      arr.push(this.parseValue([',', ']']));
      this.ws();
      const c = this.s[this.i];
      if (c === ']') { this.i++; return arr; }
      if (c !== ',') throw new YamlError('expected "," or "]" in flow list');
      this.i++;
    }
  }

  parseMap() {
    this.i++; // {
    const obj = {};
    this.ws();
    if (this.s[this.i] === '}') { this.i++; return obj; }
    for (;;) {
      this.ws();
      let key;
      if (this.s[this.i] === "'" || this.s[this.i] === '"') {
        const r = this.s[this.i] === "'" ? parseSingleQuoted(this.s, this.i) : parseDoubleQuoted(this.s, this.i);
        key = r.value;
        this.i = r.end;
      } else {
        const start = this.i;
        while (this.i < this.s.length && this.s[this.i] !== ':') this.i++;
        key = this.s.slice(start, this.i).trim();
      }
      if (this.s[this.i] !== ':') throw new YamlError('expected ":" in flow map');
      this.i++;
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new YamlError('invalid flow map key');
      }
      if (Object.prototype.hasOwnProperty.call(obj, key)) throw new YamlError(`duplicate key "${key}"`);
      obj[key] = this.parseValue([',', '}']);
      this.ws();
      const c = this.s[this.i];
      if (c === '}') { this.i++; return obj; }
      if (c !== ',') throw new YamlError('expected "," or "}" in flow map');
      this.i++;
    }
  }
}

function parseInline(text, lineNo) {
  try {
    const s = text.trim();
    if (s.startsWith("'") || s.startsWith('"')) {
      const r = s.startsWith("'") ? parseSingleQuoted(s, 0) : parseDoubleQuoted(s, 0);
      if (s.slice(r.end).trim() !== '') throw new YamlError('trailing text after quoted scalar');
      return r.value;
    }
    if (s.startsWith('[') || s.startsWith('{')) {
      const p = new FlowParser(s);
      const value = p.parseValue(['']);
      p.ws();
      if (p.i !== s.length) throw new YamlError('trailing text after flow collection');
      return value;
    }
    return plainScalar(s);
  } catch (error) {
    if (error instanceof YamlError) throw new YamlError(`line ${lineNo}: ${error.message}`);
    throw error;
  }
}

function stripKeyQuotes(key) {
  if (key.length >= 2 && ((key[0] === "'" && key.at(-1) === "'") || (key[0] === '"' && key.at(-1) === '"'))) {
    return key.slice(1, -1);
  }
  return key;
}

/** Parse the YAML subset used by SKILL.md frontmatter. Throws YamlError. */
export function parseYamlSubset(source) {
  const lines = [];
  const rawLines = source.split(/\r?\n/);
  for (let ln = 1; ln <= rawLines.length; ln++) {
    const raw = rawLines[ln - 1];
    if (/^[ ]*\t/.test(raw)) throw new YamlError(`line ${ln}: tabs are not allowed for indentation`);
    const indent = raw.match(/^ */)[0].length;
    const text = stripComment(raw.slice(indent));
    if (text === '' || text.startsWith('#')) continue;
    lines.push({ indent, text, ln });
  }
  if (lines.length === 0) throw new YamlError('frontmatter is empty');
  let i = 0;

  function parseBlock(indent) {
    if (i >= lines.length) throw new YamlError('unexpected end of frontmatter');
    const l = lines[i];
    if (l.indent !== indent) throw new YamlError(`line ${l.ln}: unexpected indentation`);
    if (l.text === '-' || l.text.startsWith('- ')) return parseSeq(indent);
    return parseMap(indent);
  }

  function parseBlockScalar(parentIndent, indicator, headerLn) {
    // headerLn is 1-based; rawLines index right after the header is headerLn.
    let k = headerLn;
    const chunk = [];
    while (k < rawLines.length) {
      const raw = rawLines[k];
      if (raw.trim() === '') { chunk.push(''); k++; continue; }
      const ind = raw.match(/^ */)[0].length;
      if (ind <= parentIndent) break;
      chunk.push(raw);
      k++;
    }
    let lastNonblank = chunk.length - 1;
    while (lastNonblank >= 0 && chunk[lastNonblank].trim() === '') lastNonblank--;
    const meaningful = chunk.slice(0, lastNonblank + 1);
    if (meaningful.length === 0) {
      while (i < lines.length && lines[i].ln <= k) i++;
      return '';
    }
    const minIndent = Math.min(...meaningful.filter((l) => l.trim() !== '').map((l) => l.match(/^ */)[0].length));
    const out = meaningful.map((l) => (l.trim() === '' ? '' : l.slice(minIndent)));
    let text;
    if (indicator[0] === '|') {
      text = out.join('\n');
    } else {
      text = '';
      for (const line of out) {
        if (line === '') text += '\n';
        else text += (text && !text.endsWith('\n') ? ' ' : '') + line;
      }
    }
    if (indicator.endsWith('-')) { /* strip */ }
    else if (indicator.endsWith('+')) text += '\n';
    else if (meaningful.length) text += '\n';
    while (i < lines.length && lines[i].ln <= k) i++;
    return text;
  }

  function parseMap(indent) {
    const obj = {};
    while (i < lines.length) {
      const l = lines[i];
      if (l.indent < indent) break;
      if (l.indent > indent) throw new YamlError(`line ${l.ln}: unexpected indentation`);
      if (l.text === '-' || l.text.startsWith('- ')) break;
      const kv = splitKeyValue(l.text);
      if (!kv || !kv.key) throw new YamlError(`line ${l.ln}: expected "key: value"`);
      const key = stripKeyQuotes(kv.key);
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new YamlError(`line ${l.ln}: invalid key`);
      }
      if (Object.prototype.hasOwnProperty.call(obj, key)) throw new YamlError(`line ${l.ln}: duplicate key "${key}"`);
      i++;
      if (kv.rest === '') {
        if (i < lines.length && lines[i].indent > indent) obj[key] = parseBlock(lines[i].indent);
        else obj[key] = null;
      } else if (/^[|>][+-]?$/.test(kv.rest)) {
        obj[key] = parseBlockScalar(indent, kv.rest, l.ln);
      } else {
        obj[key] = parseInline(kv.rest, l.ln);
        if (i < lines.length && lines[i].indent > indent) throw new YamlError(`line ${lines[i].ln}: unexpected indentation`);
      }
    }
    return obj;
  }

  function parseSeq(indent) {
    const arr = [];
    while (i < lines.length) {
      const l = lines[i];
      if (l.indent !== indent) break;
      if (!(l.text === '-' || l.text.startsWith('- '))) break;
      const rest = l.text === '-' ? '' : l.text.slice(2).trim();
      i++;
      if (rest === '') {
        if (i < lines.length && lines[i].indent > indent) arr.push(parseBlock(lines[i].indent));
        else arr.push(null);
        continue;
      }
      const kv = splitKeyValue(rest);
      if (kv && kv.key && !rest.startsWith('[') && !rest.startsWith('{') && !rest.startsWith("'") && !rest.startsWith('"')) {
        const obj = {};
        const key = stripKeyQuotes(kv.key);
        if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new YamlError(`line ${l.ln}: invalid key`);
        }
        if (kv.rest === '') {
          if (i < lines.length && lines[i].indent > indent) obj[key] = parseBlock(lines[i].indent);
          else obj[key] = null;
        } else {
          obj[key] = parseInline(kv.rest, l.ln);
        }
        if (i < lines.length && lines[i].indent > indent) {
          const more = parseBlock(lines[i].indent);
          if (more && typeof more === 'object' && !Array.isArray(more)) {
            for (const [k, v] of Object.entries(more)) {
              if (Object.prototype.hasOwnProperty.call(obj, k)) throw new YamlError(`line ${l.ln}: duplicate key "${k}"`);
              obj[k] = v;
            }
          } else {
            throw new YamlError(`line ${lines[i - 1].ln}: unexpected sequence after mapping item`);
          }
        }
        arr.push(obj);
      } else {
        arr.push(parseInline(rest, l.ln));
      }
      if (i < lines.length && lines[i].indent > indent) throw new YamlError(`line ${lines[i].ln}: unexpected indentation`);
    }
    return arr;
  }

  const value = parseBlock(lines[0].indent);
  if (lines[0].indent !== 0) throw new YamlError(`line ${lines[0].ln}: frontmatter must start at column 0`);
  if (i !== lines.length) throw new YamlError(`line ${lines[i].ln}: unexpected content`);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new YamlError('frontmatter must be a YAML mapping');
  return value;
}

// ---------------------------------------------------------------------------
// SKILL.md validation
// ---------------------------------------------------------------------------

export function validateSkillName(name) {
  if (typeof name !== 'string' || name === '') throw new SkillError('name must be a non-empty string');
  if (name.length > MAX_SKILL_NAME) throw new SkillError(`name is ${name.length} chars; the limit is ${MAX_SKILL_NAME}`);
  if (!SKILL_NAME_RE.test(name)) {
    throw new SkillError(`invalid skill name "${name}": use lowercase kebab-case (a-z, 0-9, single hyphens), e.g. "backup-notes"`);
  }
  return name;
}

export function splitFrontmatter(content) {
  const m = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(content);
  if (!m || m.index !== 0) {
    throw new SkillError('SKILL.md must start with YAML frontmatter delimited by --- lines');
  }
  return { yaml: m[1], body: content.slice(m[0].length) };
}

const MARKETING_RE = /\b(?:powerful|seamless|revolutionary|blazing|cutting-edge|ultimate|world-class|best-in-class|effortless|game-changing|industry-leading)\b/i;

export function lintSkill(content, frontmatter) {
  const warnings = [];
  const desc = String(frontmatter.description ?? '').trim();
  if (!/[.!?。！？]$/.test(desc)) warnings.push('description should end with a period (one sentence)');
  if (MARKETING_RE.test(desc)) warnings.push('description contains marketing language; prefer plain, concrete wording');
  const title = /^#\s+(.+)$/m.exec(content.slice(content.indexOf('---', 3) + 3));
  if (title && MARKETING_RE.test(title[1])) warnings.push('title contains marketing language');
  const bodyLines = content.split(/\r?\n/).length;
  if (bodyLines > 250) warnings.push(`SKILL.md is ${bodyLines} lines; consider moving detail into references/ (about 100 lines simple / 200 complex)`);
  return warnings;
}

function scanContent(content, { home, label }) {
  const patterns = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key block'],
    [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
    [/\bgh[pousr]_(?!x{20,})[A-Za-z0-9]{20,}\b/, 'a GitHub token'],
    [/\bsk-(?!x{20,})[A-Za-z0-9_-]{20,}\b/, 'an API key (sk-...)'],
    [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, 'a Slack token'],
    [/\b(?:api[_-]?key|secret|password|passwd|access[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9_\-]{32,}/i, 'a credential-like assignment'],
  ];
  for (const [re, what] of patterns) {
    if (re.test(content)) throw new SkillError(`${label} appears to contain ${what}; do not store secrets in a skill`);
  }
  if (home && home.length > 1) {
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${escaped}(?:[/\\\\]|$)`);
    if (re.test(content)) {
      throw new SkillError(`${label} contains the personal absolute path ${home}; use a relative path, ~/..., or a placeholder`);
    }
  }
}

/** Scan only lines that are new relative to the previous text, so pre-existing
 * paths/secrets in a skill being patched do not block an unrelated edit. */
function scanAddedContent(next, previous, { home, label }) {
  if (typeof previous !== 'string') {
    scanContent(next, { home, label });
    return;
  }
  const oldLines = new Set(previous.split(/\r?\n/));
  const added = next.split(/\r?\n/).filter((line) => !oldLines.has(line)).join('\n');
  if (added) scanContent(added, { home, label });
}

function descriptionOf(content, fallback) {
  try {
    const { yaml } = splitFrontmatter(content);
    const fm = parseYamlSubset(yaml);
    return typeof fm.description === 'string' ? fm.description.replace(/\s+/g, ' ').trim() : null;
  } catch {
    return fallback;
  }
}

export function validateSkillContent(content, name, { maxChars = MAX_SKILL_CHARS, maxDescription = MAX_DESCRIPTION, home = homedir(), previous } = {}) {
  if (typeof content !== 'string') throw new SkillError('content must be a string');
  const chars = content.length;
  if (chars > maxChars) {
    throw new SkillError(`SKILL.md is ${chars} chars; the hard limit is ${maxChars.toLocaleString('en-US')} chars — move detail into references/`);
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_SKILL_BYTES) {
    throw new SkillError(`SKILL.md is ${bytes} bytes; the hard limit is ${MAX_SKILL_BYTES.toLocaleString('en-US')} bytes`);
  }
  const { yaml, body } = splitFrontmatter(content);
  let fm;
  try {
    fm = parseYamlSubset(yaml);
  } catch (error) {
    throw new SkillError(`invalid SKILL.md frontmatter: ${error.message}`);
  }
  for (const legacy of LEGACY_INVOCATION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(fm, legacy)) {
      throw new SkillError(`frontmatter uses legacy key "${legacy}"; dsh expects kebab-case (disable-model-invocation, user-invocable)`);
    }
  }
  if (typeof fm.name !== 'string' || !fm.name.trim()) throw new SkillError('frontmatter must contain a non-empty string "name"');
  if (fm.name !== name) throw new SkillError(`frontmatter name "${fm.name}" does not match the skill directory name "${name}"`);
  validateSkillName(fm.name);
  if (typeof fm.description !== 'string' || !fm.description.trim()) throw new SkillError('frontmatter must contain a non-empty string "description"');
  const desc = fm.description.replace(/\s+/g, ' ').trim();
  // An over-limit description that predates this edit stays editable; only a
  // description written/changed by this call must stay within the budget.
  const oldDesc = typeof previous === 'string' ? descriptionOf(previous, null) : null;
  if (desc.length > maxDescription && desc !== oldDesc) {
    throw new SkillError(`description is ${desc.length} chars; the limit is ${maxDescription} (it must fit the skill index)`);
  }
  if (fm.whenToUse !== undefined && typeof fm.whenToUse !== 'string') throw new SkillError('frontmatter "whenToUse" must be a string');
  if (fm.metadata !== undefined && (fm.metadata === null || typeof fm.metadata !== 'object' || Array.isArray(fm.metadata))) {
    throw new SkillError('frontmatter "metadata" must be a mapping');
  }
  for (const key of ['disable-model-invocation', 'user-invocable']) {
    if (fm[key] !== undefined && typeof fm[key] !== 'boolean') throw new SkillError(`frontmatter "${key}" must be true or false`);
  }
  if (!body.trim()) throw new SkillError('SKILL.md body is empty; add the procedure the skill teaches');
  scanAddedContent(content, previous, { home, label: 'SKILL.md' });
  const lint = lintSkill(content, fm);
  return { frontmatter: fm, body, chars, bytes, lint };
}

export function validateSupportingFile(content, relPath, { maxBytes = MAX_FILE_BYTES, home = homedir(), previous } = {}) {
  if (typeof content !== 'string') throw new SkillError('file content must be a string');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > maxBytes) throw new SkillError(`${relPath} is ${bytes} bytes; the limit is ${maxBytes.toLocaleString('en-US')} bytes`);
  scanAddedContent(content, previous, { home, label: relPath });
  return { chars: content.length, bytes };
}

export function normalizeFilePath(filePath, { allowSkillMd = true } = {}) {
  const raw = filePath === undefined || filePath === null || filePath === '' ? 'SKILL.md' : filePath;
  if (typeof raw !== 'string') throw new SkillError('file_path must be a string');
  if (raw.includes('\0')) throw new SkillError('file_path contains a NUL byte');
  if (raw.includes('\\')) throw new SkillError('file_path must use "/" separators');
  if (raw.startsWith('/') || isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) throw new SkillError('file_path must be relative to the skill directory');
  const parts = raw.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw new SkillError(`invalid file_path "${raw}": path escape and empty segments are rejected`);
  }
  if (parts.length === 1) {
    if (parts[0] !== 'SKILL.md') throw new SkillError(`file_path "${raw}" is not allowed; use SKILL.md or a path under references/, templates/, scripts/, assets/`);
    if (!allowSkillMd) throw new SkillError('SKILL.md cannot be changed with this action; use edit or patch');
    return { rel: 'SKILL.md', parts, isSkillMd: true };
  }
  if (!ALLOWED_SUBDIRS.has(parts[0])) {
    throw new SkillError(`file_path must be SKILL.md or start with references/, templates/, scripts/, or assets/ (got "${raw}")`);
  }
  return { rel: parts.join('/'), parts, isSkillMd: false };
}

// ---------------------------------------------------------------------------
// Filesystem store
// ---------------------------------------------------------------------------

async function atomicWrite(target, content) {
  const dir = dirname(target);
  const tmp = join(dir, `.${basename(target)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  let handle;
  try {
    handle = await open(tmp, 'wx', 0o644);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmp, target);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export class SkillStore {
  constructor({
    root,
    maxSkillChars = MAX_SKILL_CHARS,
    maxDescription = MAX_DESCRIPTION,
    maxFileBytes = MAX_FILE_BYTES,
    home = homedir(),
    curator = null,
  } = {}) {
    if (!root) throw new SkillError('skills root is required');
    this.root = root;
    this.maxSkillChars = maxSkillChars;
    this.maxDescription = maxDescription;
    this.maxFileBytes = maxFileBytes;
    this.home = home;
    this.curator = curator;
    this._queue = new Map();
  }

  async init() {
    await mkdir(this.root, { recursive: true });
    this.realRoot = await realpath(this.root);
  }

  skillDir(name) {
    validateSkillName(name);
    return join(this.realRoot, name);
  }

  async _rejectSymlinkComponents(parts) {
    let cur = this.realRoot;
    let rel = '';
    for (const part of parts) {
      cur = join(cur, part);
      rel = rel ? `${rel}/${part}` : part;
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink()) throw new SkillError(`refusing to follow symlink at ${rel} inside the skills root`);
      } catch (error) {
        if (error instanceof SkillError) throw error;
        if (error.code === 'ENOENT') return;
        throw error;
      }
    }
  }

  _options() {
    return { maxChars: this.maxSkillChars, maxDescription: this.maxDescription, home: this.home };
  }

  async _acquireLock(name) {
    const locksDir = join(this.realRoot, '.self-improving-skills-locks');
    await mkdir(locksDir, { recursive: true });
    const lockPath = join(locksDir, `${name}.lock`);
    const started = Date.now();
    for (;;) {
      try {
        const handle = await open(lockPath, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, time: Date.now() }), 'utf8');
        await handle.close();
        return lockPath;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const st = await stat(lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        } catch { /* lock vanished between check and stat: retry */ }
        if (Date.now() - started > LOCK_WAIT_MS) throw new SkillError(`timed out waiting for the lock on skill "${name}"`);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
  }

  async _withLock(name, fn) {
    const previous = this._queue.get(name) ?? Promise.resolve();
    let unlock;
    const gate = new Promise((resolve) => { unlock = resolve; });
    const chained = previous.then(() => gate);
    this._queue.set(name, chained);
    await previous.catch(() => {});
    let lockPath;
    try {
      lockPath = await this._acquireLock(name);
      return await fn();
    } finally {
      if (lockPath) await unlink(lockPath).catch(() => {});
      unlock();
      if (this._queue.get(name) === chained) this._queue.delete(name);
    }
  }

  async _exists(path) {
    try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }

  async _ensureSkillExists(name) {
    const dir = this.skillDir(name);
    await this._rejectSymlinkComponents([name]);
    const st = await lstat(dir).catch(() => null);
    if (!st || !st.isDirectory()) throw new SkillError(`skill "${name}" does not exist under ${this.realRoot}`);
    return dir;
  }

  async _ensureParentDirs(skillDir, parts) {
    let cur = skillDir;
    for (const part of parts.slice(0, -1)) {
      cur = join(cur, part);
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink()) throw new SkillError('refusing to write through a symlink');
        if (!st.isDirectory()) throw new SkillError(`${relative(skillDir, cur)} exists and is not a directory`);
      } catch (error) {
        if (error instanceof SkillError) throw error;
        if (error.code === 'ENOENT') await mkdir(cur, { mode: 0o755 });
        else throw error;
      }
    }
  }

  async _fileTarget(name, filePath, { allowSkillMd = true } = {}) {
    const norm = normalizeFilePath(filePath, { allowSkillMd });
    const dir = await this._ensureSkillExists(name);
    await this._rejectSymlinkComponents([name, ...norm.parts]);
    const target = join(dir, ...norm.parts);
    const relCheck = relative(this.realRoot, target);
    if (relCheck.startsWith('..') || isAbsolute(relCheck)) throw new SkillError('file path escapes the skills root');
    return { ...norm, dir, target };
  }

  async _readExisting(target, rel) {
    try {
      const st = await lstat(target);
      if (st.isSymbolicLink()) throw new SkillError(`refusing to touch symlink ${rel}`);
      if (!st.isFile()) throw new SkillError(`${rel} is not a regular file`);
      return await readFile(target, 'utf8');
    } catch (error) {
      if (error instanceof SkillError) throw error;
      if (error.code === 'ENOENT') throw new SkillError(`file not found: ${rel} (skill must exist; check the path)`);
      throw error;
    }
  }

  _validateSkill(content, name, previous) {
    return validateSkillContent(content, name, { ...this._options(), previous });
  }

  async _assertNotLocked(name, action) {
    if (this.curator?.assertNotLocked) await this.curator.assertNotLocked(name, action);
  }

  async _recordPatch(name, action) {
    if (!this.curator?.recordPatch) return;
    try { await this.curator.recordPatch(name, action); } catch { /* usage sidecar is best effort */ }
  }

  _result(action, name, target, validation, extra = {}) {
    const rel = relative(this.skillDir(name), target);
    return {
      action,
      name,
      path: target,
      displayPath: rel,
      chars: validation.chars,
      bytes: validation.bytes,
      lint: validation.lint ?? [],
      ...extra,
    };
  }

  async create(name, content, { category, createdBy = 'learn' } = {}) {
    validateSkillName(name);
    const validCategory = validateCategory(category);
    const validation = this._validateSkill(content, name);
    return this._withLock(name, async () => {
      const dir = this.skillDir(name);
      await this._rejectSymlinkComponents([name]);
      if (await this._exists(dir)) throw new SkillError(`skill "${name}" already exists; use edit or patch`);
      await mkdir(dir, { mode: 0o755 });
      try {
        const target = join(dir, 'SKILL.md');
        await atomicWrite(target, content);
        let usage = null;
        if (this.curator?.recordCreated) {
          try {
            usage = await this.curator.recordCreated(name, { createdBy, category: validCategory });
          } catch { /* usage sidecar is best effort */ }
        }
        return this._result('create', name, target, validation, validCategory ? { category: validCategory } : {});
      } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    });
  }

  async edit(name, content, { guard } = {}) {
    validateSkillName(name);
    return this._withLock(name, async () => {
      await this._assertNotLocked(name, 'edit');
      const dir = await this._ensureSkillExists(name);
      const target = join(dir, 'SKILL.md');
      await this._rejectSymlinkComponents([name, 'SKILL.md']);
      const existing = await this._readExisting(target, 'SKILL.md');
      if (typeof guard === 'function') await guard({ action: 'edit', name, target, rel: 'SKILL.md' });
      const validation = this._validateSkill(content, name, existing);
      const beforeBytes = Buffer.byteLength(existing, 'utf8');
      await atomicWrite(target, content);
      await this._recordPatch(name, 'edit');
      return this._result('edit', name, target, validation, { previousBytes: beforeBytes });
    });
  }

  async patch(name, { file_path, old_string, new_string, replace_all = false }, { guard } = {}) {
    validateSkillName(name);
    if (typeof old_string !== 'string' || old_string === '') throw new SkillError('patch requires a non-empty old_string');
    if (typeof new_string !== 'string') throw new SkillError('patch requires new_string (use an empty string to delete the match)');
    if (typeof replace_all !== 'boolean') throw new SkillError('replace_all must be a boolean');
    return this._withLock(name, async () => {
      await this._assertNotLocked(name, 'patch');
      const targetInfo = await this._fileTarget(name, file_path);
      await this._ensureParentDirs(targetInfo.dir, targetInfo.parts);
      const original = await this._readExisting(targetInfo.target, targetInfo.rel);
      if (typeof guard === 'function') await guard({ action: 'patch', name, target: targetInfo.target, rel: targetInfo.rel });
      const replaced = fuzzyFindAndReplace(original, old_string, new_string, { replaceAll: replace_all });
      if (replaced.error) {
        let message = replaced.error;
        if (isAlreadyApplied(original, old_string, new_string)) {
          message = `${message}\n(new_string is already present in ${targetInfo.rel}; the edit may already have been applied.)`;
        }
        throw new SkillError(`${message} [${targetInfo.rel}]`);
      }
      const updated = replaced.content;
      const occurrences = replaced.replacements;
      let validation;
      if (targetInfo.isSkillMd) validation = this._validateSkill(updated, name, original);
      else validation = validateSupportingFile(updated, targetInfo.rel, { maxBytes: this.maxFileBytes, home: this.home, previous: original });
      await atomicWrite(targetInfo.target, updated);
      await this._recordPatch(name, 'patch');
      const extra = { replacements: occurrences, strategy: replaced.strategy };
      if (replaced.gutterStripped) extra.gutterStripped = true;
      const note = boundaryNote(replaced.strategy);
      if (note) extra.boundaryNote = note;
      return this._result('patch', name, targetInfo.target, validation, extra);
    });
  }

  async writeFile(name, file_path, file_content, { guard } = {}) {
    validateSkillName(name);
    return this._withLock(name, async () => {
      await this._assertNotLocked(name, 'write_file');
      const targetInfo = await this._fileTarget(name, file_path);
      let validation;
      if (targetInfo.isSkillMd) {
        let previous;
        const st = await lstat(targetInfo.target).catch(() => null);
        if (st?.isFile()) previous = await readFile(targetInfo.target, 'utf8');
        if (st?.isFile() && typeof guard === 'function') await guard({ action: 'write_file', name, target: targetInfo.target, rel: 'SKILL.md' });
        validation = this._validateSkill(file_content, name, previous);
      } else {
        let previous;
        const st = await lstat(targetInfo.target).catch(() => null);
        if (st?.isFile()) previous = await readFile(targetInfo.target, 'utf8');
        if (st?.isFile() && typeof guard === 'function') await guard({ action: 'write_file', name, target: targetInfo.target, rel: targetInfo.rel });
        validation = validateSupportingFile(file_content, targetInfo.rel, { maxBytes: this.maxFileBytes, home: this.home, previous });
      }
      await this._ensureParentDirs(targetInfo.dir, targetInfo.parts);
      await atomicWrite(targetInfo.target, file_content);
      await this._recordPatch(name, 'write_file');
      return this._result('write_file', name, targetInfo.target, validation);
    });
  }

  async removeFile(name, file_path, { guard } = {}) {
    validateSkillName(name);
    return this._withLock(name, async () => {
      await this._assertNotLocked(name, 'remove_file');
      const targetInfo = await this._fileTarget(name, file_path, { allowSkillMd: false });
      const st = await lstat(targetInfo.target).catch(() => null);
      if (!st) throw new SkillError(`file not found: ${targetInfo.rel}`);
      if (st.isSymbolicLink()) throw new SkillError(`refusing to remove symlink ${targetInfo.rel}`);
      if (!st.isFile()) throw new SkillError(`${targetInfo.rel} is not a regular file`);
      if (typeof guard === 'function') await guard({ action: 'remove_file', name, target: targetInfo.target, rel: targetInfo.rel });
      await unlink(targetInfo.target);
      await this._recordPatch(name, 'remove_file');
      return { action: 'remove_file', name, path: targetInfo.target, displayPath: targetInfo.rel };
    });
  }

  async delete(name, absorbed_into, { isReview = false } = {}) {
    validateSkillName(name);
    await this._assertNotLocked(name, 'delete');
    if (absorbed_into === undefined || absorbed_into === null) absorbed_into = '';
    if (typeof absorbed_into !== 'string') {
      throw new SkillError('delete requires absorbed_into: pass "" for an explicit prune, or the name of the existing skill that absorbed this skill');
    }
    const target = absorbed_into.trim();
    if (target === name) throw new SkillError('absorbed_into cannot equal the skill being deleted');
    if (target !== '') {
      validateSkillName(target);
      const targetDir = this.skillDir(target);
      const st = await lstat(targetDir).catch(() => null);
      if (!st || !st.isDirectory()) throw new SkillError(`absorbed_into target "${target}" does not exist`);
      const md = await lstat(join(targetDir, 'SKILL.md')).catch(() => null);
      if (!md || !md.isFile()) throw new SkillError(`absorbed_into target "${target}" has no SKILL.md`);
    }
    if (this.curator?.assertNotPinnedDelete) await this.curator.assertNotPinnedDelete(name);
    if (isReview) {
      if (target === '') {
        throw new SkillError(`Refusing background curator delete of skill "${name}": the review may only archive a skill it has absorbed into an umbrella. Pass absorbed_into=<umbrella>.`);
      }
      if (this.curator?.assertBackgroundDeleteAllowed) await this.curator.assertBackgroundDeleteAllowed(name);
    }
    return this._withLock(name, async () => {
      const dir = await this._ensureSkillExists(name);
      const md = await lstat(join(dir, 'SKILL.md')).catch(() => null);
      if (!md || !md.isFile()) throw new SkillError(`skill "${name}" has no SKILL.md; refusing to delete it`);
      if (isReview && this.curator?.archive) {
        const archivedPath = await this.curator.archive(name, target ? `absorbed_into:${target}` : 'background_review');
        return { action: 'delete', name, path: archivedPath, absorbedInto: target, archived: true };
      }
      await rm(dir, { recursive: true, force: false });
      try { await this.curator?.forget?.(name); } catch { /* best effort */ }
      return { action: 'delete', name, path: dir, absorbedInto: target };
    });
  }

  /**
   * Hermes-parity atomic batch: up to 20 operations applied in order; any
   * failure restores every touched skill directory and the usage sidecar.
   */
  async batch(operations, { defaultName, isReview = false, guard } = {}) {
    if (!Array.isArray(operations) || operations.length === 0) throw new SkillError('operations must be a non-empty array');
    if (operations.length > 20) throw new SkillError(`operations has ${operations.length} entries; the limit is 20`);
    if (operations.some((op) => op?.action === 'delete') && operations.length > 1) {
      throw new SkillError('delete cannot be combined with other operations in a batch; run it as a sole operation');
    }

    const resolved = operations.map((op, index) => {
      if (!op || typeof op !== 'object' || Array.isArray(op)) throw new SkillError(`operations[${index}] must be an object`);
      const action = op.action;
      if (!['create', 'edit', 'patch', 'write_file', 'remove_file', 'delete'].includes(action)) {
        throw new SkillError(`operations[${index}].action "${action}" is not supported in a batch`);
      }
      const name = op.name ?? defaultName;
      validateSkillName(name);
      return { ...op, name };
    });

    const names = [...new Set(resolved.map((op) => op.name))];
    const snapshotDir = join(this.realRoot, `.batch-${process.pid}-${randomBytes(6).toString('hex')}`);
    await mkdir(snapshotDir, { recursive: true, mode: 0o700 });
    const snapshots = new Map();
    let usageBefore = null;
    try {
      usageBefore = await readFile(join(this.realRoot, '.usage.json'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      for (const skillName of names) {
        const dir = join(this.realRoot, skillName);
        const existed = await lstat(dir).then(() => true).catch(() => false);
        let snap = null;
        if (existed) {
          await this._rejectSymlinkComponents([skillName]);
          snap = join(snapshotDir, skillName);
          await cp(dir, snap, { recursive: true, errorOnExist: true, force: false });
        }
        snapshots.set(skillName, { existed, snap });
      }

      const results = [];
      for (const op of resolved) {
        let result;
        switch (op.action) {
          case 'create':
            result = await this.create(op.name, op.content, {
              category: op.category,
              createdBy: op.created_by === 'agent' || isReview ? 'agent' : (op.created_by ?? 'learn'),
            });
            break;
          case 'edit':
            result = await this.edit(op.name, op.content, { guard });
            break;
          case 'patch':
            if (op.content !== undefined && (op.old_string !== undefined || op.new_string !== undefined)) {
              throw new SkillError(`operations[${resolved.indexOf(op)}]: patch takes either old_string/new_string or content, not both`);
            }
            if (op.content !== undefined) {
              result = await this.edit(op.name, op.content, { guard });
            } else {
              result = await this.patch(op.name, {
                file_path: op.file_path,
                old_string: op.old_string,
                new_string: op.new_string,
                replace_all: op.replace_all ?? false,
              }, { guard });
            }
            break;
          case 'write_file':
            result = await this.writeFile(op.name, op.file_path, op.file_content, { guard });
            break;
          case 'remove_file':
            result = await this.removeFile(op.name, op.file_path, { guard });
            break;
          case 'delete':
            result = await this.delete(op.name, op.absorbed_into, { isReview });
            break;
          default:
            throw new SkillError(`unsupported batch action "${op.action}"`);
        }
        results.push(result);
      }
      return results;
    } catch (error) {
      for (const [skillName, snap] of snapshots) {
        const dir = join(this.realRoot, skillName);
        try {
          await rm(dir, { recursive: true, force: true });
          if (snap.existed && snap.snap) await cp(snap.snap, dir, { recursive: true, force: true });
        } catch { /* rollback is best effort; surface the original error */ }
      }
      try {
        if (usageBefore) {
          await atomicWrite(join(this.realRoot, '.usage.json'), usageBefore.toString('utf8'));
        } else {
          await unlink(join(this.realRoot, '.usage.json')).catch(() => {});
        }
      } catch { /* best effort */ }
      throw error;
    } finally {
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** List skill directories (useful for tests and diagnostics). */
export async function listSkillNames(root) {
  const entries = await readdir(root, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort();
}
