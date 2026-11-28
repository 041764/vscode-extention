import * as vscode from 'vscode';
import { AuthStyle, GatewayConfig, Protocol, complete, endpointFor } from './api';
import {
  CommentBlock,
  CommentGroup,
  RenderOptions,
  ScanResult,
  groupComments,
  renderInsertedText,
  renderReplacement,
  scanComments
} from './comments';
import { LanguageSyntax, syntaxFor } from './languages';
import { CommentItem, TranslateOptions, translateComments } from './translator';

const CONFIG_SECTION = 'commentTranslator';
const SECRET_KEY = 'commentTranslator.apiKey';

interface Settings {
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  authStyle: AuthStyle;
  model: string;
  targetLanguage: string;
  mode: 'insertBelow' | 'replace' | 'previewOnly';
  chunkSize: number;
  concurrency: number;
  maxTokens: number;
  temperature: number;
  requestTimeoutMs: number;
  maxCommentLength: number;
  skipExistingTranslations: boolean;
  skipLicenseHeaders: boolean;
  insertMarker: boolean;
  markerText: string;
  mergeAdjacentComments: boolean;
  extraInstructions: string;
}

let logger: vscode.LogOutputChannel | undefined;

function getLogger(): vscode.LogOutputChannel {
  if (!logger) {
    logger = vscode.window.createOutputChannel('Comment Translator', { log: true });
  }
  return logger;
}

function loggerAdapter() {
  const log = getLogger();
  return {
    info: (message: string) => log.info(message),
    warn: (message: string) => log.warn(message),
    error: (message: string) => log.error(message)
  };
}

async function readSettings(context: vscode.ExtensionContext): Promise<Settings> {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const storedKey = (await context.secrets.get(SECRET_KEY)) ?? '';
  const explicitKey = cfg.get<string>('apiKey', '').trim();
  return {
    protocol: cfg.get<Protocol>('protocol', 'anthropic'),
    baseUrl: cfg.get<string>('baseUrl', 'http://127.0.0.1:18317'),
    apiKey: explicitKey || storedKey,
    authStyle: cfg.get<AuthStyle>('authStyle', 'both'),
    model: cfg.get<string>('model', ''),
    targetLanguage: cfg.get<string>('targetLanguage', 'Chinese (Simplified)'),
    mode: cfg.get<'insertBelow' | 'replace' | 'previewOnly'>('mode', 'insertBelow'),
    chunkSize: cfg.get<number>('chunkSize', 40),
    concurrency: cfg.get<number>('concurrency', 3),
    maxTokens: cfg.get<number>('maxTokens', 4096),
    temperature: cfg.get<number>('temperature', 0.2),
    requestTimeoutMs: cfg.get<number>('requestTimeoutMs', 60000),
    maxCommentLength: cfg.get<number>('maxCommentLength', 4000),
    skipExistingTranslations: cfg.get<boolean>('skipExistingTranslations', true),
    skipLicenseHeaders: cfg.get<boolean>('skipLicenseHeaders', true),
    insertMarker: cfg.get<boolean>('insertMarker', false),
    markerText: cfg.get<string>('markerText', '[translated]'),
    mergeAdjacentComments: cfg.get<boolean>('mergeAdjacentComments', true),
    extraInstructions: cfg.get<string>('extraInstructions', '')
  };
}

function toGatewayConfig(settings: Settings): GatewayConfig {
  return {
    protocol: settings.protocol,
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
    authStyle: settings.authStyle,
    model: settings.model,
    maxTokens: settings.maxTokens,
    temperature: settings.temperature,
    timeoutMs: settings.requestTimeoutMs
  };
}

function toTranslateOptions(settings: Settings): TranslateOptions {
  return {
    targetLanguage: settings.targetLanguage,
    extraInstructions: settings.extraInstructions,
    chunkSize: settings.chunkSize,
    concurrency: settings.concurrency,
    maxCommentLength: settings.maxCommentLength
  };
}

// ---------------------------------------------------------------------------
// Comment selection helpers
// ---------------------------------------------------------------------------

const LICENSE_PATTERN =
  /\b(copyright|licen[cs]e|spdx-license-identifier|all rights reserved|permission is hereby granted|warranty|apache license|mit license|gnu general public)\b/i;

function isDirective(text: string): boolean {
  return (
    /^(eslint-|prettier-|@ts-|@jsx|@flow|@nolint|@ts-nocheck)/i.test(text.trim()) ||
    /\b(nolint|noqa|pylint:|mypy:|type:\s*ignore|istanbul ignore)\b/i.test(text)
  );
}

function chooseComments(
  scan: ScanResult,
  settings: Settings,
  range: { startLine: number; endLine: number } | undefined
): CommentGroup[] {
  const marker = settings.markerText.trim();
  const out: CommentGroup[] = [];

  // Build the candidate list first: drop comments that must never be touched,
  // then group whatever is left so adjacent lines become one paragraph.
  const candidates: CommentBlock[] = [];
  for (let i = 0; i < scan.comments.length; i++) {
    const comment = scan.comments[i];
    if (range && (comment.endLine < range.startLine || comment.startLine > range.endLine)) {
      continue;
    }
    const normalized = comment.text.trim();
    if (!normalized) {
      continue;
    }
    // Never re-translate text this extension inserted earlier.
    if (settings.insertMarker && marker && normalized.endsWith(marker)) {
      continue;
    }
    if (isDirective(normalized)) {
      continue;
    }
    if (comment.isShebang) {
      continue;
    }
    if (settings.skipLicenseHeaders && comment.startLine < 20 && LICENSE_PATTERN.test(normalized)) {
      continue;
    }
    if (!/[\p{L}]/u.test(normalized)) {
      continue;
    }
    if (comment.kind === 'line' && !comment.prefix) {
      continue;
    }
    candidates.push(comment);
  }

  for (const group of groupComments(candidates, settings.mergeAdjacentComments)) {
    if (!group.text.trim()) {
      continue;
    }
    out.push(group);
  }
  return dropAlreadyTranslated(out);
}

/**
 * Without markers there is no explicit record of what was inserted, so infer
 * it from the shape of the comment run: if the trailing lines are written in a
 * different script than the lines before them, they are an inserted
 * translation (a previous run). The whole run is then skipped so nothing is
 * translated twice.
 *
 * This works for both shapes the extension produces: one translated line under
 * a single comment, and one translated line under a merged paragraph.
 */
function dropAlreadyTranslated(groups: CommentGroup[]): CommentGroup[] {
  return groups.filter((group) => !looksTranslated(group));
}

function scriptOf(text: string): 'latin' | 'cjk' | 'other' {
  if (/[぀-ヿ㐀-䶿一-鿿가-힯]/.test(text)) {
    return 'cjk';
  }
  if (/[A-Za-z]/.test(text)) {
    return 'latin';
  }
  return 'other';
}

function looksTranslated(group: CommentGroup): boolean {
  if (group.kind !== 'line') {
    return false;
  }
  const lines = group.members.map((m) => m.text.trim()).filter(Boolean);
  // A single comment line cannot be "original + translation".
  if (lines.length < 2) {
    return false;
  }
  const scripts = lines.map(scriptOf);
  if (scripts.some((s) => s === 'other')) {
    return false;
  }
  const head = scripts[0];
  // Split into the leading run of `head` and whatever differs after it.
  let firstDifferent = scripts.findIndex((s) => s !== head);
  if (firstDifferent <= 0) {
    // Either every line is the same script, or the very first line already
    // differs (nothing to compare against).
    return false;
  }
  const tail = scripts.slice(firstDifferent);
  if (!tail.every((s) => s !== head)) {
    return false;
  }
  // Require the differing tail to look like prose, not a stray identifier:
  // at least one tail line has a couple of words' worth of characters.
  return lines.slice(firstDifferent).some((line) => line.length >= 2);
}

interface LineSpan {
  startLine: number;
  endLine: number;
}

function codeContext(document: vscode.TextDocument, span: LineSpan): string {
  const from = Math.max(0, span.endLine + 1);
  const to = Math.min(document.lineCount - 1, span.endLine + 4);
  const parts: string[] = [];
  for (let line = from; line <= to; line++) {
    const text = document.lineAt(line).text.trim();
    if (text) {
      parts.push(text);
    }
  }
  if (parts.length === 0) {
    for (let line = Math.max(0, span.startLine - 3); line < span.startLine; line++) {
      const text = document.lineAt(line).text.trim();
      if (text) {
        parts.push(text);
      }
    }
  }
  const joined = parts.join('\n');
  return joined.length > 400 ? joined.slice(0, 400) : joined;
}

function wrapWidthFor(span: { indent: string }, lang: LanguageSyntax): number {
  // Layout-independent estimate: assume an 80 column file with 4-space tabs.
  const tab = 4;
  const budget = 80 - span.indent.length * tab;
  const prefixLen = (lang.lineTokens[0]?.length ?? 2) + 1;
  return Math.max(20, Math.min(120, budget - prefixLen));
}

// ---------------------------------------------------------------------------
// Applying results
// ---------------------------------------------------------------------------

interface EditPlan {
  edits: vscode.TextEdit[];
  insertions: number;
  replacements: number;
}

interface PreviewEntry {
  line: number;
  original: string;
  translated: string;
}

function buildEdits(
  document: vscode.TextDocument,
  lang: LanguageSyntax,
  chosen: CommentGroup[],
  translations: (string | undefined)[],
  settings: Settings,
  preview: PreviewEntry[]
): EditPlan {
  const render: RenderOptions = {
    marker: settings.insertMarker,
    markerText: settings.markerText,
    wrapWidth: 0
  };
  const edits: vscode.TextEdit[] = [];
  let insertions = 0;
  let replacements = 0;

  for (let i = chosen.length - 1; i >= 0; i--) {
    const group = chosen[i];
    const translated = translations[i]?.trim();
    if (!translated) {
      continue;
    }
    const normalizedOriginal = group.text.trim().replace(/\s+/g, ' ');
    const normalizedTranslated = translated.replace(/\s+/g, ' ');
    if (normalizedTranslated === normalizedOriginal) {
      continue;
    }

    if (settings.mode === 'previewOnly') {
      for (let line = group.startLine; line <= group.endLine; line++) {
        preview.push({
          line,
          original: document.lineAt(line).text,
          translated
        });
      }
      continue;
    }

    if (settings.mode === 'replace') {
      const replacement = renderReplacement(group, translated, lang, group.indent);
      // Replace the whole comment run, not just its last line, so a merged
      // paragraph collapses back into a single translated comment.
      const range = new vscode.Range(
        group.startLine,
        0,
        group.endLine,
        document.lineAt(group.endLine).text.length
      );
      edits.push(vscode.TextEdit.replace(range, replacement));
      replacements++;
      continue;
    }

    // insertBelow: prepend to the next line so the comment's own newline stays put.
    const width = wrapWidthFor(group, lang);
    const lines = renderInsertedText(group, translated, lang, { ...render, wrapWidth: width });
    if (lines.length === 0) {
      continue;
    }
    const nextLine = group.endLine + 1;
    const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    let anchor: vscode.Position;
    let text: string;
    if (nextLine < document.lineCount) {
      anchor = new vscode.Position(nextLine, 0);
      text = lines.join(eol) + eol;
    } else {
      anchor = new vscode.Position(group.endLine, document.lineAt(group.endLine).text.length);
      text = eol + lines.join(eol);
    }
    edits.push(vscode.TextEdit.insert(anchor, text));
    insertions++;
  }

  preview.sort((a, b) => a.line - b.line);
  return { edits, insertions, replacements };
}

async function applyEdits(editor: vscode.TextEditor, edits: vscode.TextEdit[], message: string): Promise<boolean> {
  if (edits.length === 0) {
    return false;
  }
  const workspaceEdit = new vscode.WorkspaceEdit();
  workspaceEdit.set(editor.document.uri, edits);
  const applied = await vscode.workspace.applyEdit(workspaceEdit);
  if (applied) {
    getLogger().info(message);
  }
  return applied;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

let activeAbort: AbortController | undefined;

async function runTranslation(
  context: vscode.ExtensionContext,
  editor: vscode.TextEditor,
  range: { startLine: number; endLine: number } | undefined,
  scopeLabel: string
): Promise<void> {
  const log = getLogger();
  const settings = await readSettings(context);
  const lang = syntaxFor(editor.document.languageId, editor.document.fileName);
  if (!lang) {
    const languageId = editor.document.languageId;
    void vscode.window.showWarningMessage(
      `Comment Translator does not know the comment syntax for "${languageId}".`
    );
    return;
  }
  if (!settings.model.trim()) {
    void vscode.window
      .showErrorMessage('Set commentTranslator.model before translating.', 'Open Settings')
      .then((choice) => {
        if (choice === 'Open Settings') {
          void vscode.commands.executeCommand('workbench.action.openSettings', CONFIG_SECTION);
        }
      });
    return;
  }

  const text = editor.document.getText();
  const scan = scanComments(text, lang);
  const chosen = chooseComments(scan, settings, range);
  if (chosen.length === 0) {
    void vscode.window.showInformationMessage(
      `No translatable comments found in ${scopeLabel}.`
    );
    return;
  }

  log.info(
    `Translating ${chosen.length} comment(s) in ${scopeLabel} ` +
      `(${editor.document.languageId}, ${settings.protocol}, mode=${settings.mode})`
  );

  activeAbort?.abort();
  const abort = new AbortController();
  activeAbort = abort;

  const items: CommentItem[] = chosen.map((comment) => ({
    text: comment.text,
    code: codeContext(editor.document, comment)
  }));

  const started = Date.now();
  let translations: (string | undefined)[] = [];
  try {
    translations = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Translating comments',
        cancellable: true
      },
      async (progress, token) => {
        const sub = token.onCancellationRequested(() => abort.abort());
        try {
          return await translateComments(
            items,
            toGatewayConfig(settings),
            toTranslateOptions(settings),
            loggerAdapter(),
            abort.signal,
            { report: (message) => progress.report({ message }) }
          );
        } finally {
          sub.dispose();
        }
      }
    );
  } catch (err) {
    if (abort.signal.aborted) {
      void vscode.window.showInformationMessage('Translation cancelled.');
      return;
    }
    throw err;
  } finally {
    if (activeAbort === abort) {
      activeAbort = undefined;
    }
  }

  const translatedCount = translations.filter((t) => t && t.trim()).length;
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  const preview: PreviewEntry[] = [];
  const plan = buildEdits(
    editor.document,
    lang,
    chosen,
    translations,
    settings,
    preview
  );

  if (settings.mode === 'previewOnly') {
    await showPreview(editor, preview, settings);
    log.info(`Previewed ${preview.length} comment line(s) in ${elapsed}s`);
    return;
  }

  if (plan.edits.length === 0) {
    void vscode.window.showInformationMessage('Nothing to change: translations were identical to the originals.');
    return;
  }

  const changed = await applyEdits(
    editor,
    plan.edits,
    `Applied ${plan.insertions} insertion(s), ${plan.replacements} replacement(s) in ${elapsed}s`
  );
  if (!changed) {
    void vscode.window.showWarningMessage('Could not apply the edits.');
    return;
  }

  log.info(`Done: ${translatedCount}/${chosen.length} translated in ${elapsed}s`);
  const verb = settings.mode === 'replace' ? 'Replaced' : 'Inserted';
  void vscode.window.showInformationMessage(
    `${verb} translations for ${plan.insertions + plan.replacements} comment(s) in ${elapsed}s.`,
    'Remove Translations',
    'Show Logs'
  ).then((choice) => {
    if (choice === 'Remove Translations') {
      void vscode.commands.executeCommand('commentTranslator.removeTranslations');
    } else if (choice === 'Show Logs') {
      void vscode.commands.executeCommand('commentTranslator.showLogs');
    }
  });
}

async function showPreview(
  editor: vscode.TextEditor,
  entries: PreviewEntry[],
  settings: Settings
): Promise<void> {
  if (entries.length === 0) {
    void vscode.window.showInformationMessage('Nothing to preview.');
    return;
  }
  const lines = entries.map((entry) => entry.line + 1);
  const content = [
    `# Comment Translator preview`,
    `Target: ${settings.targetLanguage}`,
    `File: ${vscode.workspace.asRelativePath(editor.document.uri)}`,
    ''
  ];
  for (const entry of entries) {
    content.push(`## line ${entry.line + 1}`, '', '**Original**', '```text', entry.original, '```', '');
    content.push('**Translation**', '```text', entry.translated, '```', '');
  }
  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: content.join('\n')
  });
  await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
  getLogger().info(`Preview for lines ${lines.slice(0, 10).join(', ')}${lines.length > 10 ? '…' : ''}`);
}

async function removeTranslations(editor: vscode.TextEditor): Promise<void> {
  const settings = await readSettings(contextHolder.require());
  const marker = settings.markerText.trim();
  if (!settings.insertMarker || !marker) {
    void vscode.window.showWarningMessage(
      'insertMarker is off, so inserted lines cannot be told apart from real comments. ' +
        'Use the editor undo (Ctrl+Z / Cmd+Z) right after translating instead.'
    );
    return;
  }
  const document = editor.document;
  const hits: number[] = [];
  for (let line = 0; line < document.lineCount; line++) {
    if (document.lineAt(line).text.trimEnd().endsWith(marker)) {
      hits.push(line);
    }
  }
  if (hits.length === 0) {
    void vscode.window.showInformationMessage('No inserted translations found.');
    return;
  }
  const edit = new vscode.WorkspaceEdit();
  for (const line of hits) {
    edit.delete(document.uri, document.lineAt(line).rangeIncludingLineBreak);
  }
  const ok = await vscode.workspace.applyEdit(edit);
  if (ok) {
    void vscode.window.showInformationMessage(`Removed ${hits.length} inserted translation line(s).`);
  }
}

async function testConnection(context: vscode.ExtensionContext): Promise<void> {
  const settings = await readSettings(context);
  const cfg = toGatewayConfig(settings);
  const log = getLogger();
  log.info(`Testing ${endpointFor(cfg)} with model ${settings.model}`);
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Testing gateway connection',
      cancellable: false
    },
    async () => {
      try {
        const reply = await complete(
          { ...cfg, maxTokens: 64 },
          loggerAdapter(),
          { system: 'You are a connectivity test. Answer with the single word: OK', user: 'ping' }
        );
        void vscode.window.showInformationMessage(
          `Gateway OK — ${endpointFor(cfg)} replied: "${reply.trim().slice(0, 80)}"`
        );
      } catch (err) {
        const message = (err as Error).message;
        log.error(`Connection test failed: ${message}`);
        void vscode.window
          .showErrorMessage(`Gateway test failed: ${message}`, 'Show Logs', 'Open Settings')
          .then((choice) => {
            if (choice === 'Show Logs') {
              void vscode.commands.executeCommand('commentTranslator.showLogs');
            } else if (choice === 'Open Settings') {
              void vscode.commands.executeCommand('workbench.action.openSettings', CONFIG_SECTION);
            }
          });
      }
    }
  );
}

class ContextHolder {
  private context: vscode.ExtensionContext | undefined;

  set(ctx: vscode.ExtensionContext): void {
    this.context = ctx;
  }

  require(): vscode.ExtensionContext {
    if (!this.context) {
      throw new Error('Comment Translator is not active');
    }
    return this.context;
  }
}

const contextHolder = new ContextHolder();

export function activate(context: vscode.ExtensionContext): void {
  contextHolder.set(context);
  const log = getLogger();
  log.info(`Comment Translator activated (v${context.extension.packageJSON.version ?? '?'})`);

  const register = (command: string, handler: (...args: unknown[]) => unknown) => {
    context.subscriptions.push(
      vscode.commands.registerCommand(command, async (...args: unknown[]) => {
        try {
          await handler(...args);
        } catch (err) {
          const message = (err as Error).message;
          log.error(`${command} failed: ${message}`);
          void vscode.window
            .showErrorMessage(`Comment Translator: ${message}`, 'Show Logs')
            .then((choice) => {
              if (choice === 'Show Logs') {
                log.show();
              }
            });
        }
      })
    );
  };

  register('commentTranslator.translateSelection', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage('Open an editor first.');
      return;
    }
    const selection = editor.selection;
    if (selection.isEmpty) {
      void vscode.window.showInformationMessage('Select the lines containing comments to translate.');
      return;
    }
    const range = { startLine: selection.start.line, endLine: selection.end.line };
    await runTranslation(context, editor, range, 'selection');
  });

  register('commentTranslator.translateFile', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage('Open an editor first.');
      return;
    }
    await runTranslation(context, editor, undefined, 'the file');
  });

  register('commentTranslator.removeTranslations', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showWarningMessage('Open an editor first.');
      return;
    }
    await removeTranslations(editor);
  });

  register('commentTranslator.testConnection', async () => {
    await testConnection(context);
  });

  register('commentTranslator.setApiKey', async () => {
    const value = await vscode.window.showInputBox({
      title: 'Comment Translator API key',
      prompt: 'Stored securely in VS Code SecretStorage. Leave empty to clear.',
      password: true,
      ignoreFocusOut: true
    });
    if (value === undefined) {
      return;
    }
    if (value.trim() === '') {
      await context.secrets.delete(SECRET_KEY);
      void vscode.window.showInformationMessage('API key cleared.');
      return;
    }
    await context.secrets.store(SECRET_KEY, value.trim());
    void vscode.window.showInformationMessage('API key stored.');
  });

  register('commentTranslator.clearApiKey', async () => {
    await context.secrets.delete(SECRET_KEY);
    void vscode.window.showInformationMessage('API key cleared.');
  });

  register('commentTranslator.showLogs', async () => {
    log.show();
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(CONFIG_SECTION)) {
        log.info('Configuration changed');
      }
    })
  );
}

export function deactivate(): void {
  activeAbort?.abort();
  activeAbort = undefined;
  logger?.dispose();
  logger = undefined;
}
