// Secrets in Service Automation items: what safety.ts masks, variables with a secret name, and
// secret literals in scripts (free text: found by a scan that can miss some).

import { canonicalJson, ENTRY_VALUE, hasMask, isPlainObject, listItemMatcher, maskListItem, restoreMasked, SECRET_MASK, SECRET_NAME, SecretMatchError } from '../safety.ts';

type Any = any;

/** Keys that hold a script. */
const SCRIPT_KEY = /^(?:script|powerShellScript)$/i;
/** The variable of a task that holds its script. */
export const TASK_SCRIPT = 'powerShellScript';

const isScript = (parent: Any, key: string) => SCRIPT_KEY.test(key) || (/^value$/i.test(key) && parent?.name === TASK_SCRIPT);

/** A variable (a name and a value) whose name says it is a secret. */
const isSecretVariable = (value: Any) =>
  isPlainObject(value) && typeof value.name === 'string' && SECRET_NAME.test(value.name) && 'value' in value && typeof value.value !== 'object';

/** The fixed input of a data source, or the default of a password field: secrets by the key or type beside them. */
const isSecretInput = (parent: Any, key: string) =>
  (key === 'predefinedValue' && typeof parent?.key === 'string' && SECRET_NAME.test(parent.key)) ||
  (key === 'defaultValue' && (parent?.type === 'password' || parent?.templateOptions?.type === 'password'));

/**
 * A name that says it is a secret ($password, -Token, "apiKey"), then = or : or a space, and a quoted text, all on one
 * line: spaces and tabs only, so a name at the end of one line never takes a text on the next.
 */
const ASSIGNMENT = new RegExp(
  '((?:\\$(?:\\w+:)?|[-."\'])?\\b[\\w-]*(?:secret|passw|pwd|token|api[-_]?key|private[-_]?key|credential)[\\w-]*["\']?' +
    '(?:[ \\t]*[=:][ \\t]*|[ \\t]+)(?:\\[[\\w.]+\\][ \\t]*)?(?:ConvertTo-SecureString[ \\t]+(?:-String[ \\t]+)?)?)' +
    '(?:"((?:[^"\\r\\n\\x60]|\\x60.|"")*)"|\'((?:[^\'\\r\\n]|\'\')*)\')',
  'gi',
);
const SECURE_STRING = /(ConvertTo-SecureString[ \t]+(?:-String[ \t]+)?)(?:"([^"\r\n]*)"|'([^'\r\n]*)')/gi;
const AUTHORIZATION = /((?:Basic|Bearer)\s+)([A-Za-z0-9+/=_.-]{16,}|\*{3})/g;

interface Literal {
  start: number;
  end: number;
  /** What is before it, to find the same one in another version of the script. */
  prefix: string;
  text: string;
  /** The value of a Basic or Bearer authorization. */
  authorization: boolean;
}

/** A URL with no user or password in it (https://user:pass@host) and no secret in its query (?api_key=, &sig=). */
const isPlainUrl = (text: string) =>
  /^https?:\/\/[^\s@]*$/i.test(text) && !/[?&#;][\w-]*(?:secret|passw|pwd|token|key|sig|signature|code|credential)[\w-]*=/i.test(text);

/** Texts that are no secret: empty, only a variable, a placeholder of HelloID, or a URL without credentials. */
const isPlain = (text: string) =>
  text.trim() === '' || /^\$[\w:.()[\]{}$]+$/.test(text) || /^\{\{.*\}\}$/.test(text) || isPlainUrl(text);

/** The secret literals of a script. */
function literals(script: string): Literal[] {
  const found: Literal[] = [];
  const add = (index: number, prefix: string, text: string, quote: number, authorization = false) => {
    const start = index + prefix.length + quote;
    const end = start + text.length;
    if (isPlain(text) || found.some((l) => start < l.end && end > l.start)) return;
    found.push({ start, end, prefix: prefix.replace(/\s+/g, '').toLowerCase(), text, authorization });
  };
  for (const m of script.matchAll(ASSIGNMENT)) add(m.index, m[1]!, m[2] ?? m[3] ?? '', 1);
  for (const m of script.matchAll(SECURE_STRING)) add(m.index, m[1]!, m[2] ?? m[3] ?? '', 1);
  for (const m of script.matchAll(AUTHORIZATION)) add(m.index, m[1]!, m[2]!, 0, true);
  return found.sort((a, b) => a.start - b.start);
}

/** A script with the texts of these literals replaced. */
function replaceLiterals(script: string, found: Literal[], textOf: (literal: Literal) => string): string {
  let out = '';
  let at = 0;
  for (const literal of found) {
    out += script.slice(at, literal.start) + textOf(literal);
    at = literal.end;
  }
  return out + script.slice(at);
}

/** A script with its secret literals masked. */
export const maskScript = (script: string): string => replaceLiterals(script, literals(script), () => SECRET_MASK);

/** A script of a file with its masked literals as the script has them now. Throws SecretMatchError when that cannot be told. */
export function restoreScript(script: string, current: unknown): string {
  const masked = literals(script).filter((l) => l.text === SECRET_MASK);
  if (!masked.length) return script;
  if (typeof current === 'string' && maskScript(current) === script) return current;
  const here = typeof current === 'string' ? literals(current) : [];
  return replaceLiterals(script, masked, (literal) => {
    const texts = new Set(here.filter((h) => h.prefix === literal.prefix).map((h) => h.text));
    if (texts.size !== 1) {
      throw new SecretMatchError(
        `The script has a masked literal ("${SECRET_MASK}") that the script in HelloID does not have exactly once: ` +
          'give the script without masked literals, or use a secret variable.',
      );
    }
    return [...texts][0]!;
  });
}

/** Every script in a value, by its path. */
export function scriptsIn(value: unknown, path = ''): Array<{ path: string; script: string }> {
  if (Array.isArray(value)) return value.flatMap((item, i) => scriptsIn(item, `${path}[${(item as Any)?.name ?? i}]`));
  if (!isPlainObject(value)) return [];
  return Object.entries(value).flatMap(([key, inner]) => {
    const at = path ? `${path}.${key}` : key;
    if (typeof inner !== 'string') return scriptsIn(inner, at);
    return isScript(value, key) ? [{ path: at, script: inner }] : [];
  });
}

const linesOf = (script: string) => [...new Set(literals(script).map((l) => script.slice(0, l.start).split('\n').length))];

/** Scripts with secret literals, as an export file reports them: where and which lines. */
export const possibleSecrets = (item: unknown): Array<{ field: string; lines: number[] }> =>
  scriptsIn(item).flatMap(({ path, script }) => {
    const lines = linesOf(script);
    return lines.length ? [{ field: path, lines }] : [];
  });

/** Warnings about the scripts of an item that have secret literals (the lines, never the values). */
export const scriptWarnings = (item: unknown): string[] =>
  possibleSecrets(item).map(({ field, lines }) => `${field}: a secret in plain text on line ${lines.join(', ')} (masked here; use a secret variable instead).`);

function maskMore(value: unknown, script: (text: string) => string = maskScript): unknown {
  if (Array.isArray(value)) return value.map((inner) => maskMore(inner, script));
  if (!isPlainObject(value)) return value;
  const secretVariable = isSecretVariable(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => {
      if (((secretVariable && ENTRY_VALUE.test(key)) || isSecretInput(value, key)) && inner !== null && inner !== '') return [key, SECRET_MASK];
      return [key, typeof inner === 'string' && isScript(value, key) ? script(inner) : maskMore(inner, script)];
    }),
  );
}

/** An item with every secret masked. */
export const maskItem = <T>(item: T): T => maskMore(maskListItem(item)) as T;

/** Every text in a value. */
const textsIn = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(textsIn) : isPlainObject(value) ? Object.values(value).flatMap(textsIn) : typeof value === 'number' ? [String(value)] : [];

/** The texts of an item that are masked whole (not the literals in its scripts). */
function maskedTexts(value: unknown, masked: unknown): string[] {
  if (masked === SECRET_MASK) return textsIn(value);
  if (Array.isArray(value) && Array.isArray(masked)) return value.flatMap((inner, i) => maskedTexts(inner, masked[i]));
  return isPlainObject(value) && isPlainObject(masked) ? Object.entries(value).flatMap(([key, inner]) => maskedTexts(inner, masked[key])) : [];
}

/** The number of secret values of an item: what is masked whole, and the literals in its scripts. */
export const secretCount = (item: unknown): number =>
  secretsOf(item).length + scriptsIn(item).reduce((n, { script }) => n + literals(script).length, 0);

/** Whether one of the server's own credentials (`hidden`, at least 8 characters) is in a text of an item. */
export function hasCredential(item: unknown, hidden: readonly string[]): boolean {
  const never = hidden.filter((text) => text.length >= 8);
  const look = (value: unknown): boolean => {
    if (typeof value === 'string') return never.some((credential) => value.includes(credential));
    if (Array.isArray(value)) return value.some(look);
    return isPlainObject(value) && Object.entries(value).some(([key, inner]) => never.some((credential) => key.includes(credential)) || look(inner));
  };
  return look(item);
}

/** Which values of an item are masked whole (for its export file). */
export function secretsOf(item: unknown): Array<{ key: string; hasValue: true }> {
  const found: Array<{ key: string; hasValue: true }> = [];
  const walk = (value: unknown, masked: unknown, path: string): void => {
    if (masked === SECRET_MASK && value !== SECRET_MASK) found.push({ key: path, hasValue: true });
    else if (Array.isArray(value) && Array.isArray(masked)) value.forEach((inner, i) => walk(inner, masked[i], `${path}[${i}]`));
    else if (isPlainObject(value) && isPlainObject(masked)) for (const [key, inner] of Object.entries(value)) walk(inner, masked[key], path ? `${path}.${key}` : key);
  };
  walk(item, maskItem(item), '');
  return found;
}

/** Whether an item has a secret in plain text in it. */
export const hasSecret = (item: unknown): boolean => canonicalJson(maskItem(item)) !== canonicalJson(item);

function restoreScripts(value: unknown, current: unknown): unknown {
  if (Array.isArray(value)) {
    const match = listItemMatcher(value, current);
    return value.map((item) => (scriptsIn(item).some((s) => s.script.includes(SECRET_MASK)) ? restoreScripts(item, match(item)) : item));
  }
  if (!isPlainObject(value)) return value;
  const here = isPlainObject(current) ? current : {};
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      typeof inner === 'string' && isScript(value, key) ? restoreScript(inner, here[key]) : restoreScripts(inner, here[key]),
    ]),
  );
}

/** Whether there is a "***" for which HelloID has nothing. */
function hasMissing(value: unknown, current: unknown): boolean {
  if (value === SECRET_MASK) return current === null || current === undefined;
  if (Array.isArray(value)) {
    if (value.includes(SECRET_MASK)) return false; // (restored as a whole list, or refused)
    const match = listItemMatcher(value, current);
    return value.some((item) => hasMask(item) && hasMissing(item, match(item)));
  }
  return isPlainObject(value) && Object.entries(value).some(([key, inner]) => hasMissing(inner, isPlainObject(current) ? current[key] : undefined));
}

/**
 * An item of a file with what was masked as HelloID has it now. The secrets of a new item are empty
 * (emptied). Throws SecretMatchError when a masked secret of an existing item is not in HelloID.
 */
export function restoreItem(item: Any, current: Any): { item: Any; emptied: boolean } {
  const emptied: string[] = [];
  // A part that is as it was masked is kept as a whole (its lists need no names then)
  const masked = current ? (maskItem(current) as Any) : {};
  const kept = Object.fromEntries(
    Object.entries(item as Any).map(([key, value]) => [key, current && key in masked && canonicalJson(masked[key]) === canonicalJson(value) ? current[key] : value]),
  );
  const restored = restoreScripts(restoreMasked(kept, current ?? undefined, { emptied }), current) as Any;
  // (a secret that is not in a list: of an existing item it is never emptied either)
  if (current && hasMissing(kept, current)) {
    throw new SecretMatchError(`The item has a secret ("${SECRET_MASK}") that HelloID does not have: give its value, or leave it out.`);
  }
  return { item: restored, emptied: emptied.length > 0 };
}
