import { complete, extractJsonPayload, GatewayConfig, Logger } from './api';

export interface CommentItem {
  /** comment text as sent to the model */
  text: string;
  /** nearby code for context, optional */
  code?: string;
}

export interface TranslateOptions {
  targetLanguage: string;
  extraInstructions: string;
  chunkSize: number;
  concurrency: number;
  maxCommentLength: number;
}

export interface ProgressReporter {
  report(message: string): void;
}

function buildSystemPrompt(opts: TranslateOptions): string {
  const extra = opts.extraInstructions.trim();
  return [
    `You are a precise translator for source-code comments. Translate every comment into ${opts.targetLanguage}.`,
    '',
    'Rules:',
    `- Output the translation only, written in ${opts.targetLanguage}. No quotes, labels or explanations.`,
    '- Keep identifiers, function names, API names, file paths, URLs, numbers and code fragments exactly as they appear.',
    '- Preserve the original meaning and tone; be concise and natural, like a native developer wrote it.',
    '- Comments may be sentence fragments. Do not add or omit information.',
    '- If a comment is only a license/copyright header, a directive such as eslint-disable, @ts-ignore, noqa, ' +
      'pragma, shebang, or contains no natural language, return the input unchanged.',
    '- Keep the same number of entries you receive and keep every id.',
    extra ? `\nAdditional project instructions:\n${extra}` : ''
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');
}

function parseTranslations(raw: string, expectedIds: number[]): Map<number, string> {
  const result = new Map<number, string>();
  const payload = extractJsonPayload(raw);

  const push = (id: unknown, translation: unknown) => {
    if (typeof translation !== 'string') {
      return;
    }
    const numId = typeof id === 'number' ? id : Number(id);
    if (!Number.isInteger(numId)) {
      return;
    }
    result.set(numId, translation.trim());
  };

  if (Array.isArray(payload)) {
    payload.forEach((entry, index) => {
      if (typeof entry === 'string') {
        result.set(expectedIds[index] ?? index + 1, entry.trim());
      } else if (entry && typeof entry === 'object') {
        const obj = entry as Record<string, unknown>;
        push(obj.id, obj.translation ?? obj.text);
      }
    });
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const list = obj.translations ?? obj.comments ?? obj.results;
    if (Array.isArray(list)) {
      for (const entry of list) {
        if (entry && typeof entry === 'object') {
          const e = entry as Record<string, unknown>;
          push(e.id, e.translation ?? e.text);
        }
      }
    } else {
      // single object keyed by id, e.g. {"1": "...", "2": "..."}
      for (const [key, value] of Object.entries(obj)) {
        if (typeof value === 'string') {
          push(key, value);
        }
      }
    }
  }

  return result;
}

async function translateChunk(
  chunk: CommentItem[],
  ids: number[],
  cfg: GatewayConfig,
  opts: TranslateOptions,
  logger: Logger,
  signal: AbortSignal | undefined
): Promise<Map<number, string>> {
  const entries = chunk.map((item, index) => {
    const entry: Record<string, unknown> = { id: ids[index], text: item.text };
    if (item.code) {
      entry.code = item.code;
    }
    return entry;
  });

  const user = [
    'Translate the "text" of each comment below. Reply with JSON only, in this exact shape:',
    '{"translations":[{"id":1,"translation":"..."}]}',
    '',
    JSON.stringify({ targetLanguage: opts.targetLanguage, comments: entries }, null, 0)
  ].join('\n');

  const raw = await complete(cfg, logger, { system: buildSystemPrompt(opts), user }, signal);
  let parsed = parseTranslations(raw, ids);
  if (parsed.size !== ids.length) {
    logger.warn(`Parsed ${parsed.size}/${ids.length} translations; retrying chunk`);
    const retryUser = `${user}\n\nPrevious reply was not valid JSON. Return JSON only, no prose, no code fences.`;
    const retryRaw = await complete(cfg, logger, { system: buildSystemPrompt(opts), user: retryUser }, signal);
    const retryParsed = parseTranslations(retryRaw, ids);
    if (retryParsed.size > parsed.size) {
      parsed = retryParsed;
    }
  }
  return parsed;
}

export async function translateComments(
  items: CommentItem[],
  cfg: GatewayConfig,
  opts: TranslateOptions,
  logger: Logger,
  signal: AbortSignal | undefined,
  progress?: ProgressReporter
): Promise<(string | undefined)[]> {
  const results: (string | undefined)[] = new Array(items.length).fill(undefined);
  const sendable: number[] = [];
  items.forEach((item, index) => {
    if (item.text.trim().length === 0) {
      return;
    }
    if (item.text.length > opts.maxCommentLength) {
      logger.warn(`Skipping comment ${index}: longer than ${opts.maxCommentLength} characters`);
      return;
    }
    if (!/[\p{L}]/u.test(item.text)) {
      return;
    }
    sendable.push(index);
  });

  const chunkSize = Math.max(1, opts.chunkSize);
  const batches: number[][] = [];
  for (let i = 0; i < sendable.length; i += chunkSize) {
    batches.push(sendable.slice(i, i + chunkSize));
  }

  let completed = 0;
  let nextBatch = 0;
  const total = sendable.length;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (signal?.aborted) {
        return;
      }
      const batchIndex = nextBatch++;
      if (batchIndex >= batches.length) {
        return;
      }
      const indices = batches[batchIndex];
      const ids = indices.map((index) => index + 1);
      const chunk = indices.map((index) => items[index]);
      try {
        const translated = await translateChunk(chunk, ids, cfg, opts, logger, signal);
        indices.forEach((itemIndex, i) => {
          const value = translated.get(ids[i]);
          if (value !== undefined) {
            results[itemIndex] = value;
          }
        });
      } catch (err) {
        if (signal?.aborted) {
          return;
        }
        // One bad batch should not abort the whole file; surface it instead.
        logger.error(`Batch ${batchIndex + 1} failed: ${(err as Error).message}`);
        throw err;
      }
      completed += indices.length;
      progress?.report(`Translated ${completed}/${total} comments`);
    }
  };

  if (signal?.aborted) {
    throw new Error('Cancelled');
  }
  const workerCount = Math.max(1, Math.min(opts.concurrency, batches.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (signal?.aborted) {
    throw new Error('Cancelled');
  }
  return results;
}
