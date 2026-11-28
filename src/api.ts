import * as http from 'node:http';
import * as https from 'node:https';
import { URL } from 'node:url';

export type Protocol = 'anthropic' | 'openai';
export type AuthStyle = 'both' | 'x-api-key' | 'bearer';

export interface GatewayConfig {
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  authStyle: AuthStyle;
  model: string;
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly detail?: string
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;

export function normalizeBaseUrl(baseUrl: string): string {
  let base = baseUrl.trim().replace(/\/+$/, '');
  base = base.replace(/\/v1$/i, '');
  return base;
}

export function endpointFor(cfg: Pick<GatewayConfig, 'protocol' | 'baseUrl'>): string {
  const base = normalizeBaseUrl(cfg.baseUrl);
  return cfg.protocol === 'anthropic' ? `${base}/v1/messages` : `${base}/v1/chat/completions`;
}

function authHeaders(cfg: GatewayConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!cfg.apiKey) {
    return headers;
  }
  if (cfg.authStyle === 'x-api-key' || cfg.authStyle === 'both') {
    headers['x-api-key'] = cfg.apiKey;
  }
  if (cfg.authStyle === 'bearer' || cfg.authStyle === 'both') {
    headers['Authorization'] = `Bearer ${cfg.apiKey}`;
  }
  return headers;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rawRequest(
  urlStr: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body: string | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(urlStr);
    } catch {
      reject(new GatewayError(`Invalid gateway URL: ${urlStr}`));
      return;
    }
    const isHttps = url.protocol === 'https:';
    if (!isHttps && url.protocol !== 'http:') {
      reject(new GatewayError(`Unsupported URL protocol: ${url.protocol}`));
      return;
    }
    if (signal?.aborted) {
      reject(new GatewayError('Cancelled'));
      return;
    }

    const transport = isHttps ? https : http;
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          });
        });
        res.on('error', (err) => reject(new GatewayError(`Response error: ${err.message}`)));
      }
    );

    const onAbort = () => {
      req.destroy(new Error('Cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs} ms`));
    });

    req.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(
        err.message === 'Cancelled'
          ? new GatewayError('Cancelled')
          : new GatewayError(`Network error: ${err.message}`)
      );
    });

    req.on('close', () => signal?.removeEventListener('abort', onAbort));

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function describeFailure(status: number, text: string): string {
  let message = `HTTP ${status}`;
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === 'string') {
      message += `: ${parsed.error}`;
    } else if (parsed.error?.message) {
      message += `: ${parsed.error.message}`;
    } else if (parsed.message) {
      message += `: ${parsed.message}`;
    }
  } catch {
    // not JSON; fall through to raw excerpt
  }
  if (!message.includes(': ') && text.trim()) {
    message += `: ${text.trim().slice(0, 300)}`;
  }
  if (status === 401 || status === 403) {
    message += ' (check apiKey / authStyle / baseUrl)';
  }
  if (status === 404) {
    message += ' (check the request path; the extension appends /v1/... automatically)';
  }
  return message;
}

async function sendWithRetry(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  logger: Logger
): Promise<HttpResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const res = await rawRequest(url, 'POST', headers, body, timeoutMs, signal);
      if (res.status >= 200 && res.status < 300) {
        return res;
      }
      if (RETRYABLE_STATUS.has(res.status) && attempt < MAX_ATTEMPTS - 1) {
        const retryAfter = Number(res.headers['retry-after']);
        const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 600 * 2 ** attempt;
        logger.warn(`Gateway returned ${res.status}; retrying in ${delay} ms`);
        await sleep(delay);
        continue;
      }
      throw new GatewayError(describeFailure(res.status, res.text), res.status, res.text.slice(0, 2000));
    } catch (err) {
      lastError = err;
      if (err instanceof GatewayError && (err.message === 'Cancelled' || err.status !== undefined)) {
        throw err;
      }
      if (attempt < MAX_ATTEMPTS - 1 && !signal?.aborted) {
        const delay = 600 * 2 ** attempt;
        logger.warn(`Gateway request failed (${(err as Error).message}); retrying in ${delay} ms`);
        await sleep(delay);
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new GatewayError('Gateway request failed');
}

function extractAnthropicText(payload: unknown): string {
  const content = (payload as { content?: unknown }).content;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const part of content) {
    const p = part as { type?: string; text?: string };
    if (typeof p?.text === 'string') {
      parts.push(p.text);
    }
  }
  return parts.join('');
}

function extractOpenAIText(payload: unknown): string {
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return '';
  }
  const message = (choices[0] as { message?: { content?: unknown } }).message;
  const content = message?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = part as { text?: string };
        return typeof p?.text === 'string' ? p.text : '';
      })
      .join('');
  }
  return '';
}

export interface CompletionRequest {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
}

export async function complete(
  cfg: GatewayConfig,
  logger: Logger,
  req: CompletionRequest,
  signal?: AbortSignal
): Promise<string> {
  const url = endpointFor(cfg);
  const maxTokens = req.maxTokens ?? cfg.maxTokens;
  const temperature = req.temperature ?? cfg.temperature;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    ...authHeaders(cfg)
  };

  let body: string;
  if (cfg.protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    body = JSON.stringify({
      model: cfg.model,
      max_tokens: maxTokens,
      temperature,
      system: req.system,
      messages: [{ role: 'user', content: req.user }]
    });
  } else {
    body = JSON.stringify({
      model: cfg.model,
      max_tokens: maxTokens,
      temperature,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user }
      ]
    });
  }

  logger.info(`POST ${url} (model=${cfg.model}, bytes=${body.length})`);
  const started = Date.now();
  const res = await sendWithRetry(url, headers, body, cfg.timeoutMs, signal, logger);
  const elapsed = Date.now() - started;

  let payload: unknown;
  try {
    payload = JSON.parse(res.text);
  } catch {
    throw new GatewayError('Gateway returned a non-JSON response', res.status, res.text.slice(0, 2000));
  }

  const text = cfg.protocol === 'anthropic' ? extractAnthropicText(payload) : extractOpenAIText(payload);
  if (!text.trim()) {
    logger.warn('Gateway response contained no text');
    throw new GatewayError('Gateway returned an empty response', res.status, res.text.slice(0, 2000));
  }
  logger.info(`Response ${res.status} in ${elapsed} ms, ${text.length} chars`);
  return text;
}

/** Best-effort JSON array extraction from a model reply. */
export function extractJsonPayload(text: string): unknown {
  let cleaned = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fence) {
    cleaned = fence[1].trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    // fall through to bracket scanning
  }
  const firstBracket = cleaned.indexOf('[');
  const firstBrace = cleaned.indexOf('{');
  const start = [firstBracket, firstBrace].filter((i) => i >= 0).sort((a, b) => a - b)[0];
  if (start === undefined) {
    return undefined;
  }
  const open = cleaned[start];
  const close = open === '[' ? ']' : '}';
  const end = cleaned.lastIndexOf(close);
  if (end <= start) {
    return undefined;
  }
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return undefined;
  }
}
