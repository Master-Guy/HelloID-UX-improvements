// Safety: modes and flags per environment, the plan store (fingerprints, expiry, used once) and
// the lock that allows one write at a time per environment. Generic machinery: the tools of later
// phases use it.

import { createHash, randomUUID } from 'node:crypto';
import type { Area, Config, EnvironmentConfig, Mode } from './config.ts';

/** A call refused by a setting. Tool results say which setting refuses it. */
export class RefusedError extends Error {
  override name = 'RefusedError';
}

/**
 * What a tool needs:
 * - none: works in every mode and without an environment setting (session and browser tools)
 * - read / plan / write: the environment's mode must be at least this
 * - evaluate: allowEvaluate (whatever the mode)
 * - delete: mode write and allowDelete
 * - bulkDelete: mode write, allowDelete and allowBulkDelete (deleting several items in one plan)
 * - retryActions: mode write and allowRetryActions (retrying failed entitlement actions)
 * - approveBlocked: mode write and allowApproveBlocked (approving blocked entitlement actions)
 * - enforce: mode write and allowEnforce (a full enforcement run)
 * - dryRun: allowDryRun, whatever the mode (as evaluate: safety.readOnly does not switch it off). The
 *   dry-run tools run target system scripts with $actionContext.DryRun = $true; they refuse a script
 *   the DryRun check finds problems in.
 */
export type Access = 'none' | 'read' | 'plan' | 'write' | 'evaluate' | 'delete' | 'bulkDelete' | 'retryActions' | 'approveBlocked' | 'enforce' | 'dryRun';

/** The flag of config.json each write access of the entitlement actions needs (besides mode write). */
const ACCESS_FLAGS = {
  delete: 'allowDelete',
  bulkDelete: 'allowBulkDelete',
  retryActions: 'allowRetryActions',
  approveBlocked: 'allowApproveBlocked',
  enforce: 'allowEnforce',
} as const satisfies Partial<Record<Access, keyof EnvironmentConfig>>;

const MODE_RANK: Record<Mode, number> = { read: 0, plan: 1, write: 2 };

/** The mode that applies: safety.readOnly overrides every environment to "read". */
export function effectiveMode(config: Config, environment: EnvironmentConfig): Mode {
  return config.safety.readOnly ? 'read' : environment.mode;
}

/** The reason a call is refused, or undefined when it is allowed. */
export function refusalReason(config: Config, name: string, environment: EnvironmentConfig, access: Access): string | undefined {
  const mode = effectiveMode(config, environment);
  const modeSource = config.safety.readOnly
    ? `safety.readOnly is true in config.json (every environment is "read")`
    : `environments.${name}.mode is "${environment.mode}" in config.json`;
  const needMode = (needed: Mode) =>
    MODE_RANK[mode] >= MODE_RANK[needed]
      ? undefined
      : `Refused: this needs mode "${needed}" or higher for '${name}', but ${modeSource}.`;
  switch (access) {
    case 'none':
      return undefined;
    case 'read':
    case 'plan':
    case 'write':
      return needMode(access);
    case 'evaluate':
      return environment.allowEvaluate
        ? undefined
        : `Refused: environments.${name}.allowEvaluate is false in config.json.`;
    case 'dryRun':
      return environment.allowDryRun
        ? undefined
        : `Refused: environments.${name}.allowDryRun is false in config.json (a dry run runs the real target system script with DryRun on).`;
    case 'delete':
    case 'bulkDelete':
    case 'retryActions':
    case 'approveBlocked':
    case 'enforce': {
      const flag = ACCESS_FLAGS[access];
      const missing = (access === 'bulkDelete' ? (['allowDelete', 'allowBulkDelete'] as const) : ([flag] as const)).find((f) => !environment[f]);
      return needMode('write') ?? (missing ? `Refused: environments.${name}.${missing} is false in config.json.` : undefined);
    }
  }
}

/** Throws RefusedError when the call is not allowed. */
export function requireAccess(config: Config, name: string, environment: EnvironmentConfig, access: Access): void {
  const reason = refusalReason(config, name, environment, access);
  if (reason) throw new RefusedError(reason);
}

/**
 * Service Automation: the area's read flag, and for a write the area's write flag too (besides the
 * mode, see requireAccess).
 */
export function requireArea(name: string, environment: EnvironmentConfig, area: Area, access: 'read' | 'write'): void {
  const flags = access === 'write' ? ([`allowRead${area}`, `allowWrite${area}`] as const) : ([`allowRead${area}`] as const);
  for (const flag of flags) {
    if (!environment[flag]) throw new RefusedError(`Refused: environments.${name}.${flag} is false in config.json.`);
  }
}

/**
 * Publishing a business rule that takes entitlements away (entitlements removed, or persons out of
 * scope) with "revoke" needs allowRevokingRulePublish. Without it, only "unmanaged".
 */
export function requireRevokingRulePublish(name: string, environment: EnvironmentConfig): void {
  if (!environment.allowRevokingRulePublish) {
    throw new RefusedError(
      `Refused: publishing a business rule with removedEntitlements "revoke" needs environments.${name}.allowRevokingRulePublish ` +
        'set to true in config.json. Without it, use "unmanaged" (the entitlements stay, no longer managed by the rule).',
    );
  }
}

/** Deleting a published business rule with "revoke entitlements" needs allowRevokingRuleDelete. */
export function requireRevokingRuleDelete(name: string, environment: EnvironmentConfig): void {
  if (!environment.allowRevokingRuleDelete) {
    throw new RefusedError(
      `Refused: deleting a published business rule with "revoke entitlements" needs environments.${name}.allowRevokingRuleDelete ` +
        'set to true in config.json. Without it, use "mark entitlements as unmanaged".',
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Secrets

/** Names of values that are secrets (the same pattern as the userscript and Export-HelloID.ps1). */
export const SECRET_NAME = /secret|passw|pwd|token|api[-_]?key|private[-_]?key|certificate|credential/i;
/** What a masked secret looks like. */
export const SECRET_MASK = '***';

// Masking as the userscript's export does it with "include secrets" off (exportSecrets: false):
// the password fields of a configuration form, and any value whose name says it is a secret, are
// replaced by SECRET_MASK when they have a value. Ported from maskSecrets, listSecrets, maskValues,
// maskNotificationSystem and maskSourceSystem. Besides that, a secret entry (a variable: an object
// that says itself that its value is a secret) has its value masked, also in lists.

type Json = Record<string, unknown>;

export const isPlainObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isFilled = (value: unknown) => typeof value === 'string' && value !== '';

/** The keys of a secret entry that hold its value (resolvesTo: the value as the admin interface fills it in). */
export const ENTRY_VALUE = /^(?:value|realValue|resolvesTo)$/i;

/**
 * Whether an object says its value is a secret: `secret` is true (the name in any case), or, as the
 * admin interface has variables, bit 1 of `options` is set beside its value.
 */
export function isSecretEntry(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  let optionsBit = false;
  let hasValue = false;
  for (const [key, inner] of Object.entries(value)) {
    const name = key.toLowerCase();
    if (name === 'secret' && inner === true) return true;
    if (name === 'options' && Number.isInteger(inner) && ((inner as number) & 1) === 1) optionsBit = true;
    if (ENTRY_VALUE.test(key)) hasValue = true;
  }
  return optionsBit && hasValue;
}

/** Whether `key` is the value of a secret entry that has to be masked (empty values are not secrets). */
export const isSecretEntryValue = (entry: unknown, key: string, value: unknown): boolean =>
  value !== null && value !== undefined && value !== '' && ENTRY_VALUE.test(key) && isSecretEntry(entry);

/** Parts of a configuration that define something (scripts, forms): the names in them are not the names of values. */
const DEFINITIONS = /^(?:scripts|scriptConfigurationForm|formSchema|fieldGroup|templateOptions)$/i;
/** Names that only look like the name of a secret: a script, or a text about the value. */
const NOT_A_VALUE = /script|label|title|placeholder/i;

/** Whether a value in a list is a secret by its name (a definition, a script or a label is not). */
export const isSecretNameInList = (key: string): boolean => SECRET_NAME.test(key) && !NOT_A_VALUE.test(key);

/** A list with only texts in it. */
export const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string');

/** Whether the value of `key` is a list of texts that are secrets. */
const isSecretTextList = (key: string, value: unknown): value is string[] => isSecretNameInList(key) && isTextList(value);

/**
 * A value with its secrets masked, at any depth (the value itself when it has none). names: whether
 * values whose name says they are secrets count; secret entries always do.
 */
function maskDeep(value: unknown, names: boolean, inList: boolean): unknown {
  if (Array.isArray(value)) {
    const masked = value.map((item) => maskDeep(item, names, true));
    return masked.some((item, i) => item !== value[i]) ? masked : value;
  }
  if (!isPlainObject(value)) return value;
  const masked: Json = { ...value };
  let changed = false;
  for (const [key, inner] of Object.entries(value)) {
    let next: unknown;
    if (isSecretEntryValue(value, key, inner)) next = SECRET_MASK;
    else if (names && isSecretTextList(key, inner)) next = inner.map(() => SECRET_MASK);
    else if (names && isFilled(inner) && (inList ? isSecretNameInList(key) : SECRET_NAME.test(key))) next = SECRET_MASK;
    // (definitions in a list have no values)
    else next = maskDeep(inner, names && !(inList && DEFINITIONS.test(key)), inList);
    if (next === inner) continue;
    masked[key] = next;
    changed = true;
  }
  return changed ? masked : value;
}

/** An item of a list with its secrets masked: by name, and secret entries, at any depth. */
export const maskListItem = <T>(value: T): T => maskDeep(value, true, true) as T;

/** Whether a value that is exactly "***" is in `value` (see maskedPath). */
export const hasMask = (value: unknown): boolean => maskedPath(value) !== null;

/** A list in a file has a masked secret, but which item of HelloID's list it belongs to cannot be told. */
export class SecretMatchError extends Error {
  override name = 'SecretMatchError';
}

/** The keys with the ID of a list item (automationVariableGuid: a variable in the public API). */
const ENTRY_ID = /^(?:id|guid|automationVariableGuid)$/i;
const GUID = /^(?!0{8}-)[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

/** The IDs of a list item and its name. A GUID identifies it; a number does not (another item has it in another environment). */
function entryIdentity(entry: unknown): { ids: string[]; guids: string[]; name: string | null } {
  if (!isPlainObject(entry)) return { ids: [], guids: [], name: null };
  const ids = Object.keys(entry)
    .filter((key) => ENTRY_ID.test(key) && entry[key] !== null && entry[key] !== '')
    .map((key) => String(entry[key]).trim().toLowerCase());
  // (the fields of forms and the inputs of data sources have a key as their name)
  const named = ['name', 'key'].flatMap((own) => Object.keys(entry).filter((key) => key.toLowerCase() === own && isFilled(entry[key])))[0];
  return { ids, guids: ids.filter((id) => GUID.test(id)), name: named ? (entry[named] as string).trim() : null };
}

/**
 * For the items of a file's list: the item of HelloID's list (`current`) each one is, by GUID, or else
 * (another environment) by name, among the items that no other one of the file has by GUID. Never by
 * position. undefined: a new item, or it cannot be told.
 */
export function listItemMatcher(items: readonly unknown[], current: unknown): (item: unknown) => unknown {
  const here = (Array.isArray(current) ? current : []).filter(isPlainObject).map((entry) => ({ entry, ...entryIdentity(entry) }));
  const byGuid = (item: unknown): Json | undefined => {
    const { guids } = entryIdentity(item);
    const found = here.filter((h) => h.guids.some((id) => guids.includes(id)));
    return found.length === 1 ? found[0]!.entry : undefined;
  };
  return (item) => {
    const { ids, name } = entryIdentity(item);
    const found = byGuid(item);
    if (found || name === null) return found;
    const taken = new Set(items.map(byGuid));
    const named = here.filter((h) => h.name === name && !taken.has(h.entry));
    const same = items.filter((other) => entryIdentity(other).name === name && !byGuid(other));
    if (named.length <= 1 && same.length <= 1) return named[0]?.entry;
    // Several with the name: the one that also has the (numeric) ID
    const both = named.filter((h) => h.ids.some((id) => ids.includes(id)));
    return both.length === 1 ? both[0]!.entry : undefined;
  };
}

/** How restoreMasked handles what HelloID does not have. */
export interface RestoreOptions {
  /** What it is for is made new: the secrets are empty. Default: there is nothing in HelloID (current). */
  isNew?: boolean;
  /** The names of the secrets of a new one that are empty are added to it. */
  emptied?: string[];
  /** The value of a missing secret. */
  empty?: unknown;
}

/**
 * A value of a file with every "***" in it, whatever tool wrote it and wherever it is, as it is in
 * `current` (restoreValues in the userscript). List items are matched by listItemMatcher; a list of
 * texts is restored as a whole. Throws SecretMatchError for a secret in a list of something that is
 * in HelloID, when its item cannot be found there: it is never emptied.
 */
export function restoreMasked<T>(value: T, current: unknown, options: RestoreOptions = {}): T {
  const { isNew = current === null || current === undefined, emptied = [], empty = '' } = options;
  const refuse = (label: string, why: string) =>
    new SecretMatchError(`a secret that the file left out ("${SECRET_MASK}") in the list "${label || 'values'}" ${why}`);
  const lost = "is of an entry that can't be found here by its ID or a unique name; importing it would empty the secret";
  const missing = (label: string, instead: unknown) => {
    if (isNew) emptied.push(label);
    return instead;
  };
  const restored = (inner: unknown, here: unknown, label: string): unknown => {
    if (inner === SECRET_MASK) return here ?? missing(label, empty);
    if (Array.isArray(inner)) return restoredList(inner, here, label);
    if (!isPlainObject(inner)) return inner;
    return Object.fromEntries(
      Object.entries(inner).map(([key, part]) => [
        key,
        restored(part, isPlainObject(here) && Object.hasOwn(here, key) ? here[key] : undefined, label ? `${label}.${key}` : key),
      ]),
    );
  };
  const restoredList = (list: unknown[], here: unknown, label: string): unknown => {
    if (list.includes(SECRET_MASK)) {
      if (!list.every((item) => item === SECRET_MASK)) throw refuse(label, "is among other values, so which one it is can't be told");
      if (Array.isArray(here)) return here;
      if (!isNew) throw refuse(label, 'is not here; importing it would empty the secret');
      return missing(label, []);
    }
    const match = listItemMatcher(list, here);
    return list.map((item) => {
      if (!hasMask(item)) return item;
      const found = match(item);
      if (found === undefined && !isNew) throw refuse(label, lost);
      return restored(item, found, label);
    });
  };
  return restored(value, current, '') as T;
}

/** For what is made new: which of these values the file has no secret for, as a note ('' for none). */
export function secretsNote(values: unknown[]): string {
  const emptied: string[] = [];
  for (const value of values) restoreMasked(value, null, { isNew: true, emptied });
  return emptied.length ? emptiedNote(emptied) : '';
}
export const emptiedNote = (emptied: string[]): string => `empty, as the file has no secrets: ${[...new Set(emptied)].join(', ')}`;

/** Parts that only describe a value: a "***" there is a text. */
const TEXT_ONLY = /^(?:templateOptions|label|title|placeholder|description)$/i;

/** The path of a value that is exactly "***" in what is sent to HelloID, or null. Looks in JSON in texts too. */
export function maskedPath(value: unknown, path = ''): string | null {
  if (value === SECRET_MASK) return path || '(the whole body)';
  if (typeof value === 'string' && value.includes(`"${SECRET_MASK}"`)) {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === 'object' ? maskedPath(parsed, path) : null;
    } catch {
      return null;
    }
  }
  const inside: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((item, i) => [`${path}[${i}]`, item])
    : isPlainObject(value)
      ? Object.entries(value).filter(([key]) => !TEXT_ONLY.test(key)).map(([key, inner]) => [path ? `${path}.${key}` : key, inner])
      : [];
  for (const [at, inner] of inside) {
    const found = maskedPath(inner, at);
    if (found !== null) return found;
  }
  return null;
}

/** The last check of what is sent to HelloID: a masked secret is never written. */
export function refuseMasked(body: unknown, what: string): void {
  const path = maskedPath(body);
  if (path !== null) throw new RefusedError(`Refused: ${what} would write "${SECRET_MASK}" (a masked secret) as the value of ${path}. Nothing was sent.`);
}

interface FormField {
  key?: unknown;
  templateOptions?: { type?: unknown };
}
const asFields = (fields: unknown): FormField[] => (Array.isArray(fields) ? fields.filter(isPlainObject) : []) as FormField[];

/** The names of the secret values in a target system's scriptConfiguration (password fields, secret names). */
function scriptSecretKeys(configuration: Json): string[] {
  const values = configuration.scriptConfiguration;
  if (!isPlainObject(values)) return [];
  const form = isPlainObject(configuration.scriptConfigurationForm) ? configuration.scriptConfigurationForm : {};
  const passwordKeys = new Set(asFields(form.fields).filter((f) => f.templateOptions?.type === 'password').map((f) => f.key));
  return Object.keys(values).filter((key) => passwordKeys.has(key) || SECRET_NAME.test(key));
}

/**
 * Built-in types (e.g. Azure AD) have their settings in the configuration itself or in a group in it:
 * the texts (or empty values) whose name says they are secrets, as [group, key] (group null: the
 * configuration itself).
 */
export function settingSecretKeys(configuration: Json): Array<[string | null, string]> {
  const secretsOf = (values: Json) =>
    Object.keys(values).filter((key) => SECRET_NAME.test(key) && (values[key] === null || typeof values[key] === 'string'));
  return [
    ...secretsOf(configuration).map((key): [null, string] => [null, key]),
    ...Object.keys(configuration)
      .filter((group) => group !== 'scriptConfiguration' && isPlainObject(configuration[group]))
      .flatMap((group) => secretsOf(configuration[group] as Json).map((key): [string, string] => [group, key])),
  ];
}

/** The groups of a configuration that describe something: the names in them are not the names of values. */
const METADATA_GROUP = /script|form|mapping|permission|resource|threshold|correlation|migration|metadata/i;

/**
 * A target system configuration with its secrets masked: the settings, the script configuration, and
 * deeper and in lists in the parts that have values. In what describes something (METADATA_GROUP) only
 * secret entries count.
 */
export function maskTargetConfiguration<T>(configuration: T): T {
  if (!isPlainObject(configuration)) return configuration;
  const masked: Json = Object.fromEntries(
    Object.entries(configuration).map(([key, value]) => {
      if (isSecretEntryValue(configuration, key, value)) return [key, SECRET_MASK];
      const names = key === 'scriptConfiguration' || !METADATA_GROUP.test(key);
      if (names && isSecretTextList(key, value)) return [key, value.map(() => SECRET_MASK)];
      return [key, maskDeep(value, names, false)];
    }),
  );
  for (const [group, key] of settingSecretKeys(configuration)) {
    if (group) {
      const values = masked[group] as Json;
      if (!isFilled(values[key])) continue;
      masked[group] = { ...values, [key]: SECRET_MASK };
    } else if (isFilled(masked[key])) {
      masked[key] = SECRET_MASK;
    }
  }
  const keys = scriptSecretKeys(configuration);
  if (keys.length) {
    const script: Json = { ...(masked.scriptConfiguration as Json) };
    for (const key of keys) if (isFilled(script[key])) script[key] = SECRET_MASK;
    masked.scriptConfiguration = script;
  }
  return masked as T;
}

/** Which values of a target system configuration are secrets, and whether HelloID returned one. */
export function listTargetSecrets(configuration: unknown): Array<{ key: string; hasValue: boolean }> {
  if (!isPlainObject(configuration)) return [];
  const script = configuration.scriptConfiguration as Json;
  return [
    ...settingSecretKeys(configuration).map(([group, key]) =>
      group
        ? { key: `${group}.${key}`, hasValue: isFilled((configuration[group] as Json)[key]) }
        : { key, hasValue: isFilled(configuration[key]) },
    ),
    ...scriptSecretKeys(configuration).map((key) => ({ key, hasValue: isFilled(script[key]) })),
  ];
}

const getIn = (value: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, k) => (isPlainObject(o) ? o[k] : undefined), value);
function setIn(value: Json, path: string, replacement: unknown): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  const parent = keys.reduce<unknown>((o, k) => (isPlainObject(o) ? o[k] : undefined), value);
  if (isPlainObject(parent) && last in parent) parent[last] = replacement;
}

/**
 * The values of a form (data) with its secrets masked: the password fields of the form, secret names
 * and secret entries, also in lists.
 */
export function maskFormValues<T>(values: T, fields: unknown): T {
  if (!isPlainObject(values)) return values;
  const copy = structuredClone(maskDeep(values, true, false)) as Json;
  for (const field of asFields(fields)) {
    if (field.templateOptions?.type !== 'password' || typeof field.key !== 'string' || !field.key) continue;
    if (isFilled(getIn(copy, field.key))) setIn(copy, field.key, SECRET_MASK);
  }
  return copy as T;
}

/** A notification system with the secrets of its configuration masked. */
export function maskNotificationSystem<T>(system: T): T {
  if (!isPlainObject(system)) return system;
  const config = system.systemConfiguration;
  if (!isPlainObject(config)) return system;
  return { ...system, systemConfiguration: { ...config, data: maskFormValues(config.data, config.fields) } } as T;
}

const parseJsonText = (text: unknown, fallback: unknown): unknown => {
  try {
    return typeof text === 'string' && text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};

/** A source system with the secrets of its configuration (JSON in a text, with its form) masked. */
export function maskSourceSystem<T>(system: T): T {
  if (!isPlainObject(system)) return system;
  const values = parseJsonText(system.scriptConfiguration, null);
  if (!isPlainObject(values)) return system;
  const form = parseJsonText(system.scriptConfigurationForm, []);
  return { ...system, scriptConfiguration: JSON.stringify(maskFormValues(values, Array.isArray(form) ? form : [])) } as T;
}

// ---------------------------------------------------------------------------------------------
// Fingerprints

/** JSON with the keys of every object sorted, so equal data gives equal text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      return Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return inner;
  });
}

/** A hash of an item as read from HelloID. */
export function fingerprint(item: unknown): string {
  return createHash('sha256').update(canonicalJson(item ?? null), 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Plans

export const PLAN_TTL_MS = 30 * 60 * 1000;

export interface Plan<T = unknown> {
  id: string;
  environment: string;
  /** The MCP session of the caller that made the plan. */
  sessionId: string | undefined;
  /** What the plan is for, e.g. "import" or "delete". */
  kind: string;
  /** Fingerprint per item the plan touches (key: an item key of the plan's choosing). */
  fingerprints: Record<string, string>;
  /** What the apply step needs. */
  data: T;
  createdAt: number;
  expiresAt: number;
  applied: boolean;
}

export interface NewPlan<T> {
  environment: string;
  sessionId: string | undefined;
  kind: string;
  /** The items as read from HelloID, per key; stored as fingerprints. */
  items: Record<string, unknown>;
  data: T;
}

/** Plans in memory: made by plan tools, used at most once by apply tools. */
export class PlanStore {
  private readonly plans = new Map<string, Plan>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: { now?: () => number; ttlMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? PLAN_TTL_MS;
  }

  create<T>(plan: NewPlan<T>): Plan<T> {
    this.prune();
    const createdAt = this.now();
    const stored: Plan<T> = {
      id: randomUUID(),
      environment: plan.environment,
      sessionId: plan.sessionId,
      kind: plan.kind,
      fingerprints: Object.fromEntries(Object.entries(plan.items).map(([key, item]) => [key, fingerprint(item)])),
      data: plan.data,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      applied: false,
    };
    this.plans.set(stored.id, stored);
    return stored;
  }

  /** Expired plans are removed (applied ones too: they can never be used again). */
  private prune(): void {
    const now = this.now();
    for (const [id, plan] of this.plans) if (plan.expiresAt <= now) this.plans.delete(id);
  }

  /**
   * The plan for an apply step. Throws RefusedError when it does not exist, has expired, was
   * applied already, belongs to another environment or kind, or was made in another MCP session.
   */
  get<T = unknown>(id: string, expect: { environment: string; sessionId: string | undefined; kind: string }): Plan<T> {
    const plan = this.plans.get(id);
    if (!plan) throw new RefusedError(`Refused: there is no plan '${id}' (plans live 30 minutes and are lost on a restart). Plan again.`);
    if (plan.expiresAt <= this.now()) {
      this.plans.delete(id);
      throw new RefusedError(`Refused: plan '${id}' has expired (plans live 30 minutes). Plan again.`);
    }
    if (plan.applied) throw new RefusedError(`Refused: plan '${id}' was applied already; a plan is applied at most once.`);
    if (plan.environment !== expect.environment) {
      throw new RefusedError(`Refused: plan '${id}' is for environment '${plan.environment}', not '${expect.environment}'.`);
    }
    if (plan.kind !== expect.kind) throw new RefusedError(`Refused: plan '${id}' is a ${plan.kind} plan, not a ${expect.kind} plan.`);
    if (plan.sessionId !== expect.sessionId) throw new RefusedError(`Refused: plan '${id}' was made in another MCP session. Plan again.`);
    return plan as Plan<T>;
  }

  /**
   * Compares the items as read again from HelloID with the plan's fingerprints. Throws RefusedError
   * (and drops the plan) when any item changed, appeared or went away.
   */
  verify(plan: Plan, currentItems: Record<string, unknown>): void {
    const changed: string[] = [];
    const keys = new Set([...Object.keys(plan.fingerprints), ...Object.keys(currentItems)]);
    for (const key of keys) {
      const before = plan.fingerprints[key];
      const now = key in currentItems ? fingerprint(currentItems[key]) : undefined;
      if (before !== now) changed.push(key);
    }
    if (changed.length > 0) {
      this.plans.delete(plan.id);
      throw new RefusedError(`Refused: HelloID changed since the plan (${changed.join(', ')}); plan again.`);
    }
  }

  /** Marks a plan as applied; call this before running it, so it can never run twice. */
  markApplied(plan: Plan): void {
    const stored = this.plans.get(plan.id);
    if (!stored || stored.applied) throw new RefusedError(`Refused: plan '${plan.id}' was applied already; a plan is applied at most once.`);
    stored.applied = true;
  }
}

// ---------------------------------------------------------------------------------------------
// Locks

/** One write at a time per environment: apply and delete run inside run(); others wait their turn. */
export class EnvironmentLocks {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(environment: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(environment) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(environment, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.tails.get(environment) === tail) this.tails.delete(environment);
    }
  }

  /** Whether a write is running (or waiting) for the environment. */
  isBusy(environment: string): boolean {
    return this.tails.has(environment);
  }
}
