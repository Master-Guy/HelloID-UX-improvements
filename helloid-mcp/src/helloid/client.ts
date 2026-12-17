// Requests to the portal and the gateway of one environment, with the in-memory session: the
// portal's cookies (updated by its Set-Cookie headers), the Bearer token (renewed when it expires
// within 2 minutes, and once on a 401) and the gateway origin.

import type { EnvironmentConfig } from '../config.ts';
import { RefusedError } from '../safety.ts';
import { cachebust, PORTAL, type QueryValue, withQuery } from './endpoints.ts';
import { type CookieJar, type EnvironmentSession, findGatewayOrigin, pickToken } from './session.ts';

export const ACCEPT = 'application/json, text/plain, */*';
/** Renew the token when it expires within this time. */
export const RENEW_BEFORE_MS = 2 * 60 * 1000;

export type FetchLike = typeof fetch;

/** The caller has to log in first. */
export class NotLoggedInError extends Error {
  override name = 'NotLoggedInError';
  constructor(environment: string) {
    super(`Not logged in to '${environment}': call helloid_login with environment '${environment}'.`);
  }
}

/** The portal no longer gives a token: the caller has to log in again. */
export class SessionExpiredError extends Error {
  override name = 'SessionExpiredError';
  constructor(environment: string, status?: number) {
    super(
      `The HelloID session of '${environment}' has expired${status ? ` (the portal answered ${status} for the token)` : ''}: ` +
        `call helloid_login with environment '${environment}' to log in again.`,
    );
  }
}

/** The portal names no Provisioning gateway: the Provisioning tools cannot be used there. */
export class NoGatewayError extends RefusedError {
  override name = 'NoGatewayError';
  constructor(environment: string, status: number) {
    super(
      `Refused: the provisioning gateway of '${environment}' was not found (the portal answered ${status} for ` +
        `${PORTAL.bootstrapProvisioning}), so the Provisioning tools don't work there. ` +
        `Set gatewayUrl for '${environment}' in config.json if it does have Provisioning, e.g. https://provisioning-gateway-xx.helloid.cloud: the browser ` +
        'DevTools show it in the requests of the Target systems page.',
    );
  }
}

/** HelloID answered with a status outside 200-299. */
export class HelloIdHttpError extends Error {
  override name = 'HelloIdHttpError';
  readonly status: number;
  readonly body: string;
  constructor(status: number, method: string, path: string, body: string) {
    const excerpt = redactTokens(body).replace(/\s+/g, ' ').trim().slice(0, 300);
    super(`HelloID answered ${status} for ${method} ${path}${excerpt ? `: ${excerpt}` : ''}`);
    this.status = status;
    this.body = body;
  }
}

/** JWTs replaced, so an answer that echoes a token can never reach a caller or a log. */
export function redactTokens(text: string): string {
  return text.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<token>');
}

export interface HelloIdResponse {
  status: number;
  headers: Headers;
  text: string;
}

/** The answer as JSON (undefined for an empty answer). */
export function parseJson<T = unknown>(response: HelloIdResponse): T {
  if (!response.text.trim()) return undefined as T;
  return JSON.parse(response.text) as T;
}

/**
 * Told about a gateway request when it starts; returns what to call when it ends, with its outcome
 * (the HTTP status, or the failure) and how long the session and token preparation took.
 */
export type RequestTrace = (method: string, path: string) => (outcome: string, prepareMs: number) => void;

export interface GatewayRequest {
  /** Timing and progress of this request (the plan and apply tools set it). */
  trace?: RequestTrace;
  method?: string;
  /** Path on the gateway, e.g. /service/rules/api/rules/overview. */
  path: string;
  query?: Record<string, QueryValue>;
  /** A JSON body (objects are serialised; a string is sent as it is with contentType). */
  body?: unknown;
  contentType?: string;
  accept?: string;
  signal?: AbortSignal;
}

export interface TokenResult {
  status: number;
  token?: string;
}

/**
 * GET <baseUrl>/server/v2/security/token with the cookies of `jar`; Set-Cookie headers update the jar.
 * Used for the login check (with the browser's cookies) and for renewing.
 */
export async function requestToken(
  baseUrl: string,
  jar: CookieJar,
  options: { fetch?: FetchLike; now?: () => number; signal?: AbortSignal } = {},
): Promise<TokenResult> {
  const doFetch = options.fetch ?? fetch;
  const url = baseUrl + withQuery(PORTAL.token, { cachebust: cachebust(options.now) });
  const headers: Record<string, string> = { Accept: ACCEPT };
  const cookie = jar.headerFor(url);
  if (cookie) headers.Cookie = cookie;
  const response = await doFetch(url, { headers, redirect: 'manual', signal: options.signal });
  jar.applySetCookie(url, response.headers.getSetCookie());
  const text = await response.text();
  if (response.status !== 200) return { status: response.status };
  const token = pickToken(text);
  return token ? { status: 200, token } : { status: 200 };
}

/** The client of one environment. */
export class HelloIdClient {
  readonly environment: string;
  readonly config: EnvironmentConfig;
  readonly session: EnvironmentSession;
  private readonly fetch: FetchLike;
  private readonly now: () => number;
  private renewing: Promise<void> | undefined;
  private finding: Promise<void> | undefined;
  private readonly relogin: (() => Promise<unknown>) | undefined;

  constructor(
    environment: string,
    config: EnvironmentConfig,
    session: EnvironmentSession,
    options: { fetch?: FetchLike; now?: () => number; relogin?: () => Promise<unknown> } = {},
  ) {
    this.environment = environment;
    this.config = config;
    this.session = session;
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.relogin = options.relogin;
  }

  /** With login.password: the server logs in by itself, without helloid_login. */
  get logsInByItself(): boolean {
    return this.relogin !== undefined && this.config.login?.password !== undefined;
  }

  /**
   * With login.password: logs in when there is no session (never logged in, logged out or
   * expired). Without it nothing happens: the tool says the user must call helloid_login.
   */
  async ensureSession(): Promise<void> {
    if (this.session.state === 'logged-in' || !this.logsInByItself) return;
    await this.relogin!();
  }

  /** A request to the portal with the session's cookies; its Set-Cookie headers update them. */
  async portal(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string | FormData | URLSearchParams; signal?: AbortSignal } = {},
  ) {
    const url = this.config.baseUrl + path;
    const headers: Record<string, string> = { Accept: ACCEPT, ...init.headers };
    const cookie = this.session.jar.headerFor(url);
    if (cookie) headers.Cookie = cookie;
    const response = await this.fetch(url, {
      method: init.method ?? 'GET',
      headers,
      redirect: 'manual',
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: init.signal,
    });
    this.session.jar.applySetCookie(url, response.headers.getSetCookie());
    return { status: response.status, headers: response.headers, text: await response.text() } satisfies HelloIdResponse;
  }

  /**
   * Gets a new token with the session's cookies. When the portal does not answer 200 with a token,
   * the session is expired: with login.password the server logs in again, else
   * SessionExpiredError is thrown. Concurrent callers share one renewal.
   */
  renewToken(): Promise<void> {
    this.renewing ??= (async () => {
      try {
        const result = await requestToken(this.config.baseUrl, this.session.jar, { fetch: this.fetch, now: this.now });
        if (result.status !== 200 || !result.token) {
          this.session.expire();
          if (this.logsInByItself) {
            await this.relogin!();
            return;
          }
          throw new SessionExpiredError(this.environment, result.status);
        }
        this.session.setToken(result.token);
      } finally {
        this.renewing = undefined;
      }
    })();
    return this.renewing;
  }

  /**
   * The gateway origin: gatewayUrl from the config when set, else the first gateway URL in the
   * portal's bootstrap of Provisioning. Throws NoGatewayError when the portal names none.
   */
  async discoverGateway(): Promise<string> {
    if (this.config.gatewayUrl) return this.config.gatewayUrl;
    const headers: Record<string, string> = {};
    if (this.session.token) headers.Authorization = `Bearer ${this.session.token}`;
    const response = await this.portal(PORTAL.bootstrapProvisioning, { headers });
    const gateway = response.status === 200 ? findGatewayOrigin(response.text) : undefined;
    if (!gateway) throw new NoGatewayError(this.environment, response.status);
    return gateway;
  }

  /**
   * Looks the gateway up when the login did not find it (again on every call, until it is found).
   * Throws NoGatewayError when the environment has none. Concurrent callers share one lookup.
   */
  async ensureGateway(): Promise<void> {
    await this.ensureSession();
    this.assertLoggedIn();
    if (this.session.gateway) return;
    this.finding ??= (async () => {
      try {
        if (this.tokenNeedsRenewal()) await this.renewToken();
        const gateway = await this.discoverGateway();
        this.assertLoggedIn(); // (not logged out meanwhile)
        this.session.gateway = gateway;
      } finally {
        this.finding = undefined;
      }
    })();
    await this.finding;
  }

  private assertLoggedIn(): void {
    if (this.session.state === 'expired') throw new SessionExpiredError(this.environment);
    if (this.session.state !== 'logged-in') throw new NotLoggedInError(this.environment);
  }

  private tokenNeedsRenewal(): boolean {
    if (!this.session.token) return true;
    const expires = this.session.tokenExpires;
    return expires !== undefined && expires - this.now() < RENEW_BEFORE_MS;
  }

  /** The raw answer of a gateway request (any status). */
  private async sendGateway(request: GatewayRequest): Promise<HelloIdResponse> {
    const path = request.query ? withQuery(request.path, request.query) : request.path;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.session.token ?? ''}`,
      Accept: request.accept ?? ACCEPT,
      Origin: this.config.baseUrl,
    };
    let body: string | undefined;
    if (request.body !== undefined) {
      if (typeof request.body === 'string') {
        body = request.body;
        headers['Content-Type'] = request.contentType ?? 'application/json';
      } else {
        body = JSON.stringify(request.body);
        headers['Content-Type'] = request.contentType ?? 'application/json';
      }
    }
    const response = await this.fetch(this.session.gateway + path, {
      method: request.method ?? 'GET',
      headers,
      body,
      redirect: 'manual',
      signal: request.signal,
    });
    return { status: response.status, headers: response.headers, text: await response.text() };
  }

  /**
   * A request to the gateway. Renews the token first when it expires within 2 minutes, and once on
   * a 401 (then retries once). Throws HelloIdHttpError for an answer outside 200-299,
   * SessionExpiredError when the token cannot be renewed, NotLoggedInError without a session,
   * NoGatewayError when the environment has no Provisioning gateway.
   */
  async gateway(request: GatewayRequest): Promise<HelloIdResponse> {
    const done = request.trace?.(request.method ?? 'GET', request.query ? withQuery(request.path, request.query) : request.path);
    const started = this.now();
    let prepared: number | undefined;
    try {
      await this.ensureGateway();
      if (this.tokenNeedsRenewal()) await this.renewToken();
      prepared = this.now();
      let response = await this.sendGateway(request);
      if (response.status === 401) {
        await this.renewToken();
        response = await this.sendGateway(request);
      }
      if (response.status < 200 || response.status >= 300) {
        throw new HelloIdHttpError(response.status, request.method ?? 'GET', request.path, response.text);
      }
      done?.(String(response.status), prepared - started);
      return response;
    } catch (e) {
      // (a failure before the request is sent: the whole time was preparation)
      done?.(e instanceof HelloIdHttpError ? String(e.status) : `failed: ${e instanceof Error ? e.message : String(e)}`, (prepared ?? this.now()) - started);
      throw e;
    }
  }

  /** A gateway request whose answer is JSON. */
  async gatewayJson<T = unknown>(request: GatewayRequest): Promise<T> {
    return parseJson<T>(await this.gateway(request));
  }
}

/** One event of a server-sent event stream. */
export interface ServerSentEvent {
  /** The event name ("message" when the event has none). */
  event: string;
  /** The data lines, joined with a newline. */
  data: string;
}

/**
 * Parses a text/event-stream answer: events are separated by a blank line; each has "event:" and
 * "data:" lines (several data lines are joined with a newline); lines starting with ":" are comments.
 */
export function parseEventStream(text: string): ServerSentEvent[] {
  const events: ServerSentEvent[] = [];
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n\n+/)) {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length) events.push({ event, data: data.join('\n') });
  }
  return events;
}
