import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConfigError, configWarnings, expandVars, isLoopbackHost, loadConfig, parseConfig } from '../src/config.ts';
import { removeDir, tempDir } from './helpers.ts';

const env = { LOCALAPPDATA: 'C:\\Users\\someone\\AppData\\Local' };

function valid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    auth: { bearerToken: 'x'.repeat(32) },
    environments: { training: { baseUrl: 'https://example.helloid.training', mode: 'write' } },
    ...overrides,
  };
}

function refusal(raw: unknown): string {
  try {
    parseConfig(raw, env);
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`);
    return error.message;
  }
  assert.fail('the config was accepted');
}

describe('config', () => {
  it('loads config.example.json', () => {
    const path = fileURLToPath(new URL('../config.example.json', import.meta.url));
    const config = loadConfig(path, { ...env, HELLOID_TRAINING_PASSWORD: 'example-password' });
    assert.equal(config.server.host, '127.0.0.1');
    assert.equal(config.server.port, 3917);
    assert.equal(config.chrome.profileDir, 'C:\\Users\\someone\\AppData\\Local\\helloid-mcp\\chrome-profile');
    assert.equal(config.audit.dir, 'C:\\Users\\someone\\AppData\\Local\\helloid-mcp\\audit');
    assert.equal(config.environments.training?.gatewayUrl, null);
    assert.equal(config.environments.training?.allowExportSecrets, false);
    assert.deepEqual(config.environments.training?.login, {
      provider: 'Local',
      providerGuid: '00000000-0000-0000-0000-000000000000',
      username: 'someone',
      password: 'example-password',
    });
  });

  it('fills in the defaults', () => {
    const config = parseConfig(valid(), env);
    assert.deepEqual(config.server, { host: '127.0.0.1', port: 3917 });
    assert.equal(config.chrome.executablePath, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    assert.equal(config.chrome.profileDir, 'C:\\Users\\someone\\AppData\\Local\\helloid-mcp\\chrome-profile');
    assert.equal(config.safety.readOnly, false);
    const training = config.environments.training!;
    assert.equal(training.allowEvaluate, true);
    assert.equal(training.allowDelete, false);
    assert.equal(training.allowRevokingRuleDelete, false);
    assert.equal(training.allowExportSecrets, false);
    assert.equal(training.allowUnmaskedSecrets, false);
    assert.equal(training.gatewayUrl, null);
  });

  it('keeps only the origin of the URLs', () => {
    const config = parseConfig(
      valid({
        environments: {
          t: { baseUrl: 'https://example.helloid.training/', gatewayUrl: 'https://gw.example.test/', mode: 'read' },
        },
      }),
      env,
    );
    assert.equal(config.environments.t?.baseUrl, 'https://example.helloid.training');
    assert.equal(config.environments.t?.gatewayUrl, 'https://gw.example.test');
  });

  it('refuses a short bearer token and names the field', () => {
    assert.match(refusal(valid({ auth: { bearerToken: 'short' } })), /auth\.bearerToken: must be at least 32 characters/);
  });

  it('refuses a missing bearer token', () => {
    assert.match(refusal(valid({ auth: {} })), /auth\.bearerToken/);
  });

  it('refuses a host that is not loopback', () => {
    assert.match(refusal(valid({ server: { host: '0.0.0.0', port: 3917 } })), /server\.host: must be a loopback address/);
    assert.match(refusal(valid({ server: { host: '192.168.1.10', port: 3917 } })), /server\.host/);
  });

  it('accepts loopback hosts', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1']) assert.ok(isLoopbackHost(host), host);
    assert.ok(!isLoopbackHost('example.com'));
  });

  it('refuses an unknown mode', () => {
    assert.match(
      refusal(valid({ environments: { training: { baseUrl: 'https://a.example.test', mode: 'admin' } } })),
      /environments\.training\.mode/,
    );
  });

  it('refuses an environment without mode', () => {
    assert.match(refusal(valid({ environments: { training: { baseUrl: 'https://a.example.test' } } })), /environments\.training\.mode/);
  });

  it('refuses a baseUrl that is not a URL or has a path', () => {
    assert.match(
      refusal(valid({ environments: { training: { baseUrl: 'example.helloid.com', mode: 'read' } } })),
      /environments\.training\.baseUrl: must be an http\(s\) URL/,
    );
    assert.match(
      refusal(valid({ environments: { training: { baseUrl: 'https://a.example.test/admin', mode: 'read' } } })),
      /without a path/,
    );
  });

  it('refuses no environments and bad names', () => {
    assert.match(refusal(valid({ environments: {} })), /environments: must name at least one environment/);
    assert.match(
      refusal(valid({ environments: { 'bad name': { baseUrl: 'https://a.example.test', mode: 'read' } } })),
      /environments/,
    );
  });

  it('refuses wrong types', () => {
    assert.match(
      refusal(valid({ environments: { t: { baseUrl: 'https://a.example.test', mode: 'read', allowDelete: 'yes' } } })),
      /environments\.t\.allowDelete/,
    );
    assert.match(refusal(valid({ safety: { readOnly: 1 } })), /safety\.readOnly/);
  });

  it('accepts login settings, all optional', () => {
    const environment = (login: unknown) => ({ environments: { t: { baseUrl: 'https://a.example.test', mode: 'read', login } } });
    assert.equal(parseConfig(valid(), env).environments.training?.login, undefined);
    assert.deepEqual(parseConfig(valid(environment({})), env).environments.t?.login, {});
    assert.deepEqual(parseConfig(valid(environment({ provider: ' Fake IdP ' })), env).environments.t?.login, { provider: 'Fake IdP' });
    assert.deepEqual(
      parseConfig(valid(environment({ provider: 'Local', username: 'someone@fake.example.test' })), env).environments.t?.login,
      { provider: 'Local', username: 'someone@fake.example.test' },
    );
  });

  it('refuses empty or wrong login settings and unknown keys', () => {
    const environment = (login: unknown) => ({ environments: { t: { baseUrl: 'https://a.example.test', mode: 'read', login } } });
    assert.match(refusal(valid(environment({ provider: '' }))), /environments\.t\.login\.provider: must not be empty/);
    assert.match(refusal(valid(environment({ username: '   ' }))), /environments\.t\.login\.username: must not be empty/);
    assert.match(refusal(valid(environment({ provider: 3 }))), /environments\.t\.login\.provider/);
    assert.match(refusal(valid(environment({ providr: 'Local' }))), /environments\.t\.login: .*providr/);
    assert.match(refusal(valid(environment('Local'))), /environments\.t\.login/);
  });

  it('accepts every documented key', () => {
    const everything = {
      server: { host: '127.0.0.1', port: 3917 },
      auth: { bearerToken: 'x'.repeat(32) },
      chrome: { executablePath: 'C:\\chrome.exe', profileDir: 'C:\\profile', closeAfterLogin: true },
      audit: { dir: 'C:\\audit' },
      console: { changes: true, refusals: true, errors: true, reads: false, requests: true, sessions: true },
      safety: { readOnly: false },
      environments: {
        t: {
          baseUrl: 'https://a.example.test',
          gatewayUrl: null,
          mode: 'write',
          allowEvaluate: true,
          allowDelete: true,
          allowRevokingRuleDelete: true,
          allowBulkDelete: true,
          allowRevokingRulePublish: true,
          allowRetryActions: true,
          allowApproveBlocked: true,
          allowEnforce: true,
          allowDryRun: true,
          allowExportSecrets: true,
          allowUnmaskedSecrets: true,
          allowReadAutomation: true,
          allowWriteAutomation: true,
          allowReadDelegatedForms: true,
          allowWriteDelegatedForms: true,
          allowReadDynamicForms: true,
          allowWriteDynamicForms: true,
          allowReadSelfService: true,
          allowWriteSelfService: true,
          api: { key: 'fake-key', secret: 'fake-secret' },
          cache: { enabled: false, maxAgeMinutes: 10, background: true, idleWarmup: true, idleSeconds: 30, autoLogin: true },
          login: { provider: 'Local', username: 'someone@fake.example.test' },
          audit: { dir: 'C:/audit-t' },
          console: { changes: false, refusals: true, errors: true, reads: true },
        },
      },
    };
    assert.deepEqual(parseConfig(structuredClone(everything), env), everything);
  });

  it('refuses unknown keys everywhere and names them, not their values', () => {
    const environment = { baseUrl: 'https://a.example.test', mode: 'read' };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ enviroments: 'hidden' }, 'enviroments'],
      [{ server: { hostname: 'hidden' } }, 'server.hostname'],
      [{ auth: { bearerToken: 'x'.repeat(32), bearer: 'hidden' } }, 'auth.bearer'],
      [{ chrome: { closeafterLogin: 'hidden' } }, 'chrome.closeafterLogin'],
      [{ audit: { directory: 'hidden' } }, 'audit.directory'],
      [{ safety: { readonly: 'hidden' } }, 'safety.readonly'],
      [{ environments: { t: { ...environment, allowDelte: 'hidden' } } }, 'environments.t.allowDelte'],
      [{ environments: { t: { ...environment, api: { key: 'hidden', secret: 'hidden', user: 'hidden' } } } }, 'environments.t.api.user'],
      [{ environments: { t: { ...environment, login: { user: 'hidden' } } } }, 'environments.t.login.user'],
      [{ environments: { t: { ...environment, console: { session: true } } } }, 'environments.t.console.session'],
      [{ environments: { t: { ...environment, audit: { folder: 'hidden' } } } }, 'environments.t.audit.folder'],
    ];
    for (const [overrides, key] of cases) {
      const message = refusal(valid(overrides));
      assert.ok(message.includes(`unknown key "${key}"`), message);
      assert.doesNotMatch(message, /hidden/);
    }
    assert.match(refusal(valid({ environments: { t: { ...environment, allowExportSecrets: 'yes' } } })), /environments\.t\.allowExportSecrets/);
  });

  it('wants https for the public API, and both its key and secret; flags of areas are off', () => {
    const environment = (more: Record<string, unknown>) => valid({ environments: { t: { baseUrl: 'https://a.example.test', mode: 'read', ...more } } });
    assert.match(refusal(environment({ baseUrl: 'http://a.example.test', api: { key: 'hidden', secret: 'hidden' } })), /environments\.t\.baseUrl: must be https when api is set/);
    for (const api of [{ key: 'hidden' }, { key: 'hidden', secret: '' }, 'hidden']) {
      const message = refusal(environment({ api }));
      assert.match(message, /environments\.t\.api/);
      assert.doesNotMatch(message, /hidden/);
    }
    const config = parseConfig(environment({}), env).environments.t!;
    assert.deepEqual(Object.entries(config).filter(([key, value]) => /^allow(Read|Write)/.test(key) && value), []);
  });

  it('expands %VAR% and refuses unknown variables', () => {
    assert.equal(expandVars('%LOCALAPPDATA%\\x', 'f', env), 'C:\\Users\\someone\\AppData\\Local\\x');
    assert.equal(expandVars('%localappdata%\\x', 'f', env), 'C:\\Users\\someone\\AppData\\Local\\x');
    assert.throws(() => expandVars('%NOPE%\\x', 'audit.dir', env), /audit\.dir uses %NOPE%/);
  });

  it('says when the file is missing or not JSON', () => {
    const dir = tempDir();
    try {
      assert.throws(() => loadConfig(join(dir, 'config.json'), env), /Copy config\.example\.json to config\.json/);
      writeFileSync(join(dir, 'config.json'), '{ not json');
      assert.throws(() => loadConfig(join(dir, 'config.json'), env), /is not valid JSON/);
    } finally {
      removeDir(dir);
    }
  });
});

describe('config warnings', () => {
  const base = (cache: Record<string, unknown>, login?: Record<string, unknown>) =>
    parseConfig({
      auth: { bearerToken: 'x'.repeat(32) },
      environments: { t: { baseUrl: 'https://a.example.test', mode: 'read', cache, ...(login ? { login } : {}) } },
    });

  it('warns about autoLogin without login.password, or without anything that could log in', () => {
    const noPassword = configWarnings(base({ autoLogin: true, background: true }, { provider: 'Local', username: 'u' }));
    assert.equal(noPassword.length, 1);
    assert.match(noPassword[0]!, /'t'.*autoLogin.*login\.password/);
    assert.match(configWarnings(base({ autoLogin: true }, { provider: 'Local', username: 'u', password: 'p' }))[0]!, /neither cache\.background nor cache\.idleWarmup/);
    assert.match(configWarnings(base({ autoLogin: true, enabled: false, idleWarmup: true }, { provider: 'Local', username: 'u', password: 'p' }))[0]!, /cache\.enabled is false/);
  });

  it('has no warnings for a working or unused setting', () => {
    assert.deepEqual(configWarnings(base({ autoLogin: true, idleWarmup: true }, { provider: 'Local', username: 'u', password: 'p' })), []);
    assert.deepEqual(configWarnings(base({})), []);
  });
});
