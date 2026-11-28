export interface BlockSpec {
  start: string;
  end: string;
}

export interface LanguageSyntax {
  /** tokens that start a comment running to end of line */
  lineTokens: string[];
  /** block comment delimiters */
  blocks: BlockSpec[];
  /** how a single quote is interpreted */
  singleQuote: 'string' | 'char';
  /** backtick introduces a possibly multi-line string */
  backtick: boolean;
  /** Python-style triple quotes (treated as multi-line strings) */
  tripleQuotes: string[];
  /** continuation lines of a block comment start with `*` decoration */
  starDecoration: boolean;
  /** `#` only starts a comment at a word boundary (shell, make, yaml, ...) */
  hashRequiresBoundary: boolean;
  /** slash may start a regex literal (JS/TS family) */
  regexLiterals: boolean;
}

const SLASH_BLOCK: BlockSpec[] = [{ start: '/*', end: '*/' }];

function syntax(partial: Partial<LanguageSyntax> & Pick<LanguageSyntax, 'lineTokens'>): LanguageSyntax {
  return {
    blocks: [],
    singleQuote: 'string',
    backtick: false,
    tripleQuotes: [],
    starDecoration: false,
    hashRequiresBoundary: false,
    regexLiterals: false,
    ...partial
  };
}

const HASH_SHELL = syntax({ lineTokens: ['#'], hashRequiresBoundary: true });
const HASH_CODE = syntax({ lineTokens: ['#'], hashRequiresBoundary: false });
const HASH_PYTHON = syntax({
  lineTokens: ['#'],
  tripleQuotes: ['"""', "'''"],
  hashRequiresBoundary: false
});
const HASH_SQL = syntax({ lineTokens: ['--'], blocks: SLASH_BLOCK, singleQuote: 'string' });
const HASH_RUBY = syntax({ lineTokens: ['#'], hashRequiresBoundary: false });

const C_LIKE = syntax({
  lineTokens: ['//'],
  blocks: SLASH_BLOCK,
  singleQuote: 'char',
  backtick: false,
  starDecoration: true
});
const JS_LIKE = syntax({
  lineTokens: ['//'],
  blocks: SLASH_BLOCK,
  singleQuote: 'string',
  backtick: true,
  starDecoration: true,
  regexLiterals: true
});
const C_LIKE_NO_STAR = syntax({
  lineTokens: ['//'],
  blocks: SLASH_BLOCK,
  singleQuote: 'char'
});

const SYNTAXES: Record<string, LanguageSyntax> = {
  // --- C family / slash comments ---
  c: C_LIKE,
  cpp: C_LIKE,
  'c++': C_LIKE,
  csharp: C_LIKE,
  java: C_LIKE,
  'objective-c': C_LIKE,
  'objective-cpp': C_LIKE,
  swift: C_LIKE,
  kotlin: C_LIKE,
  scala: C_LIKE,
  dart: C_LIKE,
  groovy: C_LIKE,
  gradle: C_LIKE,
  solidity: C_LIKE,
  protobuf: C_LIKE,
  proto: C_LIKE,
  vala: C_LIKE,
  glsl: C_LIKE,
  wgsl: C_LIKE,
  hlsl: C_LIKE,
  shader: C_LIKE,
  metal: C_LIKE,
  zig: C_LIKE_NO_STAR,
  rust: syntax({
    lineTokens: ['//'],
    blocks: SLASH_BLOCK,
    singleQuote: 'char',
    starDecoration: true
  }),
  go: syntax({
    lineTokens: ['//'],
    blocks: SLASH_BLOCK,
    singleQuote: 'char',
    backtick: true,
    starDecoration: true
  }),
  javascript: JS_LIKE,
  javascriptreact: JS_LIKE,
  typescript: JS_LIKE,
  typescriptreact: JS_LIKE,
  jsx: JS_LIKE,
  tsx: JS_LIKE,
  php: syntax({
    lineTokens: ['//', '#'],
    blocks: SLASH_BLOCK,
    singleQuote: 'string',
    starDecoration: true
  }),
  less: syntax({ lineTokens: ['//'], blocks: SLASH_BLOCK, singleQuote: 'string' }),
  scss: syntax({ lineTokens: ['//'], blocks: SLASH_BLOCK, singleQuote: 'string' }),
  sass: syntax({ lineTokens: ['//'], blocks: SLASH_BLOCK, singleQuote: 'string' }),
  stylus: syntax({ lineTokens: ['//'], blocks: SLASH_BLOCK, singleQuote: 'string' }),
  css: syntax({ lineTokens: [], blocks: SLASH_BLOCK, singleQuote: 'string' }),
  // --- hash comments ---
  python: HASH_PYTHON,
  ruby: HASH_RUBY,
  perl: HASH_CODE,
  r: HASH_CODE,
  julia: HASH_CODE,
  elixir: HASH_CODE,
  crystal: HASH_CODE,
  nim: HASH_CODE,
  coffee: HASH_CODE,
  powershell: syntax({ lineTokens: ['#'], blocks: [{ start: '<#', end: '#>' }], hashRequiresBoundary: false }),
  shellscript: HASH_SHELL,
  bash: HASH_SHELL,
  zsh: HASH_SHELL,
  fish: HASH_SHELL,
  makefile: HASH_SHELL,
  dockerfile: HASH_SHELL,
  yaml: HASH_SHELL,
  toml: HASH_SHELL,
  ini: syntax({ lineTokens: [';', '#'] }),
  properties: syntax({ lineTokens: ['#', '!'] }),
  nix: HASH_SHELL,
  hcl: HASH_SHELL,
  terraform: HASH_SHELL,
  cmake: HASH_SHELL,
  graphql: HASH_CODE,
  gql: HASH_CODE,
  // --- sql family ---
  sql: HASH_SQL,
  mysql: HASH_SQL,
  pgsql: HASH_SQL,
  plsql: HASH_SQL,
  // --- markup ---
  html: syntax({ lineTokens: [], blocks: [{ start: '<!--', end: '-->' }] }),
  xml: syntax({ lineTokens: [], blocks: [{ start: '<!--', end: '-->' }] }),
  xsl: syntax({ lineTokens: [], blocks: [{ start: '<!--', end: '-->' }] }),
  svg: syntax({ lineTokens: [], blocks: [{ start: '<!--', end: '-->' }] }),
  markdown: syntax({ lineTokens: [], blocks: [{ start: '<!--', end: '-->' }] }),
  vue: syntax({
    lineTokens: ['//'],
    blocks: [
      { start: '<!--', end: '-->' },
      { start: '/*', end: '*/' }
    ],
    backtick: true,
    starDecoration: true
  }),
  svelte: syntax({
    lineTokens: ['//'],
    blocks: [
      { start: '<!--', end: '-->' },
      { start: '/*', end: '*/' }
    ],
    backtick: true,
    starDecoration: true
  }),
  // --- others ---
  lua: syntax({
    lineTokens: ['--'],
    blocks: [{ start: '--[[', end: ']]' }],
    singleQuote: 'string'
  }),
  haskell: syntax({
    lineTokens: ['--'],
    blocks: [{ start: '{-', end: '-}' }],
    singleQuote: 'char'
  }),
  fsharp: syntax({
    lineTokens: ['//'],
    blocks: [{ start: '(*', end: '*)' }],
    singleQuote: 'char'
  }),
  ocaml: syntax({
    lineTokens: [],
    blocks: [{ start: '(*', end: '*)' }],
    singleQuote: 'char'
  }),
  erlang: syntax({ lineTokens: ['%'], singleQuote: 'string' }),
  latex: syntax({ lineTokens: ['%'] }),
  tex: syntax({ lineTokens: ['%'] }),
  clojure: syntax({ lineTokens: [';'] }),
  lisp: syntax({ lineTokens: [';'] }),
  commonlisp: syntax({ lineTokens: [';'] }),
  scheme: syntax({ lineTokens: [';'] }),
  racket: syntax({ lineTokens: [';'] }),
  elm: syntax({ lineTokens: ['--'], blocks: [{ start: '{-', end: '-}' }] })
};

const EXT_TO_LANGUAGE: Record<string, string> = {
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  cs: 'csharp',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  swift: 'swift',
  m: 'objective-c',
  mm: 'objective-cpp',
  dart: 'dart',
  groovy: 'groovy',
  sol: 'solidity',
  proto: 'protobuf',
  glsl: 'glsl',
  frag: 'glsl',
  vert: 'glsl',
  wgsl: 'wgsl',
  zig: 'zig',
  rs: 'rust',
  go: 'go',
  js: 'javascript',
  jsx: 'javascriptreact',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescriptreact',
  mts: 'typescript',
  cts: 'typescript',
  php: 'php',
  css: 'css',
  scss: 'scss',
  sass: 'sass',
  less: 'less',
  styl: 'stylus',
  py: 'python',
  pyw: 'python',
  rb: 'ruby',
  pl: 'perl',
  pm: 'perl',
  r: 'r',
  jl: 'julia',
  ex: 'elixir',
  exs: 'elixir',
  cr: 'crystal',
  nim: 'nim',
  coffee: 'coffee',
  ps1: 'powershell',
  psm1: 'powershell',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  fish: 'fish',
  mk: 'makefile',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  nix: 'nix',
  hcl: 'hcl',
  tf: 'terraform',
  graphql: 'graphql',
  gql: 'gql',
  sql: 'sql',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  xsl: 'xsl',
  svg: 'svg',
  md: 'markdown',
  markdown: 'markdown',
  vue: 'vue',
  svelte: 'svelte',
  lua: 'lua',
  hs: 'haskell',
  lhs: 'haskell',
  fs: 'fsharp',
  fsi: 'fsharp',
  fsx: 'fsharp',
  ml: 'ocaml',
  mli: 'ocaml',
  erl: 'erlang',
  hrl: 'erlang',
  tex: 'latex',
  sty: 'latex',
  cls: 'latex',
  clj: 'clojure',
  cljs: 'clojure',
  cljc: 'clojure',
  edn: 'clojure',
  lisp: 'lisp',
  el: 'lisp',
  scm: 'scheme',
  rkt: 'racket',
  elm: 'elm'
};

const FILE_NAME_TO_LANGUAGE: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile'
};

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

export function syntaxFor(languageId: string, fileName?: string): LanguageSyntax | undefined {
  const direct = SYNTAXES[languageId.toLowerCase()];
  if (direct) {
    return direct;
  }
  if (fileName) {
    const name = basename(fileName);
    const byName = FILE_NAME_TO_LANGUAGE[name.toLowerCase()];
    if (byName) {
      return SYNTAXES[byName];
    }
    const dot = name.lastIndexOf('.');
    if (dot >= 0) {
      const lang = EXT_TO_LANGUAGE[name.slice(dot + 1).toLowerCase()];
      if (lang) {
        return SYNTAXES[lang];
      }
    }
  }
  return undefined;
}

export function supportedLanguages(): string[] {
  return Object.keys(SYNTAXES).sort();
}
