// Planning and applying Service Automation items through the public API, with the import rules of
// DESIGN.md (Service Automation). A plan is an entry per item; what an entry writes is worked out
// again when it runs, so it finds what earlier entries made.

import { isText, preview, textDiff } from '../changes/diff.ts';
import type { Area } from '../config.ts';
import { errorMessage } from '../log.ts';
import { canonicalJson, fingerprint, isPlainObject, isSecretEntry, RefusedError, refuseMasked, SECRET_MASK } from '../safety.ts';
import { ApiError, type PublicApi } from './api.ts';
import { type Any, dataSourceGuids, FAMILIES, guidOf, ItemReader, type Kind, KINDS, NATIVE, PRODUCT_STATES, type RefKind, withDataSources } from './families.ts';
import { hasSecret, maskItem, restoreItem, TASK_SCRIPT } from './secrets.ts';

/** An item of a file. */
export interface InputItem {
  label: string;
  kind: Kind;
  item: Any;
  /** The names of what it refers to, by kind and GUID. */
  names: Map<string, string>;
  /** The portal the file was exported from (its exportedFrom), when it says so. */
  exportedFrom?: string | undefined;
}

export interface PlanEntry {
  kind: Kind;
  label: string;
  name: string;
  /** The GUID in HelloID; null for a new item. */
  id: string | null;
  status: 'todo' | 'note' | 'same' | 'skip' | 'done' | 'failed';
  details: string[];
  input: InputItem;
  /** The call has removeGroups: groups that are only in HelloID are removed. */
  removeGroups: boolean;
  /** What happens with the groups of a product or delegated form (undefined: not in the file). */
  groups?: GroupChange | undefined;
}

/** The groups an item has in HelloID, and those to add, to remove and to leave although the file does not have them. */
interface GroupChange {
  now: string[];
  add: string[];
  remove: string[];
  stay: string[];
}

/** What the plan knows of the items in it that are new. */
type Planned = Set<string>;
const plannedKey = (kind: Kind, name: string) => `${kind}:${name.trim().toLowerCase()}`;
const PENDING = '(made by this plan)';

class Skip extends Error {}
const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);
const list = (value: unknown): Any[] => (Array.isArray(value) ? value : []);
const seg = (value: unknown) => encodeURIComponent(String(value));
const keyName = (kind: Kind, item: Any) => (FAMILIES[kind].keyOf ?? FAMILIES[kind].nameOf)(item);

/** The item in HelloID for an item of a file: by GUID (not a variable), or else the only one with its name (a product: code). */
export async function matchOf(reader: ItemReader, input: InputItem): Promise<Any | undefined> {
  const { kind, item } = input;
  const family = FAMILIES[kind];
  if (kind !== 'variable') {
    for (const id of [item[family.idKey], ...(family.alsoIds?.(item) ?? [])]) {
      const row = await reader.byId(kind, id);
      if (row) return reader.whole(kind, row);
    }
  }
  const rows = await reader.byKey(kind, keyName(kind, item));
  if (rows.length > 1) throw new Skip(`there are ${rows.length} of ${family.label} with this name in HelloID`);
  return rows.length ? reader.whole(kind, rows[0]) : undefined;
}

/** What one item becomes: the whole item as it is (current) and as wanted, in the form it is compared and sent in. */
interface Work {
  current: Any;
  wanted: Any;
  changed: string[];
  notes: string[];
  name: string;
  groups: GroupChange | undefined;
  groupNames: ReadonlyMap<string, string>;
}

/** Works out one item. planned: only planning (what the plan makes is not there yet). */
async function workOf(reader: ItemReader, input: InputItem, planned: Planned | null, removeGroups: boolean): Promise<Work> {
  const { kind } = input;
  const family = FAMILIES[kind];
  const raw = await matchOf(reader, input);
  const current = raw ? toCompare(kind, raw) : null;
  const notes: string[] = [];

  const given: Any = { ...input.item };
  const sameItem = raw !== undefined && guidOf(given[family.idKey]) === guidOf(raw[family.idKey]);
  const maskedRaw = raw ? maskItem(raw) : {};
  // Keys that are not known: refused when HelloID does not have them or they are changed
  const known = new Set([...family.writable, ...family.fixed, ...family.ignored]);
  for (const key of Object.keys(given)) {
    if (known.has(key) || (raw && same(maskedRaw[key], given[key]))) continue;
    if (raw && (sameItem || !(key in raw))) throw new Skip(`"${key}" is not a key of a ${family.label} that can be changed`);
    notes.push(`"${key}" is not imported`);
    delete given[key];
  }
  // What belongs to its own environment: an item of another environment keeps what it has here
  for (const key of ['actions', 'objectGuid']) {
    if (!family.fixed.includes(key) || !(key in given) || sameItem) continue;
    const filled = key === 'actions' ? list(given.actions).length > 0 : guidOf(given[key]) !== null;
    if (filled) notes.push(raw ? `keeps its own ${key}` : key === 'actions' ? 'its legacy actions are not made' : `"${key}" is not imported`);
    delete given[key];
  }
  checkBefore(kind, given, raw);

  // What was masked, as HelloID has it
  const { item: restored, emptied } = restoreItem(given, raw);
  if (emptied) notes.push('its masked secrets are made EMPTY: set them in HelloID');

  // What cannot change
  for (const key of family.fixed) {
    if (!(key in given) || !raw || same(restored[key], raw[key])) continue;
    if (key === 'secret' && !restored[key] === !raw[key]) continue;
    if (key === 'code' && String(restored[key]).toLowerCase() === String(raw[key]).toLowerCase()) continue;
    throw new Skip(`"${key}" of a ${family.label} cannot be changed`);
  }

  const picked = Object.fromEntries(family.writable.filter((key) => key in restored).map((key) => [key, restored[key]]));
  const context: Context = { reader, input, raw, notes, planned, removeGroups, groups: undefined, groupNames: new Map() };
  const own = await normalize(kind, picked, context);
  const wanted = { ...(current ?? {}), ...own };
  if (!raw) await completeNew(kind, wanted, restored, context);
  const name = family.nameOf(wanted) ?? family.nameOf(raw) ?? '?';
  // A secret that is given is always written: the plan does not tell whether it is the same
  const changed = family.writable.filter((key) => key in own && (!same(own[key], current?.[key]) || (raw && givesSecret(kind, key, given, raw))));
  if (kind === 'automationTask' && (!raw || changed.length)) checkTask(given, raw);
  return { current, wanted, changed: raw ? changed : family.writable.filter((key) => key in wanted), notes, name, groups: context.groups, groupNames: context.groupNames };
}

/** The API stores every task variable with secret false: a secret would become plain text. */
const PLAIN_VARIABLES = 'the public API stores the variables of a task in plain text: make or change this task in HelloID';

function checkTaskVariable(variable: Any, isHere: boolean): void {
  if (variable?.name === TASK_SCRIPT) return;
  if (isSecretEntry(variable)) throw new Skip(`the variable "${variable.name}" is a secret; ${PLAIN_VARIABLES}`);
  // (one that is plain text in HelloID already, and only masked because of its name, can stay as it is)
  if (variable?.value === SECRET_MASK ? !isHere : hasSecret(variable)) {
    throw new Skip(`the variable "${variable?.name}" has a secret or a name that says so; ${PLAIN_VARIABLES}`);
  }
}

/** The refusals of a task that would be written. */
function checkTask(given: Any, raw: Any): void {
  if (raw) {
    if (raw.isEnabled === false) throw new Skip('the public API cannot update disabled tasks');
    if (!list(raw.variables).some((v) => v?.name === TASK_SCRIPT)) throw new Skip('it is not a PowerShell task');
    if (list(raw.variables).some((v) => v?.name === 'useTemplate' && String(v?.value).toLowerCase() === 'true')) throw new Skip('it uses a PowerShell template');
  }
  const here = new Map(list(raw?.variables).map((v) => [v?.name, v]));
  const own = [...here.values()].find((v) => isSecretEntry(v));
  if (own) throw new Skip(`it has the secret variable "${own.name}" in HelloID (whether an update keeps that secret is not known); ${PLAIN_VARIABLES}`);
  for (const variable of list(given.variables)) checkTaskVariable(variable, here.has(variable?.name));
}

/** Whether the file gives a secret in plain text (what says it is a secret can be in HelloID only). */
function givesSecret(kind: Kind, key: string, given: Any, raw: Any): boolean {
  if (kind === 'variable') return key === 'value' && hasSecret({ name: raw.name, secret: raw.secret, value: given.value });
  if (kind === 'automationTask' && key === 'variables') {
    return list(given.variables).some((v) => hasSecret({ ...maskItem(list(raw.variables).find((r) => r?.name === v?.name) ?? {}), ...v }));
  }
  return hasSecret({ [key]: given[key] });
}

interface Context {
  reader: ItemReader;
  input: InputItem;
  raw: Any;
  notes: string[];
  planned: Planned | null;
  removeGroups: boolean;
  groups: GroupChange | undefined;
  groupNames: Map<string, string>;
}

/** The refusals that only need the item. */
function checkBefore(kind: Kind, given: Any, raw: Any): void {
  switch (kind) {
    case 'variable':
      if (!raw && !/^\w+$/.test(String(given.name ?? ''))) throw new Skip('the name of a variable has only letters, digits and underscores');
      if (!raw && !('value' in given)) throw new Skip('a new variable needs a value');
      break;
    case 'automationTask': {
      if (!raw && given.isEnabled === false) throw new Skip('the public API cannot update disabled tasks, so none is made');
      const here = new Set(list(raw?.variables).map((v) => v?.name));
      for (const variable of list(given.variables)) if (!here.has(variable?.name)) checkTaskVariable(variable, false);
      if (!raw && given.automationContainer !== undefined && given.automationContainer !== 1) throw new Skip('only new scheduled tasks (container 1) can be made');
      break;
    }
    case 'dataSource':
      if (given.type === NATIVE || raw?.type === NATIVE) throw new Skip('it is built in: native data sources are never made or changed');
      if (!raw && ![2, 4].includes(given.type)) throw new Skip('a new data source needs type 2 (static) or 4 (PowerShell)');
      break;
    case 'dynamicForm':
      if (raw?.isPendingDelete === true) throw new Skip('it is being deleted in HelloID');
      if (!raw && !Array.isArray(given.formSchema)) throw new Skip('a new dynamic form needs its formSchema');
      break;
    case 'product':
      if (!raw && !/^[A-Za-z0-9]+$/.test(String(given.code ?? ''))) throw new Skip('a new product needs a code of only letters and digits');
      break;
    default:
      break;
  }
  if (!raw && FAMILIES[kind].nameOf(given) === null) throw new Skip('it has no name');
}

const OWN_VARIABLES = new Set([TASK_SCRIPT, 'powerShellScriptGuid', 'useTemplate']);

/** An item of HelloID in the form it is compared and sent in (references as GUIDs). */
function toCompare(kind: Kind, raw: Any): Any {
  switch (kind) {
    case 'delegatedForm':
      return { ...raw, accessGroups: sorted(list(raw.accessGroups).map(groupGuid)), categoryGuids: sorted(list(raw.categoryGuids)) };
    case 'product':
      return {
        ...raw,
        accessGroups: sorted(list(raw.accessGroups).map((g) => g?.id)),
        categories: sorted(list(raw.categories).map((c) => c?.id)),
        ...Object.fromEntries(['resourceOwnerGroup', 'agentPool', 'dynamicForm', 'approvalWorkflow'].map((key) => [key, raw[key]?.id ?? null])),
        ...Object.fromEntries(PRODUCT_STATES.map((state) => [state, list(raw[state])])),
      };
    case 'automationTask':
      return { ...raw, variables: list(raw.variables) };
    default:
      return raw;
  }
}

const groupGuid = (group: Any) => (typeof group === 'string' ? group : (group?.groupGUID ?? group?.groupGuid ?? group?.id));
const sorted = (guids: unknown[]) => [...new Set(guids.map(guidOf).filter((g) => g !== null))].sort();

/** The GUID in HelloID of what an item refers to. */
async function resolve(context: Context, kind: Exclude<RefKind, 'approvalWorkflow'>, value: unknown): Promise<{ guid: string; item: Any }> {
  const guid = guidOf(value);
  if (!guid) throw new Skip(`a reference to a ${kind} has no GUID`);
  const name = context.input.names.get(`${kind}:${guid}`);
  let item: Any;
  try {
    item = await context.reader.ref(kind, guid, name);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new Skip(errorMessage(error));
  }
  if (item !== undefined) {
    const idKey = { group: 'groupGuid', agentPool: 'agentPoolGUID', dynamicForm: 'formOriginalGUID', dataSource: 'dataSourceGUID', delegatedFormCategory: 'delegatedFormCategoryGuid', productCategory: 'selfServiceCategoryGUID' }[kind];
    return { guid: guidOf(item[idKey])!, item };
  }
  const label = name === undefined ? `with ID '${guid}' (its name is not in the file)` : `"${name}"`;
  if (context.planned && name !== undefined && kind !== 'group' && kind !== 'agentPool' && context.planned.has(plannedKey(kind, name))) return { guid: `${PENDING} ${name}`, item: null };
  throw new Skip(`it refers to a ${kind} ${label} that is not in HelloID`);
}

const guidOrNull = async (context: Context, kind: 'group' | 'agentPool', value: unknown) =>
  value === null || value === undefined || guidOf(value) === null ? null : (await resolve(context, kind, value)).guid;

/**
 * The groups an item gets: those it has and those of the file; with removeGroups only those of the
 * file. What that adds and removes is kept in the context.
 */
async function mergeGroups(context: Context, values: unknown): Promise<string[]> {
  const wanted: string[] = [];
  for (const value of list(values)) {
    const { guid, item } = await resolve(context, 'group', groupGuid(value));
    wanted.push(guid);
    context.groupNames.set(guid, typeof item?.source === 'string' ? `${item.source}/${item.name}` : String(item?.name));
  }
  for (const group of list(context.raw?.accessGroups)) {
    const guid = guidOf(groupGuid(group));
    if (guid && !context.groupNames.has(guid)) context.groupNames.set(guid, typeof group?.source === 'string' ? `${group.source}/${group.name}` : String(group?.name ?? '?'));
  }
  const now = sorted(list(context.raw?.accessGroups).map(groupGuid));
  const file = sorted(wanted);
  const onlyHere = now.filter((guid) => !file.includes(guid));
  context.groups = {
    now,
    add: file.filter((guid) => !now.includes(guid)),
    remove: context.removeGroups ? onlyHere : [],
    stay: context.removeGroups ? [] : onlyHere,
  };
  return sorted([...now, ...file]).filter((guid) => !context.groups!.remove.includes(guid));
}

/** What a plan says of the groups: each one to add and to remove, and those that stay. */
function groupLines({ groups, groupNames }: Work): string[] {
  if (!groups) return [];
  const label = (guid: string) => `${groupNames.get(guid) ?? '?'} (${guid})`;
  return [
    ...groups.add.map((guid) => `group to ADD: ${label(guid)}`),
    ...groups.remove.map((guid) => `group to REMOVE: ${label(guid)}`),
    ...groups.stay.map((guid) => `group stays (not in the file; removeGroups removes it): ${label(guid)}`),
  ];
}

const hostOf = (url: unknown) => {
  try {
    return typeof url === 'string' ? new URL(url).host.toLowerCase() : null;
  } catch {
    return null;
  }
};

/**
 * The GUID here of a product's approval workflow (undefined: none is set, so a new product gets
 * HelloID's default and a product here keeps its own). Known are the workflows that products here
 * use, by GUID or else by name; a GUID from this same environment is also sent as it is (HelloID
 * refuses a GUID it does not have).
 */
async function workflowOf(context: Context, value: unknown): Promise<string | undefined> {
  const { raw, input, notes, reader } = context;
  const guid = guidOf((value as Any)?.id ?? value);
  if (!guid) return undefined;
  if (guid === guidOf(raw?.approvalWorkflow?.id)) return guid;
  const given = (value as Any)?.name;
  const name = typeof given === 'string' && given ? given : input.names.get(`approvalWorkflow:${guid}`);
  const label = name === undefined ? `with ID '${guid}'` : `"${name}"`;
  const known = await reader.approvalWorkflows();
  if (known.has(guid)) return guid;
  if (name !== undefined) {
    const named = [...known].filter(([, n]) => n?.trim().toLowerCase() === name.trim().toLowerCase());
    if (named.length > 1) throw new Skip(`several approval workflows here are named "${name}"`);
    if (named.length === 1) return named[0]![0];
  }
  const sameItem = raw !== undefined && raw !== null && guidOf(input.item.productId) === guidOf(raw.productId);
  const here = hostOf(reader.api.baseUrl);
  if (sameItem || (here !== null && hostOf(input.exportedFrom) === here)) {
    notes.push(`the approval workflow ${label} is used by no other product here: HelloID checks its ID when it is written`);
    return guid;
  }
  notes.push(
    raw
      ? `keeps its own approval workflow: ${label} is not found here (only the workflows that products use are known): set it in HelloID`
      : `gets HelloID's default approval workflow: ${label} is not found here (only the workflows that products use are known): set it in HelloID`,
  );
  return undefined;
}

/** The given keys in the form they are compared and sent in: references mapped to HelloID's GUIDs. */
async function normalize(kind: Kind, given: Any, context: Context): Promise<Any> {
  const own: Any = { ...given };
  const { raw, notes } = context;
  const each = async (values: unknown, refKind: Exclude<RefKind, 'approvalWorkflow'>, guidIn: (v: Any) => unknown) => {
    const guids: string[] = [];
    for (const value of list(values)) guids.push((await resolve(context, refKind, guidIn(value))).guid);
    return [...new Set(guids)].sort();
  };
  switch (kind) {
    case 'variable':
      if (raw) delete own.name;
      break;
    case 'automationTask':
      if ('agentPoolGUID' in own) own.agentPoolGUID = await guidOrNull(context, 'agentPool', own.agentPoolGUID);
      if ('variables' in own) {
        // The given ones over the ones there are; none is removed
        const here = list(raw?.variables);
        const byName = new Map(list(own.variables).map((v) => [String(v?.name), v]));
        own.variables = [
          ...here.map((v) => (byName.has(v?.name) ? { ...v, ...byName.get(v.name), automationVariableGuid: v.automationVariableGuid } : v)),
          ...[...byName].filter(([name]) => !here.some((v) => v?.name === name)).map(([, v]) => v),
        ];
      }
      break;
    case 'delegatedFormCategory':
      if (isPlainObject(own.name)) own.name = { ...(isPlainObject(raw?.name) ? raw.name : {}), ...own.name };
      break;
    case 'delegatedForm':
      if ('accessGroups' in own) own.accessGroups = await mergeGroups(context, own.accessGroups);
      if ('categoryGuids' in own) own.categoryGuids = await each(own.categoryGuids, 'delegatedFormCategory', (c) => c);
      // (formOriginalGUID: the same over the versions)
      if ('dynamicFormGUID' in own) own.dynamicFormGUID = (await resolve(context, 'dynamicForm', own.dynamicFormGUID)).guid;
      if (isPlainObject(own.task)) {
        const { id: _id, ...task } = own.task as Any;
        if ('agentPoolId' in task) task.agentPoolId = await guidOrNull(context, 'agentPool', task.agentPoolId);
        own.task = { ...(isPlainObject(raw?.task) ? raw.task : {}), ...task };
      } else if (raw?.task) {
        delete own.task;
      }
      break;
    case 'dynamicForm':
      if ('formSchema' in own) {
        const guids = new Map<string, string>();
        for (const guid of new Set(dataSourceGuids(own.formSchema))) guids.set(guid, (await resolve(context, 'dataSource', guid)).guid);
        own.formSchema = withDataSources(own.formSchema, guids);
      }
      break;
    case 'product':
      if ('categories' in own) own.categories = await each(own.categories, 'productCategory', (c) => c?.id ?? c);
      if ('accessGroups' in own) own.accessGroups = await mergeGroups(context, own.accessGroups);
      if ('resourceOwnerGroup' in own) own.resourceOwnerGroup = await guidOrNull(context, 'group', own.resourceOwnerGroup?.id);
      if ('agentPool' in own) own.agentPool = await guidOrNull(context, 'agentPool', own.agentPool?.id);
      if ('approvalWorkflow' in own) {
        const guid = await workflowOf(context, own.approvalWorkflow);
        if (guid === undefined) delete own.approvalWorkflow;
        else own.approvalWorkflow = guid;
      }
      if ('dynamicForm' in own) {
        const id = own.dynamicForm?.id;
        if (guidOf(id) === null) own.dynamicForm = null;
        // (the same version as it has now is kept, also when it is not the latest)
        else if (guidOf(id) === guidOf(raw?.dynamicForm?.id)) own.dynamicForm = raw.dynamicForm.id;
        else {
          const form = await resolve(context, 'dynamicForm', id);
          own.dynamicForm = form.item ? form.item.dynamicFormGUID : form.guid;
        }
      }
      for (const state of PRODUCT_STATES) {
        if (!(state in own)) continue;
        const here = list(raw?.[state]);
        const used = new Set<Any>();
        const tasks: Any[] = [];
        for (const task of list(own[state])) {
          const named = here.filter((h) => h?.name === task?.name);
          const match = here.find((h) => guidOf(h?.id) !== null && guidOf(h.id) === guidOf(task?.id)) ?? (named.length === 1 && list(own[state]).filter((t) => t?.name === task?.name).length === 1 ? named[0] : undefined);
          const { id: _id, ...rest } = task ?? {};
          if ('agentPoolId' in rest) rest.agentPoolId = await guidOrNull(context, 'agentPool', rest.agentPoolId);
          if (match && !used.has(match)) {
            used.add(match);
            tasks.push({ ...match, ...rest });
          } else tasks.push(rest);
        }
        own[state] = tasks;
        if (here.length > used.size) notes.push(`${here.length - used.size} action(s) of ${state} will be removed`);
      }
      break;
    default:
      break;
  }
  return own;
}

/** What a new item has besides what was given. */
async function completeNew(kind: Kind, wanted: Any, given: Any, context: Context): Promise<void> {
  const { notes } = context;
  switch (kind) {
    case 'variable':
      wanted.secret = given.secret === true;
      break;
    case 'automationTask':
      if (!list(wanted.variables).some((v) => v?.name === TASK_SCRIPT && typeof v?.value === 'string')) throw new Skip(`a new task needs its script (the variable ${TASK_SCRIPT})`);
      wanted.automationContainer = 1;
      break;
    case 'delegatedForm':
      if (!wanted.dynamicFormGUID) throw new Skip('a new delegated form needs its dynamicFormGUID');
      wanted.accessGroups ??= [];
      wanted.categoryGuids ??= [];
      wanted.isEnabled = false;
      notes.push('made DISABLED: enable it in HelloID');
      break;
    case 'dataSource':
      wanted.type = given.type;
      if (!Array.isArray(wanted.model) || (wanted.type === 2 ? !Array.isArray(wanted.value) : typeof wanted.script !== 'string')) {
        throw new Skip('a new data source needs model, and value (static) or script (PowerShell)');
      }
      break;
    case 'product':
      wanted.code = given.code;
      if (!list(wanted.categories).length) throw new Skip('a new product needs at least one category');
      wanted.visibility = 'Disabled';
      notes.push('made with visibility Disabled: change it in HelloID');
      for (const state of PRODUCT_STATES) wanted[state] ??= [];
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------------------------
// Planning

/** One change for people: old and new value, secrets masked. */
function changeLines(kind: Kind, key: string, before: Any, after: Any): string {
  const a = maskItem(before ?? {})[key];
  const b = maskItem(after)[key];
  if (a === SECRET_MASK || b === SECRET_MASK) return `${key}: ${before ? preview(a) : '(new)'} -> ${preview(b)}`;
  const isSimple = (value: unknown) => (value === null || typeof value !== 'object') && !isText(value);
  if (!before) return `${key}: ${preview(b)}`;
  if (isSimple(a) && isSimple(b)) return `${key}: ${preview(a ?? null)} -> ${preview(b ?? null)}`;
  const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2).replaceAll('\\r\\n', '\n').replaceAll('\\n', '\n'));
  return `${key}:\n${textDiff(text(a), text(b)).diff}`;
}

/** Plans the items (nothing is written): an entry per item, in the order they are applied. */
export async function planItems(reader: ItemReader, inputs: InputItem[], signal: AbortSignal | undefined, removeGroups = false): Promise<PlanEntry[]> {
  const entries: PlanEntry[] = [];
  const planned: Planned = new Set();
  const seen = new Map<string, string>();
  const ordered = [...inputs].sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
  for (const input of ordered) {
    const family = FAMILIES[input.kind];
    const entry: PlanEntry = { kind: input.kind, label: '', name: family.nameOf(input.item) ?? '?', id: null, status: 'skip', details: [], input, removeGroups };
    entries.push(entry);
    try {
      const work = await workOf(reader, input, planned, removeGroups);
      entry.groups = work.groups;
      entry.id = work.current ? String(work.current[family.idKey]) : null;
      entry.name = work.name;
      const key = work.current ? `id:${guidOf(entry.id)}` : plannedKey(input.kind, keyName(input.kind, input.item) ?? work.name);
      if (seen.has(key)) throw new Skip(`it is the same item as ${seen.get(key)}`);
      seen.set(key, input.label);
      if (!work.changed.length) {
        entry.status = 'same';
        entry.details.push(...groupLines(work), ...work.notes.map((n) => `note: ${n}`));
      } else {
        entry.status = work.notes.length ? 'note' : 'todo';
        const shown = work.changed.filter((k) => k !== 'accessGroups' || !work.groups);
        entry.details.push(...shown.map((k) => changeLines(input.kind, k, work.current, work.wanted)), ...groupLines(work), ...work.notes.map((n) => `note: ${n}`));
        if (input.kind === 'dynamicForm' && work.current) entry.details.push('note: makes a new version; products may keep referring to the version they have');
        if (!work.current) planned.add(plannedKey(input.kind, work.name));
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof RefusedError || error instanceof ApiError) throw error;
      entry.details = [errorMessage(error)];
    }
    entry.label = `${family.label} "${entry.name}" (${entry.status === 'skip' ? 'refused' : entry.id ? 'update' : 'new'})`;
  }
  return entries;
}

export const toDo = (entries: PlanEntry[]) => entries.filter((e) => e.status === 'todo' || e.status === 'note');

/** The items of the entries as HelloID has them now (null: not there), for the fingerprints. */
export async function readState(reader: ItemReader, entries: PlanEntry[]): Promise<Record<string, unknown>> {
  const state: Record<string, unknown> = {};
  for (const entry of entries) state[stateKey(entry)] = (await stateOf(reader, entry)) ?? null;
  return state;
}
const stateKey = (entry: PlanEntry) => `${entry.kind} ${entry.id ?? `"${entry.name}" (new)`}`;

async function stateOf(reader: ItemReader, entry: PlanEntry): Promise<Any | undefined> {
  if (!entry.id) return matchOf(reader, entry.input).catch((error) => (error instanceof Skip ? { several: true } : Promise.reject(error)));
  const row = await reader.byId(entry.kind, entry.id);
  return row ? reader.whole(entry.kind, row) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Applying

const post = (api: PublicApi, path: string, body: Any, sensitive = false) => {
  refuseMasked(body, `POST ${path}`);
  return api.write('POST', path, body, sensitive);
};

/** Writes one item; returns its GUID (undefined when the answer does not have it). */
async function write(api: PublicApi, kind: Kind, work: Work): Promise<unknown> {
  const { current, wanted, changed } = work;
  const family = FAMILIES[kind];
  const isNew = !current;
  // The whole item as HelloID has it, with the changes; never with the GUID of a new item
  const full = { ...wanted };
  if (isNew) delete full[family.idKey];
  switch (kind) {
    case 'variable': {
      if (isNew) return (await post(api, '/automation/variable', { name: wanted.name, value: wanted.value, secret: wanted.secret }, true))?.automationVariableGuid;
      const path = `/automation/variable/${seg(current.name)}`;
      const body = { name: current.name, value: wanted.value };
      refuseMasked(body, `PUT ${path}`);
      await api.write('PUT', path, body, true);
      return current.automationVariableGuid;
    }
    case 'automationTask': {
      const variables = list(wanted.variables);
      const script = variables.find((v) => v?.name === TASK_SCRIPT)?.value;
      const others = variables.filter((v) => !OWN_VARIABLES.has(v?.name)).map(({ name, value, typeConstraint, secret }) => ({ name, value, typeConstraint, secret }));
      const body = isNew
        ? { name: wanted.name, automationContainer: 1, isEnabled: true, useTemplate: false, powerShellScript: script, variables: others, ...(wanted.agentPoolGUID ? { agentPoolGuid: wanted.agentPoolGUID } : {}) }
        : {
            automationTaskGuid: current.automationTaskGuid,
            name: wanted.name,
            automationContainer: current.automationContainer,
            ...(changed.includes('agentPoolGUID') ? { agentPoolGuid: wanted.agentPoolGUID } : {}),
            ...(changed.includes('variables') ? { powerShellScript: script, variables: others } : {}),
          };
      return (await post(api, '/automationtasks/powershell', body))?.automationTaskGuid;
    }
    case 'delegatedFormCategory':
      return (await post(api, '/delegatedformcategories', full))?.delegatedFormCategoryGuid;
    case 'delegatedForm':
      // (accessGroups: always, as GUIDs; left out or as objects, HelloID removes all groups)
      return (await post(api, '/delegatedforms', { ...full, accessGroups: list(wanted.accessGroups) }))?.delegatedFormGUID;
    case 'dataSource':
      return (await post(api, '/datasource', full))?.dataSourceGUID;
    case 'dynamicForm':
      return (await post(api, '/forms', { ...(isNew ? {} : { dynamicFormGUID: current.dynamicFormGUID }), name: wanted.name, formSchema: wanted.formSchema }))?.formOriginalGUID;
    case 'productCategory':
      return (await post(api, '/selfservice/categories', full))?.selfServiceCategoryGUID;
    case 'product': {
      let id: unknown = current?.productId;
      if (isNew || changed.some((key) => key !== 'accessGroups')) {
        const { accessGroups: _groups, ...rest } = full;
        const ref = (value: unknown) => (value ? { id: value } : null);
        const body: Any = {
          ...rest,
          categories: list(wanted.categories).map((guid) => ({ id: guid })),
          ...Object.fromEntries(['resourceOwnerGroup', 'agentPool', 'dynamicForm', 'approvalWorkflow'].filter((key) => !isNew || wanted[key]).map((key) => [key, ref(wanted[key])])),
          // (always: left out, HelloID removes every action)
          ...Object.fromEntries(PRODUCT_STATES.map((state) => [state, list(wanted[state])])),
        };
        id = (await post(api, '/products', body))?.productId ?? id;
      }
      if (!changed.includes('accessGroups')) return id;
      if (guidOf(id) === null) throw new Error('HelloID did not return the ID of the new product: its groups are not linked.');
      const now = sorted(list(current?.accessGroups));
      const then = sorted(list(wanted.accessGroups));
      for (const group of then.filter((g) => !now.includes(g))) await post(api, `/groups/${seg(group)}/selfserviceproducts`, { selfServiceProductGUID: id });
      for (const group of now.filter((g) => !then.includes(g))) await api.write('DELETE', `/groups/${seg(group)}/selfserviceproducts/${seg(id)}`);
      return id;
    }
  }
}

/** Scripts and secrets masked, for the audit. */
export const auditItem = (item: Any) => (item ? maskItem(item) : null);

/** Runs the entries of a plan. A failure does not stop the others. */
export async function applyEntries(
  reader: ItemReader,
  entries: PlanEntry[],
  onChange: (change: { item: string; before: unknown; after: unknown }) => void,
  signal: AbortSignal | undefined,
): Promise<{ done: number; failed: number }> {
  let done = 0;
  let failed = 0;
  for (const entry of toDo(entries)) {
    signal?.throwIfAborted();
    const family = FAMILIES[entry.kind];
    const wasNew = entry.id === null;
    let before: Any;
    let expected: string[] | undefined;
    try {
      reader.forget();
      before = await stateOf(reader, entry);
      const work = await workOf(reader, entry.input, null, entry.removeGroups);
      if (!same(work.groups, entry.groups)) throw new Error('the groups are not those of the plan any more: nothing was written; plan again');
      const written = await write(reader.api, entry.kind, work);
      if (wasNew && guidOf(written) !== null) entry.id = String(written);
      entry.status = 'done';
      done++;
      expected = work.groups && sorted(list(work.wanted.accessGroups));
      if (wasNew) entry.details.push(`new ${family.label}: ID ${entry.id ?? '(not returned)'}`);
    } catch (error) {
      entry.status = 'failed';
      entry.details.push(`failed: ${reader.api.scrub(errorMessage(error))}`);
      failed++;
    }
    // What it is now, also after a failure: a part can have been done
    try {
      reader.forget();
      const after = await stateOf(reader, entry);
      if (expected && !same(sorted(list(after?.accessGroups).map(groupGuid)), expected)) {
        entry.status = 'failed';
        entry.details.push('failed: it was written, but its groups in HelloID are not those of the plan: check them');
        done--;
        failed++;
      }
      if (fingerprint(before ?? null) !== fingerprint(after ?? null)) {
        onChange({ item: `${family.label} "${entry.name}"${entry.id ? ` (${entry.id})` : ''}`, before: auditItem(before), after: auditItem(after) });
      }
    } catch (error) {
      entry.details.push(`note: could not be read back (${reader.api.scrub(errorMessage(error))})`);
      onChange({ item: `${family.label} "${entry.name}"`, before: auditItem(before), after: 'could not be read back' });
    }
  }
  return { done, failed };
}

// ---------------------------------------------------------------------------------------------
// Files

/** The kinds a file can have that are not imported. */
const NOT_IMPORTED = ['group', 'agentPool'];

/** The items of export files (this server's or Export-HelloID.ps1's) of one area. */
export function classify(files: Array<{ name: string; content: unknown }>, area: Area): { inputs: InputItem[]; skipped: string[] } {
  const inputs: InputItem[] = [];
  const skipped: string[] = [];
  const add = (label: string, data: Any) => {
    const kind = data?.contents as Kind;
    if (!isPlainObject(data) || (data as Any).source !== 'publicApi') return skipped.push(`${label}: not an export file of the public API (source "publicApi")`);
    if (NOT_IMPORTED.includes(kind)) return skipped.push(`${label}: items of type ${kind} are not imported`);
    if (!KINDS.includes(kind) || !isPlainObject((data as Any)[kind])) return skipped.push(`${label}: not a Service Automation file this server knows, or incomplete`);
    if (FAMILIES[kind].area !== area) return skipped.push(`${label}: of the area ${FAMILIES[kind].area}, not ${area}`);
    const names = new Map<string, string>();
    for (const ref of list((data as Any).references)) {
      if (typeof ref?.name !== 'string' || !ref.name) continue;
      for (const id of [ref.id, ref.dynamicFormGUID]) if (guidOf(id)) names.set(`${ref.type}:${guidOf(id)}`, ref.name);
    }
    const item = (data as Any)[kind];
    // (a product has the name of its form itself)
    if (kind === 'product' && guidOf(item.dynamicForm?.id) && typeof item.dynamicForm?.name === 'string') {
      const key = `dynamicForm:${guidOf(item.dynamicForm.id)}`;
      if (!names.has(key)) names.set(key, item.dynamicForm.name);
    }
    inputs.push({ label, kind, item, names, exportedFrom: typeof (data as Any).exportedFrom === 'string' ? (data as Any).exportedFrom : outer });
  };
  let outer: string | undefined;
  for (const file of files) {
    let data: Any = file.content;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        skipped.push(`${file.name}: not a valid JSON file`);
        continue;
      }
    }
    outer = typeof data?.exportedFrom === 'string' ? data.exportedFrom : undefined;
    if (data?.contents === 'backups' && Array.isArray(data.files)) (data.files as Any[]).forEach((part, i) => add(`${file.name} (${i + 1}${typeof part?.name === 'string' ? `: ${part.name}` : ''})`, part));
    else add(file.name, data);
  }
  return { inputs, skipped };
}
