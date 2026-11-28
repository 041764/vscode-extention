import { LanguageSyntax } from './languages';

export interface CommentBlock {
  kind: 'line' | 'block';
  /** 0-based line where the comment starts */
  startLine: number;
  /** 0-based line where the comment ends */
  endLine: number;
  /** column of the opening delimiter (line comments: first non-space) */
  startColumn: number;
  /** column just after the closing delimiter */
  endColumn: number;
  /** leading whitespace of the start line */
  indent: string;
  prefix: string;
  suffix: string;
  /** per-line comment content with delimiters and `*` decoration removed */
  inner: string[];
  /** inner lines joined, trimmed, decorative lines dropped */
  text: string;
  isDoc: boolean;
  /** `#!` line at the top of a script */
  isShebang: boolean;
}

export interface ScanResult {
  comments: CommentBlock[];
  lineStarts: number[];
  eol: string;
}

const REGEX_PREV = /[(,=:[!&|?{};+\-*%<>~^]/;
const REGEX_WORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'case',
  'delete',
  'void',
  'new',
  'do',
  'else',
  'yield',
  'await'
]);

function detectEol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function matchesAt(text: string, index: number, token: string): boolean {
  return text.startsWith(token, index);
}

function findClose(text: string, from: number, close: string): number {
  const idx = text.indexOf(close, from);
  return idx < 0 ? text.length : idx;
}

interface Tok {
  tok: string;
  kind: 'line' | 'block';
}

function orderedTokens(lang: LanguageSyntax): Tok[] {
  const toks: Tok[] = [
    ...lang.lineTokens.map((t): Tok => ({ tok: t, kind: 'line' })),
    ...lang.blocks.map((b): Tok => ({ tok: b.start, kind: 'block' }))
  ];
  return toks.sort((a, b) => b.tok.length - a.tok.length);
}

function skipString(text: string, start: number, quote: string, allowNewline: boolean): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    if (!allowNewline && (ch === '\n' || ch === '\r')) {
      return i;
    }
    i++;
  }
  return i;
}

function skipRegex(text: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      return start;
    }
    if (ch === '[') {
      inClass = true;
    } else if (ch === ']') {
      inClass = false;
    } else if (ch === '/' && !inClass) {
      i++;
      while (i < text.length && /[a-z]/i.test(text[i])) {
        i++;
      }
      return i;
    }
    i++;
  }
  return start;
}

/** True when `#` at `index` sits where a shell/make comment may start. */
function isHashBoundary(text: string, index: number, starts: number[]): boolean {
  const line = lineOf(starts, index);
  if (index === starts[line]) {
    return true;
  }
  const prefix = text.slice(starts[line], index);
  if (prefix.trim() === '') {
    return true;
  }
  const prev = text[index - 1];
  // `foo#bar`, `${#y}` and `a#b` are not comments, but `x=1 # note` is.
  return /\s/.test(prev) && prev !== '$' && prev !== '{';
}

function cleanBlockLines(raw: string): string[] {
  const lines = raw.split(/\r?\n/);
  return lines.map((line) => {
    let t = line.trim();
    if (t.startsWith('*')) {
      t = t.slice(1);
    }
    return t.trim();
  });
}

function meaningfulLines(lines: string[]): string[] {
  return lines.filter((l) => /[\p{L}\p{N}]/u.test(l));
}

function buildText(lines: string[]): string {
  const kept = meaningfulLines(lines).map((l) => l.trim());
  return kept.join('\n').trim();
}

export function scanComments(text: string, lang: LanguageSyntax): ScanResult {
  const lineStarts = computeLineStarts(text);
  const eol = detectEol(text);
  const comments: CommentBlock[] = [];
  const tokens = orderedTokens(lang);
  const n = text.length;
  let i = 0;
  let prevSig = '';
  let prevWord = '';

  const record = (
    kind: 'line' | 'block',
    start: number,
    endExclusive: number,
    prefix: string,
    suffix: string,
    innerRaw: string,
    isDoc = false,
    isShebang = false
  ) => {
    const startLine = lineOf(lineStarts, start);
    const endLine = lineOf(lineStarts, Math.max(start, endExclusive - 1));
    const startColumn = start - lineStarts[startLine];
    const endColumn = endExclusive - lineStarts[endLine];
    const lineText = text.slice(lineStarts[startLine], lineStarts[startLine] + startColumn);
    const indent = /^\s*/.exec(lineText)?.[0] ?? '';
    const innerLines =
      kind === 'line'
        ? // Rust/JS doc comments use `///` and `//!`; strip the extra decoration.
          [innerRaw.replace(/\r$/, '').replace(/^[/!]+/, '')]
        : cleanBlockLines(innerRaw);
    comments.push({
      kind,
      startLine,
      endLine,
      startColumn,
      endColumn,
      indent,
      prefix,
      suffix,
      inner: innerLines,
      text: buildText(innerLines),
      isDoc,
      isShebang
    });
  };

  while (i < n) {
    const ch = text[i];

    // ---- comments ----
    let matched = false;
    for (const t of tokens) {
      if (!matchesAt(text, i, t.tok)) {
        continue;
      }
      if (t.tok === '#' && lang.hashRequiresBoundary && !isHashBoundary(text, i, lineStarts)) {
        continue;
      }
      matched = true;
      if (t.kind === 'line') {
        let end = text.indexOf('\n', i);
        if (end < 0) {
          end = n;
        }
        const innerRaw = text.slice(i + t.tok.length, end);
        const isShebang = lineOf(lineStarts, i) === 0 && innerRaw.startsWith('!');
        record('line', i, end, t.tok, '', innerRaw, false, isShebang);
        i = end;
      } else {
        const spec = lang.blocks.find((b) => b.start === t.tok)!;
        const closeAt = findClose(text, i + spec.start.length, spec.end);
        const endExclusive = closeAt >= n ? n : closeAt + spec.end.length;
        const innerRaw = text.slice(i + spec.start.length, closeAt);
        const isDoc = spec.start === '/*' && text[i + 2] === '*';
        record('block', i, endExclusive, spec.start, closeAt >= n ? '' : spec.end, innerRaw, isDoc);
        i = endExclusive;
      }
      prevSig = '';
      prevWord = '';
      break;
    }
    if (matched) {
      continue;
    }

    // ---- python triple-quoted strings ----
    if (lang.tripleQuotes.length > 0) {
      const triple = lang.tripleQuotes.find((q) => matchesAt(text, i, q));
      if (triple) {
        const closeAt = findClose(text, i + triple.length, triple);
        i = closeAt >= n ? n : closeAt + triple.length;
        prevSig = '"';
        prevWord = '';
        continue;
      }
    }

    // ---- strings ----
    if (ch === '"') {
      i = skipString(text, i + 1, '"', false);
      prevSig = '"';
      prevWord = '';
      continue;
    }
    if (ch === "'") {
      i = skipString(text, i + 1, "'", false);
      prevSig = "'";
      prevWord = '';
      continue;
    }
    if (ch === '`' && lang.backtick) {
      i = skipString(text, i + 1, '`', true);
      prevSig = '`';
      prevWord = '';
      continue;
    }

    // ---- regex literals ----
    if (ch === '/' && lang.regexLiterals) {
      const canStart = prevSig === '' || REGEX_PREV.test(prevSig) || REGEX_WORDS.has(prevWord);
      if (canStart) {
        const after = skipRegex(text, i);
        if (after > i) {
          i = after;
          prevSig = '/';
          prevWord = '';
          continue;
        }
      }
    }

    // ---- ordinary code ----
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(text[j])) {
        j++;
      }
      prevWord = text.slice(i, j);
      prevSig = 'a';
      i = j;
      continue;
    }
    prevSig = ch;
    prevWord = '';
    i++;
  }

  return { comments, lineStarts, eol };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export interface RenderOptions {
  marker: boolean;
  markerText: string;
  /** wrap column, 0 disables wrapping */
  wrapWidth: number;
}

function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    if (width <= 0 || line.length <= width) {
      out.push(line);
      continue;
    }
    let current = '';
    for (const word of line.split(/\s+/)) {
      if (current.length === 0) {
        current = word;
      } else if (current.length + 1 + word.length <= width) {
        current += ' ' + word;
      } else {
        out.push(current);
        current = word;
      }
    }
    if (current.length > 0) {
      out.push(current);
    }
  }
  return out;
}

function safeBlockContent(text: string, suffix: string): string {
  if (!suffix) {
    return text;
  }
  return text.split(suffix).join(suffix[0] + ' ' + suffix.slice(1));
}

function markerSuffix(opts: RenderOptions): string {
  return opts.marker ? ' ' + opts.markerText : '';
}

/**
 * Render the lines to insert BELOW an existing comment. Every produced line
 * ends with the marker when markers are enabled, which makes removal a pure
 * line-deletion operation.
 */
export function renderInsertedLines(
  comment: CommentBlock,
  translated: string,
  lang: LanguageSyntax,
  opts: RenderOptions
): string[] {
  const pieces = wrapText(translated, opts.wrapWidth);
  if (pieces.length === 0) {
    return [];
  }
  const suffix = markerSuffix(opts);
  const lineTok = lang.lineTokens[0];
  if (lineTok) {
    return pieces.map((p) => comment.indent + lineTok + ' ' + p + suffix);
  }
  // Block-only languages (CSS, HTML, XML, ...) cannot hold text outside the
  // comment, so the marker goes inside the delimiters.
  const block = lang.blocks[0] ?? { start: '/*', end: '*/' };
  return pieces.map(
    (p) =>
      comment.indent +
      block.start +
      ' ' +
      safeBlockContent(p, block.end) +
      suffix +
      ' ' +
      block.end
  );
}

/** Render a replacement for the comment itself (mode: replace). */
export function renderReplacement(
  comment: CommentBlock,
  translated: string,
  lang: LanguageSyntax,
  indent: string
): string {
  const pieces = wrapText(translated, 0);
  if (pieces.length === 0) {
    return '';
  }
  if (comment.kind === 'line' || comment.prefix === '#' || comment.prefix === '--') {
    return pieces.map((p) => indent + comment.prefix + ' ' + p).join('\n');
  }
  const start = comment.isDoc ? '/**' : comment.prefix;
  const end = comment.suffix || '*/';
  if (pieces.length === 1) {
    return indent + start + ' ' + safeBlockContent(pieces[0], end) + ' ' + end;
  }
  const body = pieces.map((p) => indent + ' * ' + safeBlockContent(p, end)).join('\n');
  return indent + start + '\n' + body + '\n' + indent + ' ' + end;
}
