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
  /**
   * Triple-quoted docstring (Python and friends). Rendered like a block
   * comment, but the quotes are the string delimiter, not a comment token.
   */
  isDocstring?: boolean;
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

/**
 * Decide whether a triple-quoted string is a docstring rather than a piece of
 * data. A docstring is a standalone statement: it follows the start of a line,
 * a colon (def/class), another docstring, or nothing at all, and it is not
 * concatenated, assigned, or passed as an argument.
 */
function looksLikeDocstring(
  text: string,
  index: number,
  starts: number[],
  prevSig: string,
  prevWord: string
): boolean {
  const line = lineOf(starts, index);
  const before = text.slice(starts[line], index);
  if (before.trim() === '') {
    // Start of a line: a bare `"""..."""` statement is a docstring unless it
    // sits inside brackets, where it would be an argument or a dict value.
    return !/[([{,]/.test(before) && prevSig !== ',';
  }
  // Inline: only `def f(): """doc"""` and `"""a""" """b"""` count. Those are
  // rare, so stay conservative here.
  void prevWord;
  return false;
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
    isShebang = false,
    isDocstring = false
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
      isShebang,
      isDocstring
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

    // ---- python triple-quoted strings / docstrings ----
    if (lang.tripleQuotes.length > 0) {
      const triple = lang.tripleQuotes.find((q) => matchesAt(text, i, q));
      if (triple) {
        const closeAt = findClose(text, i + triple.length, triple);
        const endExclusive = closeAt >= n ? n : closeAt + triple.length;
        const prefixRaw = text.slice(i + triple.length, closeAt);
        // Guarded by the caller: a docstring is a bare statement, i.e. it is
        // not glued to an identifier, an operator or another string.
        if (looksLikeDocstring(text, i, lineStarts, prevSig, prevWord)) {
          record(
            'block',
            i,
            endExclusive,
            triple,
            triple,
            prefixRaw,
            true,
            false,
            true
          );
        }
        i = endExclusive;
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

/** Where a translation is attached: shared by single comments and groups. */
export interface RenderTarget {
  kind: 'line' | 'block';
  indent: string;
  prefix: string;
  suffix: string;
  isDocstring?: boolean;
}

/**
 * Render the lines to insert BELOW an existing comment (or comment group).
 * When `opts.marker` is set every produced line ends with the marker, which
 * makes removal a pure line-deletion operation.
 */
export function renderInsertedText(
  comment: RenderTarget,
  translated: string,
  lang: LanguageSyntax,
  opts: RenderOptions
): string[] {
  const pieces = wrapText(translated, opts.wrapWidth);
  if (pieces.length === 0) {
    return [];
  }
  const suffix = markerSuffix(opts);
  // A docstring is delimited by quotes, which must win over `#`.
  if (comment.isDocstring) {
    const quote = comment.prefix || '"""';
    if (pieces.length === 1) {
      return [comment.indent + quote + ' ' + safeBlockContent(pieces[0], quote) + suffix + ' ' + quote];
    }
    // Multi-line docstring: keep the familiar `""" text ... """` shape.
    return [
      comment.indent + quote + ' ' + safeBlockContent(pieces[0], quote),
      ...pieces.slice(1).map((p) => comment.indent + safeBlockContent(p, quote)),
      comment.indent + quote + suffix
    ];
  }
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

/** Convenience wrapper for a single scanned comment. */
export function renderInsertedLines(
  comment: CommentBlock,
  translated: string,
  lang: LanguageSyntax,
  opts: RenderOptions
): string[] {
  return renderInsertedText(comment, translated, lang, opts);
}

/**
 * A run of comments that should receive ONE translation placed below the run.
 * Adjacent line comments in the same block are treated as a single paragraph;
 * block comments always stand alone.
 */
export interface CommentGroup {
  members: CommentBlock[];
  startLine: number;
  endLine: number;
  kind: 'line' | 'block';
  indent: string;
  prefix: string;
  suffix: string;
  isDoc: boolean;
  isDocstring?: boolean;
  /** text sent to the model */
  text: string;
  /** true when more than one comment was folded into one sentence */
  merged: boolean;
}

function isContinuation(prev: CommentBlock, next: CommentBlock): boolean {
  return (
    prev.kind === 'line' &&
    next.kind === 'line' &&
    next.startLine === prev.endLine + 1 &&
    next.prefix === prev.prefix &&
    next.indent === prev.indent
  );
}

/**
 * Fold consecutive line comments into paragraphs so a comment block gets a
 * single translation underneath it instead of one line each.
 */
export function groupComments(comments: CommentBlock[], merge: boolean): CommentGroup[] {
  const groups: CommentGroup[] = [];
  let run: CommentBlock[] = [];

  const flush = () => {
    if (run.length === 0) {
      return;
    }
    const first = run[0];
    const last = run[run.length - 1];
    const merged = merge && run.length > 1;
    const text = merged
      ? run
          .map((c) => c.text.trim())
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
      : run
          .map((c) => c.text.trim())
          .filter(Boolean)
          .join('\n');
    if (text) {
      groups.push({
        members: run,
        startLine: first.startLine,
        endLine: last.endLine,
        kind: first.kind,
        indent: first.indent,
        prefix: first.prefix,
        suffix: first.suffix,
        isDoc: first.isDoc,
        isDocstring: first.isDocstring,
        text,
        merged
      });
    }
    run = [];
  };

  for (const comment of comments) {
    if (run.length === 0) {
      run = [comment];
      continue;
    }
    if (merge && isContinuation(run[run.length - 1], comment)) {
      run.push(comment);
      continue;
    }
    flush();
    run = [comment];
  }
  flush();
  return groups;
}

/** Render a replacement for the comment itself (mode: replace). */
export function renderReplacement(
  target: RenderTarget & { isDoc?: boolean },
  translated: string,
  _lang: LanguageSyntax,
  indent: string
): string {
  const pieces = wrapText(translated, 0);
  if (pieces.length === 0) {
    return '';
  }
  if (target.isDocstring) {
    const quote = target.prefix || '"""';
    if (pieces.length === 1) {
      return indent + quote + ' ' + safeBlockContent(pieces[0], quote) + ' ' + quote;
    }
    const body = pieces.map((p) => indent + safeBlockContent(p, quote)).join('\n');
    return indent + quote + '\n' + body + '\n' + indent + quote;
  }
  if (target.kind === 'line' || target.prefix === '#' || target.prefix === '--') {
    return pieces.map((p) => indent + target.prefix + ' ' + p).join('\n');
  }
  const start = target.isDoc ? '/**' : target.prefix;
  const end = target.suffix || '*/';
  if (pieces.length === 1) {
    return indent + start + ' ' + safeBlockContent(pieces[0], end) + ' ' + end;
  }
  const body = pieces.map((p) => indent + ' * ' + safeBlockContent(p, end)).join('\n');
  return indent + start + '\n' + body + '\n' + indent + ' ' + end;
}
