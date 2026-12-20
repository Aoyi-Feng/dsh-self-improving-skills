// Hermes-parity fuzzy find-and-replace (port of tools/builtin/files/fuzzy.py).
// An ordered chain of increasingly permissive strategies lets whitespace,
// indentation, escaping and Unicode drift still land on the intended region.

export const IDENTICAL_STRINGS_ERROR =
  'No edit was applied because old_string and new_string are identical. ' +
  'Provide the existing text to replace in old_string and the changed replacement text in new_string.';

const UNICODE_MAP = {
  '\u201c': '"', '\u201d': '"',
  '\u2018': "'", '\u2019': "'",
  '\u2014': '--', '\u2013': '-',
  '\u2026': '...', '\u00a0': ' ',
  '\u2212': '-',
  '\u2000': ' ', '\u2001': ' ', '\u2002': ' ', '\u2003': ' ',
  '\u2004': ' ', '\u2005': ' ', '\u2006': ' ', '\u2007': ' ',
  '\u2008': ' ', '\u2009': ' ', '\u200a': ' ', '\u202f': ' ',
  '\u205f': ' ', '\u3000': ' ',
};

export function unicodeNormalize(text) {
  let out = '';
  for (const ch of text) out += UNICODE_MAP[ch] ?? ch;
  return out;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let cur = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

export function similarityRatio(a, b) {
  if (a === b) return 1;
  const total = a.length + b.length;
  if (!total) return 1;
  return Math.max(0, 1 - levenshtein(a, b) / total);
}

function linePositions(lines, startLine, endLine, contentLength) {
  let startPos = 0;
  for (let i = 0; i < startLine; i++) startPos += lines[i].length + 1;
  let endPos = 0;
  for (let i = 0; i < endLine; i++) endPos += lines[i].length + 1;
  endPos -= 1;
  return [startPos, Math.min(contentLength, endPos)];
}

function windowSpans(content, lines, n, accept) {
  const spans = [];
  if (n <= 0) return spans;
  for (let i = 0; i <= lines.length - n; i++) {
    if (accept(i)) spans.push(linePositions(lines, i, i + n, content.length));
  }
  return spans;
}

function matchTransformedLines(content, pattern, transform) {
  const contentLines = content.split('\n');
  const patternNorm = transform(pattern.split('\n'));
  return windowSpans(content, contentLines, patternNorm.length, (i) => {
    const block = transform(contentLines.slice(i, i + patternNorm.length));
    return block.length === patternNorm.length && block.every((v, k) => v === patternNorm[k]);
  });
}

function normalizeSpaces(s) {
  return s.replace(/[ \t]+/g, ' ');
}

function mapNormalizedPositions(original, normalized, matches) {
  const origToNorm = [];
  let oi = 0;
  let ni = 0;
  while (oi < original.length && ni < normalized.length) {
    if (original[oi] === normalized[ni]) {
      origToNorm.push(ni); oi++; ni++;
    } else if ((original[oi] === ' ' || original[oi] === '\t') && normalized[ni] === ' ') {
      origToNorm.push(ni); oi++;
      if (oi < original.length && original[oi] !== ' ' && original[oi] !== '\t') ni++;
    } else {
      origToNorm.push(ni); oi++;
    }
  }
  while (origToNorm.length < original.length) origToNorm.push(normalized.length);
  const startMap = new Map();
  const endMap = new Map();
  for (let i = 0; i < origToNorm.length; i++) {
    const n = origToNorm[i];
    if (!startMap.has(n)) startMap.set(n, i);
    endMap.set(n, i);
  }
  const out = [];
  for (const [ns, ne] of matches) {
    let os = startMap.has(ns) ? startMap.get(ns) : origToNorm.findIndex((n) => n >= ns);
    if (os < 0) os = 0;
    let oe;
    if (ne - 1 >= 0 && endMap.has(ne - 1)) oe = endMap.get(ne - 1) + 1;
    else oe = os + (ne - ns);
    if (ne < normalized.length && normalized[ne - 1] === ' ') {
      while (oe < original.length && (original[oe] === ' ' || original[oe] === '\t')) oe++;
    }
    out.push([os, Math.min(oe, original.length)]);
  }
  return out;
}

function strategyExact(content, pattern) {
  if (!pattern) return [];
  const spans = [];
  let from = 0;
  for (;;) {
    const idx = content.indexOf(pattern, from);
    if (idx < 0) break;
    spans.push([idx, idx + pattern.length]);
    from = idx + pattern.length;
  }
  return spans;
}

function strategyLineTrimmed(content, pattern) {
  return matchTransformedLines(content, pattern, (ls) => ls.map((l) => l.trim()));
}

function strategyWhitespaceNormalized(content, pattern) {
  const cn = normalizeSpaces(content);
  const matches = strategyExact(cn, normalizeSpaces(pattern));
  return matches.length ? mapNormalizedPositions(content, cn, matches) : [];
}

function stripBoundary(ls) {
  const out = [...ls];
  out[0] = out[0].trim();
  if (out.length > 1) out[out.length - 1] = out[out.length - 1].trim();
  return out;
}

function strategyIndentationFlexible(content, pattern) {
  return matchTransformedLines(content, pattern, (ls) => ls.map((l) => l.replace(/^[ \t]+/, '')));
}

function strategyEscapeNormalized(content, pattern) {
  const p = pattern.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r');
  if (p === pattern) return [];
  return strategyExact(content, p);
}

function strategyTrimmedBoundary(content, pattern) {
  return matchTransformedLines(content, pattern, stripBoundary);
}

function buildOrigToNormMap(original) {
  const out = [];
  let pos = 0;
  for (const ch of original) {
    out.push(pos);
    pos += UNICODE_MAP[ch]?.length ?? 1;
  }
  out.push(pos);
  return out;
}

function normEndToOrig(map, origStart, normEnd) {
  let end = origStart;
  const len = map.length - 1;
  while (end < len && map[end] < normEnd) end++;
  return end;
}

function mapPositionsNormToOrig(map, matches) {
  const inv = new Map();
  for (let i = 0; i < map.length - 1; i++) if (!inv.has(map[i])) inv.set(map[i], i);
  const out = [];
  for (const [ns, ne] of matches) {
    if (!inv.has(ns)) continue;
    const os = inv.get(ns);
    out.push([os, normEndToOrig(map, os, ne)]);
  }
  return out;
}

function strategyUnicodeNormalized(content, pattern) {
  const np = unicodeNormalize(pattern);
  const nc = unicodeNormalize(content);
  if (nc === content && np === pattern) return [];
  const matches = strategyExact(nc, np);
  const lineMatches = matches.length ? matches : strategyLineTrimmed(nc, np);
  if (!lineMatches.length) return [];
  return mapPositionsNormToOrig(buildOrigToNormMap(content), lineMatches);
}

function strategyWhitespaceCollapsed(content, pattern) {
  if (pattern !== pattern.trim()) return [];
  const matches = strategyExact(content.replace(/\s+/g, ' '), pattern.replace(/\s+/g, ' '));
  if (!matches.length) return [];
  const runStarts = [];
  const shrunk = [0];
  const re = /\s{2,}/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    runStarts.push(m.index - shrunk[shrunk.length - 1]);
    shrunk.push(shrunk[shrunk.length - 1] + m[0].length - 1);
  }
  const lowerBound = (arr, x) => {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const toOrig = (p) => p + shrunk[lowerBound(runStarts, p)];
  return matches.map(([s, e]) => [toOrig(s), toOrig(e)]);
}

function strategyBlockAnchor(content, pattern) {
  const patternLines = unicodeNormalize(pattern).split('\n');
  if (patternLines.length < 2) return [];
  const first = patternLines[0].trim();
  const last = patternLines[patternLines.length - 1].trim();
  const n = patternLines.length;
  const normContentLines = unicodeNormalize(content).split('\n');
  const potential = new Set();
  for (let i = 0; i <= normContentLines.length - n; i++) {
    if (normContentLines[i].trim() === first && normContentLines[i + n - 1].trim() === last) potential.add(i);
  }
  const threshold = potential.size === 1 ? 0.50 : 0.70;
  const patternMiddle = patternLines.slice(1, -1).join('\n');
  const similar = (i) => {
    if (!potential.has(i)) return false;
    if (n <= 2) return true;
    const contentMiddle = normContentLines.slice(i + 1, i + n - 1).join('\n');
    return similarityRatio(contentMiddle, patternMiddle) >= threshold;
  };
  return windowSpans(content, content.split('\n'), n, similar);
}

function strategyContextAware(content, pattern) {
  const patternLines = pattern.split('\n');
  const contentLines = content.split('\n');
  const n = patternLines.length;
  if (n > contentLines.length) return [];
  const first = patternLines[0].trim();
  const last = patternLines[n - 1].trim();
  const sim = (a, b) => (a === b ? 1 : similarityRatio(a, b));
  const accept = (i) => {
    const block = contentLines.slice(i, i + n);
    if (sim(first, block[0].trim()) < 0.80) return false;
    if (sim(last, block[block.length - 1].trim()) < 0.80) return false;
    return patternLines.every((p, k) => !p.trim() || sim(p.trim(), block[k].trim()) >= 0.80);
  };
  return windowSpans(content, contentLines, n, accept);
}

export const STRATEGIES = [
  ['exact', strategyExact],
  ['line_trimmed', strategyLineTrimmed],
  ['whitespace_normalized', strategyWhitespaceNormalized],
  ['indentation_flexible', strategyIndentationFlexible],
  ['escape_normalized', strategyEscapeNormalized],
  ['trimmed_boundary', strategyTrimmedBoundary],
  ['unicode_normalized', strategyUnicodeNormalized],
  ['whitespace_collapsed', strategyWhitespaceCollapsed],
  ['block_anchor', strategyBlockAnchor],
  ['context_aware', strategyContextAware],
];
export const SIMILARITY_STRATEGIES = new Set(['block_anchor', 'context_aware']);
const PRECISE_STRATEGIES = STRATEGIES.filter(([n]) => !SIMILARITY_STRATEGIES.has(n));
const SIMILARITY_TIER = STRATEGIES.filter(([n]) => SIMILARITY_STRATEGIES.has(n));

export function isAlreadyApplied(content, oldString, newString) {
  if (!newString || newString.trim().length < 8 || !content.includes(newString)) return false;
  return oldString === newString || !content.includes(oldString);
}

function leadingWhitespace(line) {
  return line.slice(0, line.length - line.replace(/^[ \t]+/, '').length);
}

function firstMeaningfulLine(text) {
  return text.split('\n').find((l) => l.trim()) ?? null;
}

function matchStartsMidLine(content, start, end) {
  let firstLineStart = start;
  for (const line of content.slice(start, end).split('\n')) {
    if (line.trim()) {
      const lineStart = content.lastIndexOf('\n', firstLineStart - 1) + 1;
      return Boolean(content.slice(lineStart, firstLineStart).replace(/[ \t\r]/g, ''));
    }
    firstLineStart += line.length + 1;
  }
  return false;
}

function reindentReplacement(fileRegion, oldString, newString, startsMidLine) {
  if (!newString || startsMidLine) return newString;
  const oldFirst = firstMeaningfulLine(oldString);
  const fileFirst = firstMeaningfulLine(fileRegion);
  if (oldFirst == null || fileFirst == null) return newString;
  const oldIndent = leadingWhitespace(oldFirst);
  const fileIndent = leadingWhitespace(fileFirst);
  if (oldIndent === fileIndent) return newString;
  return newString.split('\n').map((line) => {
    if (!line.trim()) return line;
    if (leadingWhitespace(line).startsWith(oldIndent)) return fileIndent + line.slice(oldIndent.length);
    return fileIndent + line.replace(/^[ \t]+/, '');
  }).join('\n');
}

function maybeUnescapeNewString(newString, content, matches, oldString) {
  if (!newString.includes('\\t') && !newString.includes('\\r')) return newString;
  const regions = matches.map(([s, e]) => content.slice(s, e)).join('');
  let out = newString;
  if (out.includes('\\t') && regions.includes('\t') && (oldString.includes('\\t') || /(^|[^\\])\t/.test(oldString))) {
    out = out.split('\\t').join('\t');
  }
  if (out.includes('\\r') && /\r(?!\n)/.test(regions) && (oldString.includes('\\r') || /\r(?!\n)/.test(oldString))) {
    out = out.split('\\r').join('\r');
  }
  return out;
}

function matchRegions(content, matches) {
  return matches.map(([s, e]) => content.slice(s, e)).join('');
}

function backslashRuns(s) {
  return [...s.matchAll(/\\+/g)].map((m) => m[0].length);
}

function detectNewlineLiteralDrift(content, matches, oldString, newString) {
  if (!newString.includes('\\n')) return null;
  const oldLiterals = (oldString.match(/\\n/g) ?? []).length;
  for (const [s, e] of matches) {
    const region = content.slice(s, e);
    if (region.includes('\n') && oldLiterals > (region.match(/\\n/g) ?? []).length) {
      return "Escape-drift detected: old_string contains more literal '\\n' sequences than the matched region of the file, which has real line breaks there instead. This is almost always a tool-call serialization artifact where a line break got escaped one extra time; new_string would write it as backslash + n. Re-read the file and pass old_string/new_string with actual line breaks, keeping only the '\\n' sequences that appear literally in the file.";
    }
  }
  return null;
}

function detectEscapeDrift(content, matches, oldString, newString) {
  const quoteSuspects = newString.includes("\\'") || newString.includes('\\"');
  if (!quoteSuspects && !oldString.includes('\\')) return null;
  const regions = matchRegions(content, matches);
  if (quoteSuspects) {
    for (const suspect of ["\\'", '\\"']) {
      if (newString.includes(suspect) && oldString.includes(suspect) && !regions.includes(suspect)) {
        return `Escape-drift detected: old_string and new_string contain the literal sequence ${JSON.stringify(suspect)} but the matched region of the file does not. This is almost always a tool-call serialization artifact where an apostrophe or quote got prefixed with a spurious backslash. Re-read the file and pass old_string/new_string without backslash-escaping ${JSON.stringify(suspect[1])} characters.`;
      }
    }
  }
  const nl = detectNewlineLiteralDrift(content, matches, oldString, newString);
  if (nl) return nl;
  const oldRuns = backslashRuns(oldString);
  const fileRuns = backslashRuns(regions);
  if (oldRuns.length && fileRuns.length === oldRuns.length && oldRuns.some((v, i) => v !== fileRuns[i])) {
    if (oldRuns.every((v, i) => v === fileRuns[i] * 2) && (fileRuns.some((v) => v >= 2) || fileRuns.length >= 2)) {
      const newRuns = backslashRuns(newString);
      if (newRuns.length !== fileRuns.length || newRuns.some((v, i) => v !== fileRuns[i])) {
        return 'Escape-drift detected: every backslash run in old_string is exactly twice as long as in the matched region of the file. The tool-call arguments were JSON-escaped one extra time; re-read the file and resend old_string/new_string with the backslash counts exactly as they appear in the file.';
      }
    }
  }
  return null;
}

function applyReplacements(content, matches, newString, oldString, strategy) {
  let result = content;
  for (const [start, end] of [...matches].sort((a, b) => b[0] - a[0])) {
    let adjusted = newString;
    if (strategy !== 'exact') {
      const region = content.slice(start, end);
      adjusted = reindentReplacement(region, oldString, adjusted, matchStartsMidLine(content, start, end));
    }
    result = result.slice(0, start) + adjusted + result.slice(end);
  }
  return result;
}

function formatMatchLocations(content, matches, cap = 5) {
  const rows = [];
  for (const [start] of matches.slice(0, cap)) {
    const lineNo = (content.slice(0, start).match(/\n/g) ?? []).length + 1;
    const lineStart = content.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = content.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = content.length;
    let snippet = content.slice(lineStart, lineEnd).trim();
    if (snippet.length > 80) snippet = snippet.slice(0, 77) + '...';
    rows.push(`  L${lineNo}: ${snippet}`);
  }
  if (matches.length > cap) rows.push(`  ... and ${matches.length - cap} more`);
  return rows.join('\n');
}

function stripGutter(text, minNumbered = 2) {
  const lines = text.split('\n');
  let expected = null;
  let numbered = 0;
  const stripped = [];
  for (let line of lines) {
    const m = /^(\d+)\|/.exec(line);
    if (!m && line.trim()) return null;
    if (m) {
      const n = Number(m[1]);
      if (expected !== null && n !== expected) return null;
      expected = n;
      numbered++;
      line = line.slice(m[0].length);
    }
    if (expected !== null) expected++;
    stripped.push(line);
  }
  return numbered >= minNumbered ? stripped.join('\n') : null;
}

function runStrategyChain(content, oldString, newString, replaceAll, strategies) {
  for (const [strategy, fn] of strategies) {
    const matches = fn(content, oldString);
    if (!matches.length) continue;
    if (matches.length > 1 && !replaceAll) {
      return { content, replacements: 0, strategy: null, error: `old_string occurs ${matches.length} times in the file. Provide more context to make it unique, or use replace_all=true. Matches:\n${formatMatchLocations(content, matches)}` };
    }
    if (replaceAll && matches.length > 1 && SIMILARITY_STRATEGIES.has(strategy)) {
      return { content, replacements: 0, strategy: null, error: `Found ${matches.length} approximate matches via the '${strategy}' strategy; replace_all only applies to exact matches. Provide the precise text (whitespace included) so an exact/line-trimmed match can be made.` };
    }
    if (strategy !== 'exact') {
      const drift = detectEscapeDrift(content, matches, oldString, newString);
      if (drift) return { content, replacements: 0, strategy: null, error: drift, drift: true };
    }
    const effectiveNew = maybeUnescapeNewString(newString, content, matches, oldString);
    const updated = applyReplacements(content, matches, effectiveNew, oldString, strategy);
    return { content: updated, replacements: matches.length, strategy, error: null };
  }
  return null;
}

export function fuzzyFindAndReplace(content, oldString, newString, { replaceAll = false } = {}) {
  if (!oldString) {
    return { content, replacements: 0, strategy: null, error: 'old_string is empty (a non-empty old_string is required) — nothing to match. Set old_string to the exact existing text the replacement should replace (read the file first if unsure). To create a new file or fully rewrite one, use write_file instead. Do not re-send this call unchanged.' };
  }
  if (!oldString.trim()) {
    return { content, replacements: 0, strategy: null, error: 'old_string is only whitespace — provide non-blank text to match. Set it to the exact existing text the replacement should replace (read the file first if unsure). Do not re-send this call unchanged.' };
  }
  if (oldString === newString) return { content, replacements: 0, strategy: null, error: IDENTICAL_STRINGS_ERROR };

  let result = runStrategyChain(content, oldString, newString, replaceAll, PRECISE_STRATEGIES);
  if (!result) {
    const strippedOld = stripGutter(oldString, 1);
    if (strippedOld && strippedOld.trim() && !/^\d+\|/m.test(content)) {
      const fullGutter = stripGutter(oldString, 2) !== null;
      const strategies = fullGutter ? PRECISE_STRATEGIES : STRATEGIES.filter(([n]) => n === 'line_trimmed');
      let strippedNew = stripGutter(newString, 1);
      if (strippedNew === null) {
        if (/^\d+\|/m.test(newString)) {
          return { content, replacements: 0, strategy: null, error: "old_string looks like read_file output with its `N|` line-number prefixes, but new_string's `N|` prefixes are not a clean read_file gutter. Resend both strings without any `N|` prefixes." };
        }
        strippedNew = newString;
      }
      if (strippedOld === strippedNew) return { content, replacements: 0, strategy: null, error: IDENTICAL_STRINGS_ERROR };
      result = runStrategyChain(content, strippedOld, strippedNew, replaceAll, strategies);
      if (result && !result.error && result.strategy) result.gutterStripped = true;
    }
  }
  if (!result) {
    const hint = findClosestLines(oldString, content);
    const suffix = hint ? `\n\nDid you mean one of these sections?\n${hint}` : '';
    return { content, replacements: 0, strategy: null, error: `old_string was not found in the file${suffix}` };
  }
  return result;
}

function visualizeWhitespace(line) {
  const stripped = line.replace(/^[ \t]+/, '');
  const prefix = line.slice(0, line.length - stripped.length);
  return prefix.replace(/\t/g, '→').replace(/ /g, '·') + stripped;
}

export function findClosestLines(oldString, content, contextLines = 2, maxResults = 3) {
  if (!oldString || !content) return '';
  const oldLines = oldString.split(/\r?\n/);
  const contentLines = content.split(/\r?\n/);
  if (!oldLines.length || !contentLines.length) return '';
  const anchor = oldLines[0].trim() || oldLines.find((l) => l.trim())?.trim() || '';
  if (!anchor) return '';
  const scored = contentLines.map((line, i) => [line.trim() ? similarityRatio(anchor, line.trim()) : 0, i])
    .sort((a, b) => b[0] - a[0]);
  const top = scored.filter(([s]) => s > 0.3).slice(0, maxResults);
  if (!top.length) return '';
  const parts = [];
  const seen = new Set();
  for (const [, idx] of top) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(contentLines.length, idx + oldLines.length + contextLines);
    const key = `${start}:${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(contentLines.slice(start, end).map((line, j) => `${String(start + j + 1).padStart(4)}| ${line}`).join('\n'));
  }
  let result = parts.join('\n---\n');
  const bestLine = contentLines[top[0][1]];
  if (bestLine.trim() === anchor && bestLine !== oldLines[0]) {
    result += `\n\nWhitespace difference detected (→ = tab, · = space):\n  file has: ${visualizeWhitespace(bestLine)}\n  you sent: ${visualizeWhitespace(oldLines[0])}\nUse the exact whitespace shown in 'file has'.`;
  }
  return result;
}

export function boundaryNote(strategy) {
  if (!SIMILARITY_STRATEGIES.has(strategy)) return null;
  return `Non-exact match (strategy: ${strategy}). The edit span was located approximately, not matched to old_string's literal boundaries — review the diff to confirm the change landed exactly where intended (a shifted boundary can duplicate or drop a line just outside the edited region).`;
}
