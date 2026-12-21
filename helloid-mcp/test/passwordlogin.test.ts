// Login with login.username and login.password over HTTP (local accounts, no Chrome): the form of
// the provider's page, the automatic login of the tools and the login again after an expiry.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { parseLoginForm, PasswordLoginError, passwordLogin, validationMessages } from '../src/helloid/passwordlogin.ts';
import { type FakeHelloId, type FakeRequest, type FakeResponse, SESSION_COOKIE, startFakeHelloId } from './fake-helloid.ts';
import { auditText, callOk, callTool, makeConfig, removeDir, resultText, startTestServer, tempDir, type TestServer } from './helpers.ts';

const USERNAME = 'fake.admin';
const PASSWORD = 'Fake-Pa55word!';
const ANTIFORGERY = 'fake-antiforgery-value';

/** The Local provider's page in HelloID's shape (made-up values). */
function adminLoginHtml(error?: string): string {
  return `<!DOCTYPE html>
<html><body>
<form action="/authentication/admlogin?ReturnUrl=%2F" method="post" class="form">
  <input name="__RequestVerificationToken" type="hidden" value="${ANTIFORGERY}" />
  <input type="hidden" id="PwdResetEnabled" name="PwdResetEnabled" value="False" />
  <input type="hidden" name="loginFromPage" value="True" />
  ${error ? `<div class="validation-summary-errors text-danger"><ul><li>${error}</li></ul></div>` : ''}
  <input class="form-control" id="UserName" name="UserName" type="text" value="" />
  <input class="form-control" id="Password" name="Password" type="password" />
  <button type="submit" name="login" class="btn btn-primary">Log in</button>
</form>
</body></html>`;
}

/** Adds the Local provider's page and its POST: the right username and password log in. */
function addAdminLogin(fake: FakeHelloId, posts: FakeRequest[]): void {
  fake.portalRoute('GET', '/authentication/admlogin', () => ({
    status: 200,
    headers: { 'Content-Type': 'text/html', 'Set-Cookie': [`__RequestVerificationToken=cookie-${ANTIFORGERY}; Path=/; HttpOnly`] },
    body: adminLoginHtml(),
  }));
  fake.portalRoute('POST', '/authentication/admlogin', (request): FakeResponse => {
    posts.push(request);
    const form = new URLSearchParams(request.body);
    const antiforgery = request.headers.cookie?.includes(`__RequestVerificationToken=cookie-${ANTIFORGERY}`) && form.get('__RequestVerificationToken') === ANTIFORGERY;
    if (!antiforgery || form.get('UserName') !== USERNAME || form.get('Password') !== PASSWORD) {
      return { status: 200, headers: { 'Content-Type': 'text/html' }, body: adminLoginHtml('Invalid username or password') };
    }
    const session = `session-${posts.length}`;
    fake.state.validSession = session;
    return { status: 302, headers: { Location: '/', 'Set-Cookie': [`${SESSION_COOKIE}=${session}; Path=/; HttpOnly`] }, body: '' };
  });
}

describe('parseLoginForm', () => {
  it('finds the form with a password, its hidden fields and its absolute action', () => {
    const form = parseLoginForm(adminLoginHtml(), 'https://portal.example.test/authentication/admlogin?returnUrl=%2F');
    assert.ok(form);
    assert.equal(form.action, 'https://portal.example.test/authentication/admlogin?ReturnUrl=%2F');
    assert.equal(form.userField, 'UserName');
    assert.equal(form.passwordField, 'Password');
    const fields = Object.fromEntries(form.fields);
    assert.equal(fields.__RequestVerificationToken, ANTIFORGERY);
    assert.equal(fields.loginFromPage, 'True');
  });

  it('finds none on a page without a password', () => {
    assert.equal(parseLoginForm('<form method="post"><input name="q" /></form>', 'https://portal.example.test/'), undefined);
  });

  it('reads the validation messages', () => {
    assert.deepEqual(validationMessages(adminLoginHtml('Invalid username or password')), ['Invalid username or password']);
  });
});

describe('passwordLogin', () => {
  let fake: FakeHelloId;
  const posts: FakeRequest[] = [];

  before(async () => {
    fake = await startFakeHelloId();
    addAdminLogin(fake, posts);
  });
  after(() => fake.close());
  beforeEach(() => {
    posts.length = 0;
    fake.state.validSession = undefined;
  });

  it('posts the form with the antiforgery token and returns the session cookies', async () => {
    const jar = await passwordLogin(fake.portalUrl, '/authentication/admlogin?returnUrl=%2F', { username: USERNAME, password: PASSWORD });
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.headers.origin, fake.portalUrl);
    assert.ok(jar.headerFor(`${fake.portalUrl}/`)?.includes(`${SESSION_COOKIE}=${fake.state.validSession}`));
  });

  it('refuses a wrong password with HelloID\'s message, never with the password', async () => {
    await assert.rejects(
      passwordLogin(fake.portalUrl, '/authentication/admlogin', { username: USERNAME, password: 'Wrong-Secret-1' }),
      (error: unknown) => {
        assert.ok(error instanceof PasswordLoginError);
        assert.match(error.message, /refused the username or password/);
        assert.match(error.message, /Invalid username or password/);
        assert.doesNotMatch(error.message, /Wrong-Secret-1/);
        return true;
      },
    );
  });

  it('refuses a provider without a password form (e.g. a Microsoft account)', async () => {
    fake.portalRoute('GET', '/authentication/external', () => ({ status: 302, headers: { Location: 'https://login.example.test/authorize' }, body: '' }));
    await assert.rejects(passwordLogin(fake.portalUrl, '/authentication/external', { username: USERNAME, password: PASSWORD }), /another site/);
  });
});

describe('login with login.password through the server', () => {
  let fake: FakeHelloId;
  let auditDir: string;
  let server: TestServer;
  const posts: FakeRequest[] = [];

  before(async () => {
    fake = await startFakeHelloId();
    addAdminLogin(fake, posts);
    fake.route('GET', '/sourcesystems', () => ({ status: 200, body: { data: [], total: 0 } }));
    fake.route('GET', '/api/v1/sourcesystems', () => ({ status: 200, body: { data: [], total: 0 } }));
    process.env.FAKE_HELLOID_PASSWORD = PASSWORD;
    auditDir = tempDir();
    const config = makeConfig(fake, auditDir, {
      training: {
        baseUrl: fake.portalUrl,
        gatewayUrl: fake.gatewayUrl,
        mode: 'write',
        login: { username: USERNAME, password: '%FAKE_HELLOID_PASSWORD%' },
      },
    });
    // (parseConfig expands the variable; makeConfig reads process.env)
    assert.equal(config.environments.training!.login!.password, PASSWORD);
    server = await startTestServer(config);
  });
  after(async () => {
    await server.close();
    await fake.close();
    removeDir(auditDir);
  });

  it('logs in by itself on the first tool call, without Chrome', async () => {
    const client = await server.connect();
    const before = posts.length;
    await callTool(client, 'helloid_list_source_systems', { environment: 'training' });
    assert.equal(posts.length, before + 1, 'one login');
    assert.equal(server.running.context.sessions.get('training', fake.portalUrl).state, 'logged-in');
    assert.equal(server.chrome.isOpen(), false, 'Chrome never started');
  });

  it('logs in again when the session expired', async () => {
    const client = await server.connect();
    // HelloID forgets the session and the tokens
    fake.state.validSession = 'expired-elsewhere';
    for (const token of fake.state.issued.keys()) fake.state.revoked.add(token);
    const before = posts.length;
    await callTool(client, 'helloid_list_source_systems', { environment: 'training' });
    assert.equal(posts.length, before + 1, 'logged in again');
    assert.equal(server.running.context.sessions.get('training', fake.portalUrl).state, 'logged-in');
  });

  it('helloid_check_health logs in by itself too', async () => {
    const client = await server.connect();
    await callTool(client, 'helloid_logout', { environment: 'training' });
    const before = posts.length;
    const health = await callOk(client, 'helloid_check_health', {});
    assert.equal(posts.length, before + 1);
    assert.equal(health.environments[0].loggedIn, true);
  });

  it('helloid_login logs in with the password too', async () => {
    const client = await server.connect();
    const before = posts.length;
    const result = await callOk(client, 'helloid_login', { environment: 'training' });
    assert.equal(posts.length, before + 1);
    assert.ok(result);
  });

  it('a tool of several environments logs in by itself for a named one', async () => {
    const client = await server.connect();
    await callTool(client, 'helloid_logout', { environment: 'training' });
    const before = posts.length;
    await callTool(client, 'helloid_check_scripts', { environments: ['training'] });
    assert.equal(posts.length, before + 1);
    await callTool(client, 'helloid_logout', { environment: 'training' });
    await callTool(client, 'helloid_search_configuration', { query: 'x', environments: ['training'], kinds: ['customEvent'] });
    assert.equal(posts.length, before + 2);
  });

  it('never writes the password to the audit or a result', async () => {
    const client = await server.connect();
    const status = await callTool(client, 'helloid_list_environments');
    assert.doesNotMatch(resultText(status), new RegExp(PASSWORD));
    assert.doesNotMatch(auditText(auditDir), new RegExp(PASSWORD));
  });
});

describe('config login.password', () => {
  const base = (login: Record<string, unknown>) => ({
    server: { host: '127.0.0.1', port: 3917 },
    auth: { bearerToken: 'x'.repeat(32) },
    chrome: { executablePath: 'C:\\chrome.exe', profileDir: 'C:\\profile' },
    audit: { dir: 'C:\\audit' },
    environments: { training: { baseUrl: 'https://training.example.test', mode: 'read', login } },
  });

  it('expands a value that is exactly %NAME%', () => {
    const config = parseConfig(base({ username: 'a', password: '%PW%' }), { PW: 'from-env' });
    assert.equal(config.environments.training!.login!.password, 'from-env');
  });

  it('keeps any other value as it is (a % in a password)', () => {
    const config = parseConfig(base({ username: 'a', password: 'ab%PW%cd' }), { PW: 'from-env' });
    assert.equal(config.environments.training!.login!.password, 'ab%PW%cd');
  });

  it('refuses a missing variable, without its value', () => {
    assert.throws(() => parseConfig(base({ username: 'a', password: '%NOT_SET_PW%' }), {}), /NOT_SET_PW/);
  });

  it('needs login.username', () => {
    assert.throws(() => parseConfig(base({ password: 'x' }), {}), /username/);
  });
});
