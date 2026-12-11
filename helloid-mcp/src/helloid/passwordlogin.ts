// The login with a username and password from config.json, over HTTP, without Chrome: for local
// HelloID accounts and directory (AD) accounts whose provider page is a plain username/password
// form. Microsoft accounts and anything with MFA go through Microsoft's own pages and still need
// the interactive login in Chrome.
//
// The provider's page (a link on the sign-in page, e.g. /authentication/admlogin?returnUrl=%2F) is
// an HTML form with an anti-forgery token (a hidden field plus a cookie). It is read with a GET,
// posted back with the username and password, and the redirects are followed. The cookies that
// end up in the jar are the portal session, as after a login in Chrome.
//
// The password is only ever sent to the portal (baseUrl), in that one POST. It is never logged,
// never in an error message and never in a tool answer.

import type { FetchLike } from './client.ts';
import { CookieJar } from './session.ts';
import { decodeEntities, parseAttributes } from './signin.ts';

/** The most redirects followed after the GET or the POST. */
const MAX_REDIRECTS = 10;

export class PasswordLoginError extends Error {}

export interface LoginForm {
  /** Where the form posts to (absolute). */
  action: string;
  /** The hidden fields and the submit button, as the browser sends them. */
  fields: Array<[string, string]>;
  userField: string;
  passwordField: string;
}

/**
 * The form on a page that has a password field: its action, its hidden fields (and a named submit
 * button), and the names of the username and password fields. undefined when there is none.
 */
export function parseLoginForm(html: string, pageUrl: string): LoginForm | undefined {
  for (const match of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/gi)) {
    const formAttributes = parseAttributes(match[1]!);
    if ((formAttributes.get('method') ?? 'get').toLowerCase() !== 'post') continue;
    const fields: Array<[string, string]> = [];
    let userField: string | undefined;
    let passwordField: string | undefined;
    for (const input of match[2]!.matchAll(/<(input|button)\b([^>]*)>/gi)) {
      const attributes = parseAttributes(input[2]!);
      const name = attributes.get('name');
      if (!name) continue;
      const type = (attributes.get('type') ?? (input[1]!.toLowerCase() === 'button' ? 'submit' : 'text')).toLowerCase();
      if (type === 'password') passwordField ??= name;
      else if (type === 'text' || type === 'email') userField ??= name;
      else if (type === 'hidden') fields.push([name, attributes.get('value') ?? '']);
      else if (type === 'submit' && attributes.has('value')) fields.push([name, attributes.get('value')!]);
      else if (type === 'submit') fields.push([name, '']);
    }
    if (!passwordField || !userField) continue;
    const action = new URL(formAttributes.get('action') || pageUrl, pageUrl).href;
    return { action, fields, userField, passwordField };
  }
  return undefined;
}

/** The text of HelloID's validation messages on a page (e.g. "Invalid username or password"). */
export function validationMessages(html: string): string[] {
  const messages: string[] = [];
  for (const match of html.matchAll(/<(div|span|li|p)\b([^>]*class="[^"]*(?:validation-summary-errors|field-validation-error|alert-danger|text-danger)[^"]*"[^>]*)>([\s\S]*?)<\/\1\s*>/gi)) {
    const text = decodeEntities(match[3]!.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (text && !messages.includes(text)) messages.push(text);
  }
  return messages;
}

interface Page {
  url: string;
  status: number;
  html: string;
}

/**
 * Logs in with a username and password on the form of an identity provider's page and returns the
 * portal's cookies. Throws PasswordLoginError with a reason that never contains the password.
 */
export async function passwordLogin(
  baseUrl: string,
  providerPath: string,
  credentials: { username: string; password: string },
  options: { fetch?: FetchLike; now?: () => number; signal?: AbortSignal } = {},
): Promise<CookieJar> {
  const doFetch = options.fetch ?? fetch;
  const jar = new CookieJar(options.now);
  const origin = new URL(baseUrl).origin;

  /** A request with the jar's cookies, then the redirects (GET, same portal only). */
  const request = async (url: string, init: { method: 'GET' | 'POST'; body?: string; referer?: string }): Promise<Page> => {
    let current = url;
    let method = init.method;
    let body = init.body;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (new URL(current).origin !== origin) {
        throw new PasswordLoginError(
          `the login goes to another site (${new URL(current).origin}): that is no local account. Microsoft accounts and MFA need ` +
            'the login in Chrome (remove login.password)',
        );
      }
      const headers: Record<string, string> = { Accept: 'text/html,application/xhtml+xml' };
      const cookie = jar.headerFor(current);
      if (cookie) headers.Cookie = cookie;
      if (method === 'POST') {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        headers.Origin = origin;
        if (init.referer) headers.Referer = init.referer;
      }
      const response = await doFetch(current, { method, headers, body, redirect: 'manual', signal: options.signal });
      jar.applySetCookie(current, response.headers.getSetCookie());
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        await response.text().catch(() => '');
        current = new URL(location, current).href;
        method = 'GET';
        body = undefined;
        continue;
      }
      return { url: current, status: response.status, html: await response.text() };
    }
    throw new PasswordLoginError(`more than ${MAX_REDIRECTS} redirects`);
  };

  const providerUrl = new URL(providerPath, `${baseUrl}/`).href;
  const page = await request(providerUrl, { method: 'GET' });
  if (page.status !== 200) throw new PasswordLoginError(`the provider's page answered ${page.status}`);
  const form = parseLoginForm(page.html, page.url);
  if (!form) {
    throw new PasswordLoginError(
      'the provider\'s page has no username and password form: that is no local account. Microsoft accounts and MFA need the ' +
        'login in Chrome (remove login.password)',
    );
  }
  if (new URL(form.action).origin !== origin) throw new PasswordLoginError(`the form posts to another site (${new URL(form.action).origin})`);

  const body = new URLSearchParams(form.fields);
  body.set(form.userField, credentials.username);
  body.set(form.passwordField, credentials.password);
  const answer = await request(form.action, { method: 'POST', body: body.toString(), referer: page.url });

  // Still a password form: HelloID refused (wrong username or password, locked, expired password)
  if (parseLoginForm(answer.html, answer.url)) {
    const messages = validationMessages(answer.html);
    throw new PasswordLoginError(
      `HelloID refused the username or password${messages.length ? `: ${messages.join(' ')}` : ''} (check login.username and login.password)`,
    );
  }
  if (answer.status !== 200) throw new PasswordLoginError(`after the login the portal answered ${answer.status} (${new URL(answer.url).pathname})`);
  // Whether this is a session is up to the caller: the portal gives a token with these cookies, or not
  // (e.g. when HelloID asks for a code next: MFA)
  return jar;
}
