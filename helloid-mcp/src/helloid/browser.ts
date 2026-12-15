// Chrome: launch, login, show/hide/close, cookies in and out.
//
// ChromeDriver is the low-level interface to one Chrome window (DirectChrome in chrome.ts is the real one;
// tests use a fake, so they never start Chrome). BrowserService holds the logic: the interactive
// login, and putting the server's cookies back when Chrome is started again.

import type { Config } from '../config.ts';
import { errorMessage, type Logger } from '../log.ts';
import { type HelloIdClient, requestToken, type FetchLike } from './client.ts';
import { PORTAL } from './endpoints.ts';
import { passwordLogin } from './passwordlogin.ts';
import { type Cookie, CookieJar, domainMatches, type SessionStore } from './session.ts';
import {
  fetchIdentityProviders,
  findIdentityProvider,
  type IdentityProvider,
  providerGuidPath,
  providerUrl,
  withUsername,
} from './signin.ts';

/** One Chrome window with one tab per environment. */
export interface ChromeDriver {
  isOpen(): boolean;
  /** Starts Chrome (with the shared profile). */
  launch(): Promise<void>;
  /** Opens the tab of `key` on `url`, or reuses it, and brings the window to the front. */
  openTab(key: string, url: string): Promise<void>;
  /** All cookies of the profile. */
  getCookies(): Promise<Cookie[]>;
  setCookies(cookies: Cookie[]): Promise<void>;
  /** Restores the window (not minimized) and focuses it. */
  showWindow(): Promise<void>;
  minimizeWindow(): Promise<void>;
  close(): Promise<void>;
  /** Called when Chrome goes away (closed by the user, crashed, or close()). */
  onDisconnected(listener: () => void): void;
}

export const LOGIN_POLL_MS = 2000;
export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
/** How often the gateway lookup is tried after a login before the login goes on without it (one poll apart). */
export const GATEWAY_ATTEMPTS = 5;

export interface LoginResult {
  environment: string;
  /** ISO time until which the token is valid, when the token says. */
  tokenValidUntil: string | undefined;
  /** Undefined when the portal names no Provisioning gateway. */
  gateway: string | undefined;
}

export interface BrowserServiceOptions {
  config: Config;
  sessions: SessionStore;
  driver: ChromeDriver;
  clientFor: (environment: string) => HelloIdClient;
  logger: Logger;
  fetch?: FetchLike;
  now?: () => number;
  pollMs?: number;
  timeoutMs?: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Cancelled'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The interactive login and the Chrome window, for all environments. */
export class BrowserService {
  private readonly options: BrowserServiceOptions;
  private launching: Promise<boolean> | undefined;
  private readonly logins = new Map<string, Promise<LoginResult>>();
  /** Incremented every time Chrome goes away, so a running login notices. */
  private disconnects = 0;

  constructor(options: BrowserServiceOptions) {
    this.options = options;
    options.driver.onDisconnected(() => {
      this.disconnects++;
      options.logger.info('Chrome was closed; the server keeps working from its in-memory sessions.');
    });
  }

  get isOpen(): boolean {
    return this.options.driver.isOpen();
  }

  private environmentConfig(environment: string) {
    const config = this.options.config.environments[environment];
    if (!config) throw new Error(`Unknown environment '${environment}'.`);
    return config;
  }

  /**
   * Starts Chrome when it is not open, and puts the cookies of every logged-in environment back,
   * so the user is still logged in there. Returns whether Chrome was started.
   */
  private ensureOpen(): Promise<boolean> {
    if (this.options.driver.isOpen()) return Promise.resolve(false);
    this.launching ??= (async () => {
      try {
        await this.options.driver.launch();
        const cookies = this.options.sessions.loggedIn().flatMap((session) => session.jar.all());
        if (cookies.length > 0) await this.options.driver.setCookies(cookies);
        return true;
      } finally {
        this.launching = undefined;
      }
    })();
    return this.launching;
  }

  /**
   * The identity providers on the sign-in page of an environment (read without cookies; no login
   * needed). Throws when the page cannot be read or has none.
   */
  async identityProviders(environment: string, options: { signal?: AbortSignal } = {}): Promise<IdentityProvider[]> {
    const config = this.environmentConfig(environment);
    try {
      return await fetchIdentityProviders(config.baseUrl, { fetch: this.options.fetch, signal: options.signal });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new Error(`Cannot read the identity providers of '${environment}': ${errorMessage(error)}.`);
    }
  }

  /**
   * The address the login opens: without login settings the portal (it shows the sign-in page);
   * with login.providerGuid that provider's redirect link, or with login.provider its link from the
   * sign-in page, so the choice is skipped; with
   * login.username that address (or the sign-in page) with username=<value>, as HelloID's own
   * sign-in page passes it on to the provider.
   */
  async loginUrl(environment: string, signal?: AbortSignal): Promise<string> {
    const config = this.environmentConfig(environment);
    const { provider: providerName, providerGuid, username } = config.login ?? {};
    let url = `${config.baseUrl}/`;
    if (providerGuid !== undefined) {
      // The GUID names the provider: the sign-in page (which may have no links) is not read
      url = new URL(providerGuidPath(providerGuid), `${config.baseUrl}/`).href;
    } else if (providerName !== undefined) {
      const providers = await this.identityProviders(environment, { signal });
      const provider = findIdentityProvider(providers, providerName);
      if (!provider) {
        throw new Error(
          `The identity provider '${providerName}' (login.provider of '${environment}' in config.json) is not on the ` +
            `sign-in page. Available: ${providers.map((p) => `'${p.name}'`).join(', ')}. Change login.provider to one ` +
            'of these names, or remove it to choose in Chrome.',
        );
      }
      url = providerUrl(config.baseUrl, provider);
    } else if (username !== undefined) {
      url = config.baseUrl + PORTAL.signIn;
    }
    return username !== undefined ? withUsername(url, username) : url;
  }

  /**
   * Opens (or reuses) the tab of the environment, brings the window to the front and waits until
   * the user has logged in: the portal gives a token with the tab's cookies. Then the cookies of
   * that host, the token and the gateway (when the portal names one: an environment may have no
   * Provisioning) are kept in memory. One login per environment at a time.
   */
  login(environment: string, options: { signal?: AbortSignal; onProgress?: (elapsedMs: number) => void } = {}) {
    let running = this.logins.get(environment);
    if (!running) {
      running = this.runLogin(environment, options)
        .then(async (result) => {
          await this.closeAfterLogin(environment);
          return result;
        })
        .finally(() => this.logins.delete(environment));
      this.logins.set(environment, running);
    }
    return running;
  }

  /**
   * With chrome.closeAfterLogin (the default): closes Chrome once a login succeeded, unless a login
   * to another environment is still waiting in it. The sessions stay in memory. A failure to close
   * is logged, never a failed login.
   */
  private async closeAfterLogin(environment: string): Promise<void> {
    if (!this.options.config.chrome.closeAfterLogin || !this.options.driver.isOpen()) return;
    if ([...this.logins.keys()].some((other) => other !== environment)) return;
    try {
      await this.options.driver.close();
      this.options.logger.info(`Logged in to '${environment}': Chrome was closed (chrome.closeAfterLogin).`);
    } catch (error) {
      this.options.logger.warn(`Logged in to '${environment}', but closing Chrome failed: ${errorMessage(error)}`);
    }
  }

  private async runLogin(
    environment: string,
    options: { signal?: AbortSignal; onProgress?: (elapsedMs: number) => void },
  ): Promise<LoginResult> {
    const { driver, sessions, logger } = this.options;
    const now = this.options.now ?? Date.now;
    const pollMs = this.options.pollMs ?? LOGIN_POLL_MS;
    const timeoutMs = this.options.timeoutMs ?? LOGIN_TIMEOUT_MS;
    const config = this.environmentConfig(environment);
    const session = sessions.get(environment, config.baseUrl);
    const host = new URL(config.baseUrl).hostname;
    if (config.login?.password !== undefined) return this.runPasswordLogin(environment, options);
    // Before Chrome is started, so a wrong login.provider opens nothing
    const startUrl = await this.loginUrl(environment, options.signal);

    await this.ensureOpen();
    const disconnectsAtStart = this.disconnects;
    await driver.openTab(environment, startUrl);
    logger.info(`Login to '${environment}': waiting for the user in Chrome.`);

    const started = now();
    const wasLoggedIn = session.loggedIn;
    let lastProblem = '';
    let token: string | undefined;
    let gateway: string | undefined;
    let gatewayAttempts = 0;
    let jar = new CookieJar(now);
    while (true) {
      if (this.disconnects !== disconnectsAtStart || !driver.isOpen()) {
        throw new Error(`Chrome was closed before the login to '${environment}' finished. Call helloid_login again.`);
      }
      jar = new CookieJar(now);
      try {
        const cookies = (await driver.getCookies()).filter((cookie) => domainMatches(host, cookie.domain));
        jar.replace(cookies, host);
        const result = await requestToken(config.baseUrl, jar, { fetch: this.options.fetch, now, signal: options.signal });
        if (result.status === 200 && result.token) {
          token = result.token;
          // Logged in: keep the cookies and the token, then find the gateway. Right after the
          // login (e.g. the Local sign-in) the portal can still answer the bootstrap with a
          // redirect: read the cookies and the token again and retry a few times.
          session.jar.replace(jar.all(), host);
          session.setToken(token);
          try {
            gateway = await this.options.clientFor(environment).discoverGateway();
            break;
          } catch (error) {
            gatewayAttempts += 1;
            // No Provisioning gateway: logged in without it. The client looks for it again when a
            // Provisioning tool needs it.
            if (gatewayAttempts >= GATEWAY_ATTEMPTS) {
              logger.warn(`Logged in to '${environment}' without a Provisioning gateway: ${errorMessage(error)}`);
              // (a login that renews a session keeps the gateway it had)
              gateway = session.gateway;
              break;
            }
            if (!wasLoggedIn) session.forget();
            lastProblem = errorMessage(error);
          }
        } else {
          lastProblem = result.status === 200 ? 'the portal answered without a token' : `the portal answered ${result.status}`;
        }
      } catch (error) {
        if (options.signal?.aborted) throw error;
        if (this.disconnects !== disconnectsAtStart || !driver.isOpen()) continue;
        lastProblem = errorMessage(error);
      }
      const elapsed = now() - started;
      if (elapsed >= timeoutMs) {
        throw new Error(
          `The login to '${environment}' timed out after ${Math.round(timeoutMs / 60000)} minutes ` +
            `(last check: ${lastProblem || 'no answer'}). Log in in the Chrome window, then call helloid_login again.`,
        );
      }
      options.onProgress?.(elapsed);
      await sleep(Math.min(pollMs, timeoutMs - elapsed), options.signal);
    }

    session.establish(session.jar.all(), token!, gateway);
    logger.info(`Logged in to '${environment}'.`);
    return {
      environment,
      tokenValidUntil: session.tokenExpires ? new Date(session.tokenExpires).toISOString() : undefined,
      gateway,
    };
  }

  /**
   * The login with login.username and login.password, over HTTP and without Chrome (passwordlogin.ts):
   * on the form of login.provider, or of the provider named "Local" when none is configured. Then the
   * token and the gateway, as after a login in Chrome. Errors never contain the password.
   */
  private async runPasswordLogin(environment: string, options: { signal?: AbortSignal }): Promise<LoginResult> {
    const { sessions, logger } = this.options;
    const now = this.options.now ?? Date.now;
    const config = this.environmentConfig(environment);
    const { username, password, provider: providerName = 'Local', providerGuid } = config.login!;
    const session = sessions.get(environment, config.baseUrl);
    const host = new URL(config.baseUrl).hostname;
    // With login.providerGuid the sign-in page is not read: the redirect leads to the provider's form
    const providers = providerGuid !== undefined ? [] : await this.identityProviders(environment, options);
    const provider: IdentityProvider | undefined =
      providerGuid !== undefined
        ? { name: `provider ${providerGuid}`, path: providerGuidPath(providerGuid), guid: providerGuid }
        : findIdentityProvider(providers, providerName);
    if (!provider) {
      throw new Error(
        `The login to '${environment}' with login.password needs the identity provider '${providerName}' ` +
          `(${config.login!.provider ? 'login.provider' : 'the default'}), which is not on the sign-in page. Available: ` +
          `${providers.map((p) => `'${p.name}'`).join(', ')}. Set login.provider to the provider of the account.`,
      );
    }
    logger.info(`Login to '${environment}': with login.username and login.password on '${provider.name}' (no Chrome).`);
    let jar: CookieJar;
    try {
      jar = await passwordLogin(config.baseUrl, provider.path, { username: username!, password: password! }, {
        fetch: this.options.fetch,
        now,
        signal: options.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new Error(`The login to '${environment}' with login.password failed: ${errorMessage(error)}.`);
    }
    const result = await requestToken(config.baseUrl, jar, { fetch: this.options.fetch, now, signal: options.signal });
    if (result.status !== 200 || !result.token) {
      throw new Error(
        `The login to '${environment}' with login.password was accepted, but the portal gives no token ` +
          `(${result.status === 200 ? 'an answer without a token' : `it answered ${result.status}`}): the account may need more ` +
          'than a password (MFA), which needs the login in Chrome (remove login.password).',
      );
    }
    const wasLoggedIn = session.loggedIn;
    session.jar.replace(jar.all(), host);
    session.setToken(result.token);
    let gateway: string | undefined;
    for (let attempt = 1; ; attempt++) {
      try {
        gateway = await this.options.clientFor(environment).discoverGateway();
        break;
      } catch (error) {
        if (attempt >= GATEWAY_ATTEMPTS) {
          logger.warn(`Logged in to '${environment}' without a Provisioning gateway: ${errorMessage(error)}`);
          gateway = wasLoggedIn ? session.gateway : undefined;
          break;
        }
        await sleep(this.options.pollMs ?? LOGIN_POLL_MS, options.signal);
      }
    }
    session.establish(session.jar.all(), result.token, gateway);
    logger.info(`Logged in to '${environment}' with login.password.`);
    return {
      environment,
      tokenValidUntil: session.tokenExpires ? new Date(session.tokenExpires).toISOString() : undefined,
      gateway,
    };
  }

  /**
   * Restores and focuses the window. When Chrome is closed: starts it, puts the cookies back and
   * opens one tab per logged-in environment.
   */
  async show(): Promise<{ launched: boolean; tabsOpened: string[] }> {
    const launched = await this.ensureOpen();
    const tabsOpened: string[] = [];
    if (launched) {
      for (const session of this.options.sessions.loggedIn()) {
        await this.options.driver.openTab(session.environment, `${this.environmentConfig(session.environment).baseUrl}/`);
        tabsOpened.push(session.environment);
      }
    }
    await this.options.driver.showWindow();
    return { launched, tabsOpened };
  }

  /** Minimizes the window. Returns false when Chrome is not open. */
  async hide(): Promise<boolean> {
    if (!this.options.driver.isOpen()) return false;
    await this.options.driver.minimizeWindow();
    return true;
  }

  /** Closes Chrome; the in-memory sessions stay. Returns false when Chrome was not open. */
  async close(): Promise<boolean> {
    if (!this.options.driver.isOpen()) return false;
    await this.options.driver.close();
    return true;
  }
}
