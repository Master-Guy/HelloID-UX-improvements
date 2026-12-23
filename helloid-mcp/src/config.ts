// config.json: loaded and validated at start. The server refuses to start on an invalid config and
// says which field is wrong. Unknown keys are refused (z.strictObject everywhere), so a mistyped flag
// is never silently ignored.

import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('../config.json', import.meta.url));

export const DEFAULT_CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
export const DEFAULT_PROFILE_DIR = '%LOCALAPPDATA%\\helloid-mcp\\chrome-profile';
export const DEFAULT_AUDIT_DIR = '%LOCALAPPDATA%\\helloid-mcp\\audit';
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 3917;

export const MODES = ['read', 'plan', 'write'] as const;
export type Mode = (typeof MODES)[number];

/** 127.0.0.0/8, ::1 and "localhost". */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === 'localhost') return true;
  if (isIP(bare) === 4) return bare.split('.')[0] === '127';
  if (isIP(bare) === 6) return bare === '::1' || bare === '0:0:0:0:0:0:0:1';
  return false;
}

/** The origin of an http(s) URL (scheme, host and port), without a trailing slash. */
function originOf(value: string): string {
  return new URL(value).origin;
}

const httpUrl = z
  .string()
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' || url.protocol === 'http:';
    } catch {
      return false;
    }
  }, 'must be an http(s) URL, e.g. https://example.helloid.com')
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.pathname === '/' || url.pathname === '') && !url.search && !url.hash;
    } catch {
      return true;
    }
  }, 'must be the address of the host only, without a path, e.g. https://example.helloid.com')
  .transform(originOf);

const nonEmpty = z.string().trim().min(1, 'must not be empty');

/** The areas of Service Automation, each with allowRead<Area> and allowWrite<Area>. */
export const AREAS = ['Automation', 'DelegatedForms', 'DynamicForms', 'SelfService'] as const;
export type Area = (typeof AREAS)[number];

/** The credentials of the public API: only ever sent to baseUrl. */
const apiSchema = z.strictObject({
  key: nonEmpty,
  secret: nonEmpty,
});

/**
 * How the login starts: the identity provider to open directly, and a username to pass on. With a
 * password the server logs in itself over HTTP, without Chrome (local and directory accounts only;
 * not Microsoft accounts or MFA). The password is best given as %VARIABLE% (an environment variable).
 */
const loginSchema = z
  .strictObject({
    provider: nonEmpty.optional(),
    providerGuid: z
      .string()
      .trim()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'must be a GUID (the InIDPGUID of the identity provider)')
      .optional(),
    username: nonEmpty.optional(),
    password: nonEmpty.optional(),
  })
  .refine((login) => login.password === undefined || login.username !== undefined, {
    message: 'login.password needs login.username',
    path: ['username'],
  });

/** A password of exactly "%NAME%" is that environment variable; any other value is the password itself. */
export function expandPassword(value: string, field: string, env: NodeJS.ProcessEnv = process.env): string {
  return /^%[^%]+%$/.test(value) ? expandVars(value, field, env) : value;
}

export const DEFAULT_CACHE = { enabled: true, maxAgeMinutes: 30, background: false, idleWarmup: false, idleSeconds: 60, autoLogin: false };

const cacheSchema = z
  .strictObject({
    /** Keep the lists; false reads them at every call. */
    enabled: z.boolean().default(true),
    /** A kept list is used until it is this old. */
    maxAgeMinutes: z.number().int().min(1).max(1440).default(30),
    /** Read the kept list again in the background, from half the maximum age. */
    background: z.boolean().default(false),
    /** After idleSeconds without a tool call, read the list when none is kept yet (read only), to fill the cache. */
    idleWarmup: z.boolean().default(false),
    idleSeconds: z.number().int().min(10).max(3600).default(60),
    /** Let the background refresh and the idle warm-up log in (login.password only) when the session is gone. Default: they only work while there is a session. */
    autoLogin: z.boolean().default(false),
  })
  .default(DEFAULT_CACHE);

const environmentSchema = z.strictObject({
  baseUrl: httpUrl,
  gatewayUrl: httpUrl.nullable().default(null),
  mode: z.enum(MODES),
  allowEvaluate: z.boolean().default(true),
  allowDelete: z.boolean().default(false),
  allowRevokingRuleDelete: z.boolean().default(false),
  allowBulkDelete: z.boolean().default(false),
  allowRevokingRulePublish: z.boolean().default(false),
  allowRetryActions: z.boolean().default(false),
  allowApproveBlocked: z.boolean().default(false),
  allowEnforce: z.boolean().default(false),
  allowDryRun: z.boolean().default(false),
  /** Reserved: plain-text secrets in an export written to a local file. No tool uses it yet. */
  allowExportSecrets: z.boolean().default(false),
  allowUnmaskedSecrets: z.boolean().default(false),
  allowReadAutomation: z.boolean().default(false),
  allowWriteAutomation: z.boolean().default(false),
  allowReadDelegatedForms: z.boolean().default(false),
  allowWriteDelegatedForms: z.boolean().default(false),
  allowReadDynamicForms: z.boolean().default(false),
  allowWriteDynamicForms: z.boolean().default(false),
  allowReadSelfService: z.boolean().default(false),
  allowWriteSelfService: z.boolean().default(false),
  api: apiSchema.optional(),
  login: loginSchema.optional(),
  /** Big lists of this environment (the entitlements) kept in memory; a tool's live input reads them again. */
  cache: cacheSchema,
  /** This environment's audit folder, instead of audit.dir. */
  audit: z.strictObject({ dir: z.string().min(1) }).optional(),
  /** This environment's console settings, over those of console. */
  console: z
    .strictObject({ changes: z.boolean(), refusals: z.boolean(), errors: z.boolean(), reads: z.boolean(), requests: z.boolean() })
    .partial()
    .optional(),
}).refine((environment) => !environment.api || environment.baseUrl.startsWith('https:'), { path: ['baseUrl'], message: 'must be https when api is set' });

const configSchema = z.strictObject({
  server: z
    .strictObject({
      host: z
        .string()
        .default(DEFAULT_HOST)
        .refine(isLoopbackHost, 'must be a loopback address (127.0.0.1, ::1 or localhost) in this version'),
      port: z.number().int().min(1).max(65535).default(DEFAULT_PORT),
    })
    .default({ host: DEFAULT_HOST, port: DEFAULT_PORT }),
  auth: z.strictObject({
    bearerToken: z.string().min(32, 'must be at least 32 characters'),
  }),
  chrome: z
    .strictObject({
      executablePath: z.string().min(1).default(DEFAULT_CHROME_PATH),
      profileDir: z.string().min(1).default(DEFAULT_PROFILE_DIR),
      /** Close Chrome after a successful login (the sessions stay in memory; a later login opens it again). */
      closeAfterLogin: z.boolean().default(true),
    })
    .default({ executablePath: DEFAULT_CHROME_PATH, profileDir: DEFAULT_PROFILE_DIR, closeAfterLogin: true }),
  audit: z
    .strictObject({
      dir: z.string().min(1).default(DEFAULT_AUDIT_DIR),
    })
    .default({ dir: DEFAULT_AUDIT_DIR }),
  /** What the server writes to its console (stderr), one short line per item; never a secret. */
  console: z
    .strictObject({
      /** Tool calls that changed HelloID (apply, delete, ...): the outcome and the items changed. */
      changes: z.boolean().default(true),
      /** Tool calls that were refused (mode, flags, safety checks), with the reason. */
      refusals: z.boolean().default(true),
      /** Tool calls that failed. */
      errors: z.boolean().default(true),
      /** Tool calls that only read or plan, with their summary. */
      reads: z.boolean().default(false),
      /** Every HelloID request of the plan, edit, copy, import and apply tools, with its duration and status. */
      requests: z.boolean().default(true),
      /** MCP sessions that start and close. */
      sessions: z.boolean().default(true),
    })
    .default({ changes: true, refusals: true, errors: true, reads: false, requests: true, sessions: true }),
  safety: z
    .strictObject({
      readOnly: z.boolean().default(false),
    })
    .default({ readOnly: false }),
  environments: z
    .record(
      z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'environment names may only contain letters, digits, - and _'),
      environmentSchema,
    )
    .refine((value) => Object.keys(value).length > 0, 'must name at least one environment'),
});

export type EnvironmentConfig = z.infer<typeof environmentSchema>;
export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** %VAR% replaced by the environment variable; an unknown variable is an error. */
export function expandVars(value: string, field: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/%([^%]+)%/g, (_match, name: string) => {
    const found = env[name] ?? Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    if (found === undefined) throw new ConfigError(`config.json: ${field} uses %${name}%, which is not set`);
    return found;
  });
}

/** Validates a parsed config.json. Throws ConfigError naming the wrong field(s). */
export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const path = issue.path.map(String).join('.');
      if (issue.code === 'unrecognized_keys') {
        const keys = issue.keys.map((key) => `"${path ? `${path}.` : ''}${key}"`).join(', ');
        return `  ${path || '(root)'}: unknown key ${keys} (mistyped, or not a setting of this version)`;
      }
      return `  ${path || '(root)'}: ${issue.message}`;
    });
    throw new ConfigError(`config.json is not valid:\n${lines.join('\n')}`);
  }
  const config = result.data;
  config.chrome.executablePath = expandVars(config.chrome.executablePath, 'chrome.executablePath', env);
  config.chrome.profileDir = expandVars(config.chrome.profileDir, 'chrome.profileDir', env);
  config.audit.dir = expandVars(config.audit.dir, 'audit.dir', env);
  for (const [name, environment] of Object.entries(config.environments)) {
    if (environment.audit) environment.audit.dir = expandVars(environment.audit.dir, `environments.${name}.audit.dir`, env);
    if (environment.login?.password) environment.login.password = expandPassword(environment.login.password, `environments.${name}.login.password`, env);
  }
  return config;
}

/** Settings that are valid but do nothing, for the console at startup and after a reload. */
export function configWarnings(config: Config): string[] {
  const warnings: string[] = [];
  for (const [name, environment] of Object.entries(config.environments)) {
    const { cache } = environment;
    if (!cache.autoLogin) continue;
    if (!environment.login?.password) {
      warnings.push(`environment '${name}': cache.autoLogin is true but login.password is not set, so the background refresh and the idle warm-up never log in (they only work while there is a session).`);
    }
    if (!cache.enabled) warnings.push(`environment '${name}': cache.autoLogin is true but cache.enabled is false, so nothing is kept or read in the background.`);
    else if (!cache.background && !cache.idleWarmup) warnings.push(`environment '${name}': cache.autoLogin is true but neither cache.background nor cache.idleWarmup is, so nothing logs in.`);
  }
  return warnings;
}

/** Reads and validates config.json. */
export function loadConfig(path: string = DEFAULT_CONFIG_PATH, env: NodeJS.ProcessEnv = process.env): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ConfigError(
      `Cannot read ${path} (${(error as NodeJS.ErrnoException).code ?? 'error'}). ` +
        'Copy config.example.json to config.json and fill it in.',
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(raw, env);
}
