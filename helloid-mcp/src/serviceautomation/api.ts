// The public API of one environment (baseUrl + /api/v1), with the key and secret of config.json. They
// are only ever sent to the portal's own origin, and scrubbed from every message.

import type { EnvironmentConfig } from '../config.ts';
import { type FetchLike, redactTokens } from '../helloid/client.ts';
import { RefusedError } from '../safety.ts';
import { hasSecret } from './secrets.ts';

type Any = any;

export const API_PATH = '/api/v1';
export const USER_AGENT = 'helloid-mcp';
/** Rows per page of the lists that take skip and take. */
export const PAGE = 1000;
/** How often a GET is tried again (network errors, 429, 5xx). */
export const RETRIES = 2;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 100_000;

/** The public API answered with an error (status 0: it could not be reached). */
export class ApiError extends Error {
  override name = 'ApiError';
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface ApiOptions {
  fetch?: FetchLike | undefined;
  /** The wait before a GET is tried again (doubled the second time). */
  retryMs?: number | undefined;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The message of an error answer: its message field, or the start of its text. */
function messageIn(text: string): string {
  let found = text;
  try {
    const json = JSON.parse(text) as Any;
    found = [json, json?.message, json?.Message, json?.title, json?.error].find((m) => typeof m === 'string') ?? text;
  } catch {
    if (/^\s*</.test(text)) found = ''; // (a page of HTML)
  }
  return found.replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** The public API, for one call. */
export class PublicApi {
  readonly environment: string;
  /** The portal's address (config.json baseUrl). */
  readonly baseUrl: string;
  /** The credentials, in every form they can have in a text: never to be shown. */
  readonly hidden: readonly string[];
  private readonly base: string;
  private readonly authorization: string;
  private readonly fetch: FetchLike;
  private readonly retryMs: number;
  private readonly signal: AbortSignal | undefined;

  constructor(environment: string, config: EnvironmentConfig, options: ApiOptions & { signal?: AbortSignal | undefined } = {}) {
    if (!config.api) {
      throw new RefusedError(`Refused: environments.${environment}.api (the key and secret of the public API) is not set in config.json.`);
    }
    this.environment = environment;
    this.baseUrl = config.baseUrl;
    this.base = config.baseUrl + API_PATH;
    const { key, secret } = config.api;
    const encoded = Buffer.from(`${key}:${secret}`, 'utf8').toString('base64');
    this.authorization = `Basic ${encoded}`;
    this.hidden = [encoded, secret, key].flatMap((text) => [text, encodeURIComponent(text), JSON.stringify(text).slice(1, -1)]);
    this.fetch = options.fetch ?? fetch;
    this.retryMs = options.retryMs ?? 1000;
    this.signal = options.signal;
  }

  /** A text without the key, the secret and tokens. */
  scrub(text: string): string {
    return redactTokens(this.hidden.reduce((result, hidden) => result.split(hidden).join('***'), text));
  }

  private fail(message: string, status: number): ApiError {
    return new ApiError(this.scrub(`The public API of '${this.environment}' ${message}`), status);
  }

  private async request(method: string, path: string, body: unknown): Promise<{ status: number; text: string }> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    let url = new URL(this.base + path);
    for (let redirects = 0; ; redirects++) {
      let response: Response;
      let text = '';
      try {
        response = await this.fetch(url.href, {
          method,
          headers: {
            Authorization: this.authorization,
            Accept: 'application/json',
            'User-Agent': USER_AGENT,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: 'manual',
          signal,
        });
        text = await response.text();
      } catch (error) {
        this.signal?.throwIfAborted();
        throw this.fail(`could not be reached for ${method} ${path} (${(error as Any)?.cause?.code ?? (error as Any)?.name ?? 'error'}).`, 0);
      }
      if (response.status < 300 || response.status >= 400) return { status: response.status, text };
      const location = response.headers.get('location');
      const target = location && URL.canParse(location, url) ? new URL(location, url) : undefined;
      const elsewhere = target !== undefined && target.origin !== url.origin;
      if (method !== 'GET' || !target || elsewhere || redirects >= MAX_REDIRECTS) {
        throw this.fail(
          `answered ${response.status} (a redirect${elsewhere ? ' to another host' : ''}) for ${method} ${path}: not followed. Check baseUrl in config.json.`,
          response.status,
        );
      }
      url = target;
    }
  }

  private async send(method: string, path: string, body: unknown, sensitive: boolean): Promise<unknown> {
    const { status, text } = await this.request(method, path, body);
    if (status < 200 || status >= 300) {
      // The answer can repeat what was sent: left out when that has a secret
      const message = sensitive ? '(the message is left out: the request has a secret)' : messageIn(text);
      throw this.fail(`answered ${status} for ${method} ${path}${message ? `: ${message}` : ''}`, status);
    }
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // (some writes answer with something that is not JSON)
      if (method !== 'GET') return null;
      throw this.fail(`did not answer with JSON for GET ${path}.`, status);
    }
  }

  /** A GET, tried again after a network error, 429 or 5xx. */
  async get<T = Any>(path: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return (await this.send('GET', path, undefined, false)) as T;
      } catch (error) {
        const retry = error instanceof ApiError && (error.status === 0 || error.status === 429 || error.status >= 500);
        if (!retry || attempt >= RETRIES) throw error;
        await wait(this.retryMs * 2 ** attempt);
        this.signal?.throwIfAborted();
      }
    }
  }

  /** A write: sent once, never again. sensitive: it has a secret (one that is found in the body need not be told). */
  write<T = Any>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, sensitive = false): Promise<T> {
    return this.send(method, path, body, sensitive || (body !== undefined && hasSecret(body))) as Promise<T>;
  }

  /** A list that is an array, all in one answer. */
  async list(path: string): Promise<Any[]> {
    const answer = await this.get(path);
    if (!Array.isArray(answer)) throw this.fail(`did not answer with a list for GET ${path}.`, 200);
    return answer;
  }

  /** A list that is an array, in pages. */
  async pages(path: string, idOf: (row: Any) => unknown): Promise<Any[]> {
    const rows = new Map<unknown, Any>();
    for (let skip = 0; ; skip += PAGE) {
      const page = await this.list(`${path}?skip=${skip}&take=${PAGE}`);
      const before = rows.size;
      for (const row of page) rows.set(idOf(row), row);
      // (nothing new: the API does not page this list)
      if (page.length < PAGE || rows.size === before) return [...rows.values()];
    }
  }

  /** A list as { total, data }, until total. */
  async total(path: string, idOf: (row: Any) => unknown): Promise<Any[]> {
    const rows = new Map<unknown, Any>();
    for (;;) {
      const answer = await this.get(`${path}?skip=${rows.size}&take=${PAGE}`);
      if (!Array.isArray(answer?.data)) throw this.fail(`did not answer with { total, data } for GET ${path}.`, 200);
      const before = rows.size;
      for (const row of answer.data as Any[]) rows.set(idOf(row), row);
      if (rows.size >= Number(answer.total ?? 0)) return [...rows.values()];
      if (rows.size === before) throw this.fail(`gave ${rows.size} of ${answer.total} rows for GET ${path}.`, 200);
    }
  }
}
