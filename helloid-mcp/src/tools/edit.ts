// helloid_plan_edit and helloid_plan_copy: plans that helloid_apply_plan runs, made with the import's
// planners (as helloid_plan_import), entirely inside the server.
// - edit: one item exported (secrets masked), the requested partial changes applied to that export,
//   and the result planned as an import of just that item into the same environment
// - copy: items exported from one environment and planned as an import into another

import { z } from 'zod';
import { mapLimit, READ_CONCURRENCY } from '../concurrency.ts';
import { applyChanges, type ChangeDetail, type Changes } from '../changes/edit.ts';
import { isText, preview, textDiff } from '../changes/diff.ts';
import { changedScriptFindings, DRYRUN_RULE, isPowerShellSystem, scriptWarningLines, variantOf } from '../changes/dryrun-check.ts';
import { canonicalKind, type CanonicalKind, ITEM_KINDS, type ItemKind, ItemReader, KINDS } from '../changes/kinds.ts';
import { formatPath, parsePath, resolvePath } from '../changes/paths.ts';
import { classifyFiles, type InputFile } from '../planners/index.ts';
import { ENTRY_VALUE, isPlainObject, SECRET_MASK, SECRET_NAME } from '../safety.ts';
import { maskForAudit } from '../audit.ts';
import type { PlannerHolder } from '../planners/common.ts';
import {
  callTrace,
  defineTool,
  environmentWithAccess,
  exporterForEnvironment,
  type ResolvedEnvironment,
  type ToolGroup,
} from './helpers.ts';
import { detailInput } from './bulk.ts';
import { choiceOutput, entryOutput, planFilesInto, plannerEnv, shortOverview } from './import.ts';

type Any = any;

const kindInput = z
  .enum(ITEM_KINDS)
  .describe(
    'The kind of item: targetSystem, sourceSystem, notificationSystem, notification, customEvent, businessRule, toxicCombination ' +
      '(or toxicPolicy), schedule, or a settings page: sourceConfiguration, aggregationConfiguration, personLifecycle, excludedPersons, ' +
      'reconciliationConfiguration (no id or name)',
  );

const answersInput = z
  .record(z.string(), z.unknown())
  .default({})
  .describe('The choices of the special cases, by key (as helloid_plan_import): the value of one of its options.');

const planOutputBase = {
  planId: z.string().nullable().describe('The plan for helloid_apply_plan (in the target environment); null when choices are open or there is nothing to do'),
  expiresAt: z.string().nullable(),
  entries: z.array(entryOutput).describe('The import planner\'s overview entries'),
  choices: z.array(choiceOutput).describe('Special cases without an answer (then planId is null)'),
  overview: z.string(),
  notes: z.array(z.string()),
};

// ---------------------------------------------------------------------------------------------
// Edit

const textChangeOutput = z.object({
  linesBefore: z.number(),
  linesAfter: z.number(),
  added: z.number(),
  removed: z.number(),
  diff: z.string().describe('A unified diff, cut'),
  truncated: z.boolean(),
});

const changeOutput = z.object({
  change: z.string().describe('set, unset, add, remove or change'),
  path: z.string().describe('The path as given'),
  target: z.string().describe('The path of the value that changed, with list items as [key=value]'),
  newProperty: z.boolean().describe('A set that adds a property the export did not have: check its name'),
  before: z.string().nullable().describe('A preview of the old value (secrets masked)'),
  after: z.string().nullable().describe('A preview of the new value (secrets masked)'),
  text: textChangeOutput.nullable().describe('For texts (scripts): line counts and a unified diff'),
  warnings: z.array(z.string()),
});

const lastKeyOf = (path: string) => {
  try {
    const segments = parsePath(path);
    const last = segments[segments.length - 1];
    return last && 'key' in last ? last.key : undefined;
  } catch {
    return undefined;
  }
};

/** Any value or realValue (or resolvesTo) in it masked: for a change of a secret entry. */
function maskEntryValues(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskEntryValues);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, ENTRY_VALUE.test(k) && v !== null && v !== '' ? SECRET_MASK : maskEntryValues(v)]),
  );
}

/** Per call (its changes): the changes that were not of a secret entry, so their values can be in the audit. */
const notSecret = new WeakMap<object, Set<string>>();

/** A change as the plan shows it: previews (secrets masked), and a diff for texts. */
function changeRow(detail: ChangeDetail) {
  const key = lastKeyOf(detail.target);
  const secret = key !== undefined && (SECRET_NAME.test(key) || (detail.secretEntry && ENTRY_VALUE.test(key)));
  const show = (value: unknown) => (value === null && detail.change !== 'set' ? null : secret && value !== '' && value !== null ? JSON.stringify(SECRET_MASK) : preview(detail.secretEntry ? maskEntryValues(value) : value, key));
  const text =
    !secret && (isText(detail.before) || isText(detail.after)) && (typeof detail.before === 'string' || detail.before === null) && (typeof detail.after === 'string' || detail.after === null)
      ? textDiff(detail.before as string | null, detail.after as string | null)
      : null;
  return {
    change: detail.change,
    path: detail.path,
    target: detail.target,
    newProperty: detail.newProperty,
    before: detail.change === 'add' ? null : show(detail.before),
    after: detail.change === 'remove' || detail.change === 'unset' ? null : show(detail.after),
    text,
    warnings: detail.warnings,
  };
}

/** " (+3/-0 lines)" for the changes of texts of several lines; '' when there are none. */
function lineCounts(details: ChangeDetail[]): string {
  const texts = details.flatMap((d) => changeRow(d).text ?? []);
  if (!texts.length) return '';
  return ` (+${texts.reduce((n, t) => n + t.added, 0)}/-${texts.reduce((n, t) => n + t.removed, 0)} lines)`;
}

/**
 * The DryRun check of the scripts a target system edit sets or changes: the findings go into the
 * warnings of the change that made the script (the most specific one whose path holds it). Returns
 * the warnings no change could be found for (they go into the notes).
 */
function addScriptWarnings(before: Any, after: Any, details: ChangeDetail[]): string[] {
  if (!isPowerShellSystem(after?.templateIdentifier)) return [];
  const concreteOf = (target: string) => {
    try {
      return formatPath(resolvePath(after, target).concrete);
    } catch {
      return null;
    }
  };
  const targets = details.map((d) => concreteOf(d.target));
  const left: string[] = [];
  for (const warning of changedScriptFindings(before, after, variantOf(after.templateIdentifier))) {
    const lines = scriptWarningLines(warning);
    const path = warning.ref.concrete;
    let best = -1;
    targets.forEach((c, n) => {
      if (c === null || !(path === c || path.startsWith(`${c}.`) || path.startsWith(`${c}[`))) return;
      if (best < 0 || c.length > targets[best]!.length) best = n;
    });
    if (best >= 0) details[best]!.warnings.push(...lines);
    else left.push(...lines);
  }
  return left;
}

/** The values of the changes in the audit: masked where the path says it is a secret (and large ones hashed). */
function auditEdit(args: Record<string, unknown>): unknown {
  const changes = (isPlainObject(args.changes) ? args.changes : {}) as Any;
  // Whether an entry is a secret is only known when the item was read: without that, its values are masked
  const known = notSecret.get(changes);
  const isKnown = (change: string, path: unknown) => known?.has(`${change} ${String(path)}`) ?? false;
  const maskValue = (path: unknown, value: unknown) => {
    const key = typeof path === 'string' ? lastKeyOf(path) : undefined;
    const plain = isKnown('set', path);
    if (key !== undefined && (SECRET_NAME.test(key) || (!plain && ENTRY_VALUE.test(key)))) return value === '' || value === null ? value : SECRET_MASK;
    return maskForAudit(plain ? value : maskEntryValues(value));
  };
  const maskList = (l: Any, value: unknown) => maskForAudit(isKnown('list', l?.path) ? value : maskEntryValues(value));
  return {
    ...args,
    changes: {
      ...changes,
      // (texts to add or find: as other values; large ones hashed)
      ...(Array.isArray(changes.text) ? { text: changes.text.map((t: Any) => maskForAudit(t)) } : {}),
      ...(Array.isArray(changes.set) ? { set: changes.set.map((s: Any) => ({ ...s, value: maskValue(s?.path, s?.value) })) } : {}),
      ...(Array.isArray(changes.lists) ? { lists: changes.lists.map((l: Any) => ({ ...l, match: maskList(l, l?.match), value: maskList(l, l?.value) })) } : {}),
    },
  };
}

/**
 * One item read and the changes applied to its export (nothing is planned): the item as it is, as it
 * will be, each change, and the notes (a rule's draft, the DryRun check of target system scripts).
 * Throws when a change cannot be made.
 */
/** The planner's read cache, filled with what was read to apply the changes: nothing is read twice. */
const readByExport = (reader: ItemReader): Map<string, Promise<unknown>> => new Map(reader.exporter.remembered().map(([path, answer]) => [`GET ${path}`, answer]));

/** Whether every change is in the configuration or the resources of a target system. */
function onlyOwnSettings(changes: Changes): boolean {
  const paths = [...(changes.set ?? []).map((c) => c.path), ...(changes.unset ?? []), ...(changes.lists ?? []).map((c) => c.path), ...(changes.text ?? []).map((c) => c.path)];
  return paths.length > 0 && paths.every((path) => /^(configuration|resources)([.[]|$)/.test(path));
}

async function prepareEdit(reader: ItemReader, kind: CanonicalKind, item: Awaited<ReturnType<ItemReader['find']>>, changes: Changes) {
  const def = KINDS[kind];
  // A change of the system's own settings (e.g. a script) does not need its business rules and the rest
  let doc = await reader.read(kind, item, kind === 'targetSystem' && onlyOwnSettings(changes) ? { ownOnly: true, forEdit: true } : undefined);
  const notes: string[] = [];
  if (kind === 'businessRule') {
    const rule = doc.rule ?? {};
    if (rule.hasDraft === true && isPlainObject(rule.draft)) {
      // Edited as it is now: its draft (the import saves a draft)
      doc = { ...doc, rule: { ...rule, condition: rule.draft.condition ?? rule.condition, entitlements: rule.draft.entitlements ?? rule.entitlements } };
      notes.push('The rule has an unpublished draft: the changes are made to the draft\'s conditions and entitlements.');
    }
    notes.push(
      'Business rules are saved as drafts (the condition and entitlements; the name, description and categories take effect right away): ' +
        'publish the draft with helloid_plan_publish_rule and helloid_apply_publish_rule.',
    );
  }
  const { doc: changed, details } = applyChanges(doc, changes, def.spec);
  if (kind === 'targetSystem') {
    const left = addScriptWarnings(doc, changed, details);
    if (left.length) notes.push(...left);
  }
  return { doc, changed, details, notes };
}

const setInput = z.object({
  path: z.string().min(1).describe('The path in the export format of the helloid_get_* tools, e.g. "configuration.scripts.accountCreate", "policy.enabled", "configuration.mappingConfiguration.fields[name=mail].description"'),
  value: z.unknown().describe('The new value (JSON)'),
  replaceList: z.boolean().optional().describe('Needed to replace a whole list (or a value with lists in it) with a set; without it that is refused'),
});

const listInput = z.object({
  path: z.string().min(1).describe('The path of the list, e.g. "rule.entitlements", "configuration.mappingConfiguration.fields"'),
  op: z.enum(['add', 'remove', 'change']).describe('add: a new item at the end (refused when match finds one); remove / change: the one item match finds (refused when none or several)'),
  match: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('The item: every key given must have that value, e.g. {"name": "mail"}, {"entitlementId": "..."}; {"$value": "x"} for lists of texts. For add, made from the new item when left out'),
  value: z.unknown().optional().describe('add: the new item; change: the keys to change (an object item keeps its other keys; a text item is replaced)'),
  replaceList: z.boolean().optional().describe('change: needed when value replaces a list inside the item'),
});

const textInput = z.object({
  path: z.string().min(1).describe('The path of a text, e.g. "configuration.scripts.accountCreate"'),
  append: z.string().optional().describe('Add this after the text, on new lines'),
  prepend: z.string().optional().describe('Add this before the text'),
  find: z.string().optional().describe('With replace: the part to replace; it must occur exactly once (or give all: true)'),
  replace: z.string().optional(),
  all: z.boolean().optional().describe('With find: replace every occurrence'),
  skipIfContains: z.string().optional().describe('Leave the text as it is when it contains this (e.g. a change number), so a change is not made twice'),
});

export const planEdit = defineTool({
  name: 'helloid_plan_edit',
  title: 'Plan a partial change of one item',
  description:
    'Plans a partial change of one item: a target system, source system, notification system, notification, custom event, business ' +
    'rule, toxic combination, schedule or a settings page. The server exports the item (as the helloid_get_* tools give it, secrets ' +
    'masked: a masked value keeps the value it has in HelloID), applies only the changes listed (everything else stays as it is), ' +
    'and plans the import of that one item with the same planner as helloid_plan_import. changes: set [{path, value}] (a path ' +
    'that is not there yet is a new property: flagged in the plan), unset [path], and list operations [{path, op: add | remove | ' +
    'change, match, value}] so a list is never replaced by accident (replacing a whole list with set needs replaceList: true). ' +
    'text [{path, append | prepend | find + replace, skipIfContains?}] changes inside a script or other text without reading it first. ' +
    'Applied in that order: list operations, set, text, unset. Paths that do not exist, IDs (the item\'s own, and the IDs HelloID gives ' +
    'list items) and parts the import does not read are refused. Returns each change with its old and new value (texts such as ' +
    'scripts: line counts and a unified diff), the planner\'s overview and a plan ID for helloid_apply_plan (valid 30 minutes, ' +
    'this MCP session only). Business rules are saved as drafts: publish them with helloid_plan_publish_rule. ' +
    `PowerShell scripts of a target system that a change sets or changes get the DryRun check: its findings (with line numbers) are ` +
    `in that change's warnings; a warning only, never a refusal. ${DRYRUN_RULE} Test a planned script before applying it with the ` +
    'dry-run tools (helloid_dryrun_account_action, helloid_dryrun_permission_action, helloid_dryrun_permission_import, ' +
    'helloid_dryrun_uniqueness, helloid_preview_field_mapping) and planId: they run what this plan would save. Writes nothing. ' +
    'Needs mode "plan" or "write".',
  access: 'plan',
  environment: true,
  input: {
    kind: kindInput,
    id: z.string().optional().describe('The item\'s ID (systemId, identifier, ruleId, ...); not for settings pages'),
    name: z.string().optional().describe('The item\'s name, instead of id (refused when several items have it)'),
    changes: z
      .object({
        set: z.array(setInput).optional(),
        unset: z.array(z.string().min(1)).optional().describe('Paths to remove (not list items: use op "remove")'),
        lists: z.array(listInput).optional(),
        text: z.array(textInput).optional(),
      })
      .describe('What to change; only these, everything else stays'),
    answers: answersInput,
  },
  output: {
    ...planOutputBase,
    kind: z.string(),
    id: z.string().nullable(),
    name: z.string().nullable(),
    changes: z.array(changeOutput).describe('Every requested change, with the old and new value'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  auditArguments: auditEdit,
  async handler(call, context) {
    const environment = call.environment;
    const kind = canonicalKind(call.args.kind);
    const def = KINDS[kind];
    const changes = call.args.changes as Changes;
    if (!hasChanges(changes)) throw new Error('changes is empty: give set, unset, lists or text.');
    if (def.single && (call.args.id || call.args.name)) throw new Error(`${def.label} is a settings page: leave out id and name.`);
    const { trace } = callTrace(context, call, 'helloid_plan_edit');
    const reader = new ItemReader(exporterForEnvironment(environment, context, call.signal, true, trace));
    const item = await reader.find(kind, { id: call.args.id, name: call.args.name });
    const { changed, details, notes } = await prepareEdit(reader, kind, item, changes);
    const keyOf = (d: ChangeDetail) => `${d.change === 'set' || d.change === 'unset' ? d.change : 'list'} ${d.path}`;
    const secretKeys = new Set(details.filter((d) => d.secretEntry).map(keyOf));
    notSecret.set(call.args.changes, new Set(details.map(keyOf).filter((key) => !secretKeys.has(key))));
    const holder: PlannerHolder = { signal: call.signal as AbortSignal | undefined, trace, memo: readByExport(reader) };
    const env = plannerEnv(environment, context, holder);
    const input: InputFile[] = [{ name: `${def.label} "${item.name ?? def.label}"`, content: def.file(changed) }];
    const { files, skipped, kinds } = classifyFiles(input, env);
    if (!files.length) throw new Error(`The changed ${def.label} is not a file the import takes: ${skipped.join('; ')}`);
    const outcome = await planFilesInto({
      environment,
      sessionId: call.sessionId,
      context,
      env,
      holder,
      files,
      kinds,
      answers: call.args.answers ?? {},
      // (the scripts are checked per change above)
      checkScripts: false,
      edited: { kind, id: item.id, doc: changed },
    });
    const rows = details.map(changeRow);
    const newProperties = rows.filter((r) => r.newProperty).map((r) => r.target);
    if (newProperties.length) notes.push(`New properties (not in the export; check their names): ${newProperties.join(', ')}.`);
    const changeText = rows
      .map((r) => {
        const line = `- ${r.change} ${r.target}: ${r.before ?? '(none)'} -> ${r.after ?? '(none)'}${r.newProperty ? ' (NEW property)' : ''}`;
        const warnings = r.warnings.length ? `\n${r.warnings.map((w) => `    ⚠️ ${w}`).join('\n')}` : '';
        return (r.text ? `${line}\n${r.text.diff.split('\n').map((l) => `    ${l}`).join('\n')}` : line) + warnings;
      })
      .join('\n');
    const overview = `Requested changes of ${def.label} "${item.name ?? def.label}":\n${changeText}\n\n${outcome.overview}${notes.length ? `\n\n${notes.join('\n')}` : ''}`;
    const structured = {
      planId: outcome.planId,
      expiresAt: outcome.expiresAt,
      kind,
      id: item.id,
      name: item.name,
      changes: rows,
      entries: outcome.entries,
      choices: outcome.choices,
      overview,
      notes,
    };
    const content = [{ type: 'text' as const, text: overview }];
    const what = `${rows.length} change(s) of ${def.label} "${item.name ?? def.label}"`;
    if (outcome.open.length) {
      return {
        summary: `${what}: ${outcome.open.length} special case(s) need a choice before the plan (see choices). Ask the user, or pass the defaults in answers, and plan again.`,
        structured,
        content,
      };
    }
    if (!outcome.planId) return { summary: `${what}: nothing to do (the item is already so, or the import will not do it; see the overview).`, structured, content };
    return { summary: `Plan ${outcome.planId} (valid 30 minutes): ${what}. Run it with helloid_apply_plan.`, structured, content };
  },
});

// ---------------------------------------------------------------------------------------------
// Bulk edit

/** A bulk plan whose changes are larger than this is shown short, unless detail "full" is asked for. */
const BULK_FULL_CHARS = 20_000;

/** The most items one bulk plan takes (it is applied in one go, with no rollback). */
export const MAX_BULK_ITEMS = 25;

const bulkChangesInput = z
  .object({
    set: z.array(setInput).optional(),
    unset: z.array(z.string().min(1)).optional(),
    lists: z.array(listInput).optional(),
    text: z.array(textInput).optional(),
  })
  .describe('As in helloid_plan_edit: set, unset, list and text operations');

const bulkItemInput = z.object({
  kind: kindInput.optional().describe('The kind of this item; the top-level kind when left out'),
  id: z.string().optional().describe('The item\'s ID'),
  name: z.string().optional().describe('The item\'s name, instead of id (refused when several items have it)'),
  changes: bulkChangesInput.optional().describe('The changes for this item only; the shared changes when left out'),
});

const filterInput = z
  .object({
    nameContains: z.string().min(1).optional().describe('Items whose name contains this text (case ignored)'),
    nameRegex: z.string().min(1).optional().describe('Items whose name matches this regular expression (case ignored)'),
  })
  .describe('Select the items of "kind" by name. Give nameContains, nameRegex or both (both must match).');

const hasChanges = (c: Changes | undefined): c is Changes => !!c && !!(c.set?.length || c.unset?.length || c.lists?.length || c.text?.length);

/** Any change values in the audit masked, as for helloid_plan_edit (nothing is known to be plain text here). */
function auditBulkEdit(args: Record<string, unknown>): unknown {
  const masked = (changes: unknown) => (isPlainObject(changes) ? (auditEdit({ changes }) as Any).changes : changes);
  return {
    ...args,
    ...(args.changes ? { changes: masked(args.changes) } : {}),
    ...(Array.isArray(args.items) ? { items: args.items.map((i: Any) => (isPlainObject(i) && i.changes ? { ...i, changes: masked(i.changes) } : i)) } : {}),
  };
}

export const planBulkEdit = defineTool({
  name: 'helloid_plan_bulk_edit',
  title: 'Plan a partial change of several items',
  description:
    'Plans the same kind of partial change as helloid_plan_edit (set, unset, list operations; paths as in the helloid_get_* exports) ' +
    `for several items at once, as ONE plan for helloid_apply_plan. To add to or replace in the scripts of many items use changes.text ' +
    '(no need to read them first) with detail: "short". Up to ${MAX_BULK_ITEMS} items per plan. Select the items one of two ways: ` +
    '(1) items: an explicit list of {kind?, id or name, changes?}: the safest, nothing is picked up that you did not name; ' +
    '(2) kind + filter {nameContains and/or nameRegex}: every item of that kind whose name matches (faster; the plan lists every ' +
    'item it found, check that list before applying). changes is the shared change for every selected item; an item in items ' +
    'may carry its own changes instead. ALL OR NOTHING: when any item cannot be changed (not found, a name that is not unique, a ' +
    'path or list item that is not there, a refused change, an item the import would not do), NO plan is made and the error lists ' +
    'every problem of every item, so they can be fixed in one go. Apply stops at the first failure and starts nothing after it, ' +
    'but HelloID has no rollback: items done before the failure stay done (the apply result says which). A target system\'s ' +
    'PowerShell scripts get the DryRun check per item (warnings, as in helloid_plan_edit); the dry-run tools do not take a bulk ' +
    'plan (use helloid_plan_edit for one item you want to test). Settings pages are not bulk-editable. Business rules are saved ' +
    'as drafts: publish them with helloid_plan_publish_rule. Writes nothing. Needs mode "plan" or "write".',
  access: 'plan',
  environment: true,
  input: {
    kind: kindInput.optional().describe('The kind of the items; needed for filter, and the default kind of items'),
    items: z.array(bulkItemInput).min(1).optional().describe('An explicit list of the items to change'),
    filter: filterInput.optional(),
    changes: bulkChangesInput.optional().describe('The change for every selected item (and for the items in items without their own changes)'),
    answers: answersInput,
    detail: z
      .enum(['full', 'short'])
      .optional()
      .describe('full: every change with its diff. short: per item the number of changes, lines added and removed, and warnings. Default: full, short when the changes are large'),
  },
  output: {
    ...planOutputBase,
    items: z
      .array(
        z.object({
          kind: z.string(),
          id: z.string().nullable(),
          name: z.string().nullable(),
          changes: z.array(changeOutput).describe('Empty in short detail'),
          notes: z.array(z.string()),
        }),
      )
      .describe('Every item that is changed, with each change (old and new value)'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  auditArguments: auditBulkEdit,
  async handler(call, context) {
    const environment = call.environment;
    const { items: listed, filter } = call.args;
    const shared = call.args.changes as Changes | undefined;
    const issues: string[] = [];
    // What to change: { kind, ref, changes }, in the order given
    const targets: Array<{ kind: CanonicalKind; ref: { id?: string | undefined; name?: string | undefined } | { found: Awaited<ReturnType<ItemReader['find']>> }; changes: Changes; label: string }> = [];

    if (!listed && !filter) throw new Error('Select the items: give items (a list), or kind and filter.');
    if (listed && filter) throw new Error('Give items or filter, not both.');
    if (shared && !hasChanges(shared)) throw new Error('changes is empty: give set, unset, lists or text.');
    const defaultKind = call.args.kind ? canonicalKind(call.args.kind) : undefined;
    const { trace } = callTrace(context, call, 'helloid_plan_bulk_edit');
    const reader = new ItemReader(exporterForEnvironment(environment, context, call.signal, true, trace));

    if (filter) {
      if (!defaultKind) throw new Error('A filter needs kind.');
      if (KINDS[defaultKind].single) throw new Error(`${KINDS[defaultKind].label} is a settings page: it is not bulk-editable (use helloid_plan_edit).`);
      if (!filter.nameContains && !filter.nameRegex) throw new Error('The filter needs nameContains or nameRegex (it will not select every item).');
      if (!hasChanges(shared)) throw new Error('A filter needs changes (the change for every item it finds).');
      let regex: RegExp | undefined;
      if (filter.nameRegex) {
        try {
          regex = new RegExp(filter.nameRegex, 'i');
        } catch (e) {
          throw new Error(`nameRegex is not a valid regular expression: ${(e as Error).message}`);
        }
      }
      const contains = filter.nameContains?.toLowerCase();
      const all = await reader.list(defaultKind);
      const found = all.filter((i) => typeof i.name === 'string' && (!contains || i.name.toLowerCase().includes(contains)) && (!regex || regex.test(i.name)));
      if (!found.length) throw new Error(`No ${KINDS[defaultKind].label} matches the filter (of ${all.length}).`);
      if (found.length > MAX_BULK_ITEMS) {
        throw new Error(`${found.length} ${KINDS[defaultKind].label}s match the filter; one plan takes at most ${MAX_BULK_ITEMS}. Narrow the filter or use items.`);
      }
      for (const item of found) targets.push({ kind: defaultKind, ref: { found: item }, changes: shared, label: `${KINDS[defaultKind].label} "${item.name}"` });
    } else {
      if (listed!.length > MAX_BULK_ITEMS) throw new Error(`${listed!.length} items; one plan takes at most ${MAX_BULK_ITEMS}. Split them over several plans.`);
      for (const [n, wanted] of listed!.entries()) {
        const kind = wanted.kind ? canonicalKind(wanted.kind) : defaultKind;
        const given = wanted.id ?? wanted.name;
        const label = `item ${n + 1}${given ? ` (${given})` : ''}`;
        if (!kind) {
          issues.push(`${label}: no kind (give kind on the item or at the top).`);
          continue;
        }
        if (KINDS[kind].single) {
          issues.push(`${label}: ${KINDS[kind].label} is a settings page: it is not bulk-editable (use helloid_plan_edit).`);
          continue;
        }
        if (!wanted.id && !wanted.name) {
          issues.push(`${label}: give id or name.`);
          continue;
        }
        const changes = (wanted.changes ?? shared) as Changes | undefined;
        if (!hasChanges(changes)) {
          issues.push(`${label}: no changes (give changes on the item, or shared changes at the top).`);
          continue;
        }
        targets.push({ kind, ref: { id: wanted.id, name: wanted.name }, changes, label: `${KINDS[kind].label} ${given ? `"${given}"` : label}` });
      }
    }

    // Every item is read and changed in memory first: all the problems are collected, nothing is planned yet
    type Prepared = { kind: CanonicalKind; item: Awaited<ReturnType<ItemReader['find']>>; changed: Any; details: ChangeDetail[]; notes: string[]; label: string };
    const prepared: Prepared[] = [];
    // One slot per target, so the problems come in the order the items were given
    const slots: Array<{ issue?: string; prepared?: Prepared }> = targets.map(() => ({}));
    const seen = new Set<string>();
    const toRead: Array<{ index: number; target: (typeof targets)[number]; item: Prepared['item'] }> = [];
    for (const [index, target] of targets.entries()) {
      try {
        const item = 'found' in target.ref ? target.ref.found : await reader.find(target.kind, target.ref);
        const key = `${target.kind}|${item.id}`;
        if (seen.has(key)) slots[index]!.issue = `${target.label}: selected more than once.`;
        else {
          seen.add(key);
          toRead.push({ index, target, item });
        }
      } catch (e) {
        slots[index]!.issue = `${target.label}: ${(e as Error).message}`;
      }
    }
    // (the items are only read here: a few at a time)
    await mapLimit(toRead, READ_CONCURRENCY, async ({ index, target, item }) => {
      try {
        const { changed, details, notes } = await prepareEdit(reader, target.kind, item, target.changes);
        slots[index]!.prepared = { kind: target.kind, item, changed, details, notes, label: `${KINDS[target.kind].label} "${item.name ?? item.id}"` };
      } catch (e) {
        slots[index]!.issue = `${target.label}: ${(e as Error).message}`;
      }
    });
    for (const slot of slots) {
      if (slot.issue) issues.push(slot.issue);
      if (slot.prepared) prepared.push(slot.prepared);
    }
    const refused = (list: string[]) =>
      new Error(`Nothing is planned: ${list.length} problem(s). Fix them and plan again (all or nothing).\n${list.map((s) => `- ${s}`).join('\n')}`);
    if (issues.length) throw refused(issues);

    const holder: PlannerHolder = { signal: call.signal as AbortSignal | undefined, trace, memo: readByExport(reader) };
    const env = plannerEnv(environment, context, holder);
    const input: InputFile[] = prepared.map((p) => ({ name: p.label, content: KINDS[p.kind].file(p.changed) }));
    const { files, skipped, kinds } = classifyFiles(input, env);
    if (skipped.length || files.length !== prepared.length) throw refused(skipped.length ? skipped : ['some changed items are not files the import takes']);
    const outcome = await planFilesInto({
      environment,
      sessionId: call.sessionId,
      context,
      env,
      holder,
      files,
      kinds,
      answers: call.args.answers ?? {},
      checkScripts: false,
      strict: true,
    });
    // An item the import will not do (❌) stops the whole plan, with every reason
    const wontDo = outcome.entries.filter((e) => e.status === 'skip');
    if (wontDo.length) throw refused(wontDo.map((e) => `${e.label}: ${e.details.join(' ') || 'the import will not do it'}`));

    const warningsOf = (details: ChangeDetail[]) => details.flatMap((d) => d.warnings.map((w) => `⚠️ ${d.target}: ${w}`));
    const fullRows = prepared.map((p) => ({ kind: p.kind as string, id: p.item.id, name: p.item.name, changes: p.details.map(changeRow), notes: p.notes }));
    const notes: string[] = [];
    const newProperties = prepared.flatMap((p) => p.details.map(changeRow).filter((c) => c.newProperty).map((c) => `${p.item.name ?? p.item.id}: ${c.target}`));
    if (newProperties.length) notes.push(`New properties (not in the export; check their names): ${newProperties.join(', ')}.`);
    if (prepared.some((p) => p.kind === 'businessRule')) notes.push('Business rules are saved as drafts: publish them with helloid_plan_publish_rule.');
    notes.push('The apply stops at the first failure; HelloID has no rollback, so items done before a failure stay done.');
    const itemText = fullRows
      .map((r) => {
        const lines = r.changes.map((c) => {
          const line = `    - ${c.change} ${c.target}: ${c.before ?? '(none)'} -> ${c.after ?? '(none)'}${c.newProperty ? ' (NEW property)' : ''}`;
          const warnings = c.warnings.length ? `\n${c.warnings.map((w) => `        ⚠️ ${w}`).join('\n')}` : '';
          return (c.text ? `${line}\n${c.text.diff.split('\n').map((l) => `        ${l}`).join('\n')}` : line) + warnings;
        });
        const itemNotes = r.notes.filter((n) => !n.startsWith('Business rules are saved as drafts'));
        return `  ${r.kind} "${r.name ?? r.id}":\n${lines.join('\n')}${itemNotes.length ? `\n${itemNotes.map((n) => `    ${n}`).join('\n')}` : ''}`;
      })
      .join('\n');
    // (the response has the changes in its rows, and their text in the overview, twice)
    const short =
      call.args.detail === 'short' || (call.args.detail === undefined && JSON.stringify(fullRows).length + 2 * itemText.length > BULK_FULL_CHARS);
    if (short && call.args.detail === undefined) notes.push('Shown short: the changes are large. Plan fewer items, or give detail "full", to see the diffs.');
    // (short: the warnings of the changes are not in the rows, so they are in the notes)
    const rows = short ? fullRows.map((r, n) => ({ ...r, changes: [], notes: [...r.notes, ...warningsOf(prepared[n]!.details)] })) : fullRows;
    const shortItems = prepared
      .map((p) => `  ${p.label}: ${p.details.length} change(s)${lineCounts(p.details)}${[...p.notes.filter((n) => !n.startsWith('Business rules are saved as drafts')), ...warningsOf(p.details)].map((n) => `\n    ${n}`).join('')}`)
      .join('\n');
    const overview = short
      ? `Requested changes of ${rows.length} item(s) (short):\n${shortItems}\n\n${shortOverview(outcome.entries)}${notes.length ? `\n\n${notes.join('\n')}` : ''}`
      : `Requested changes of ${rows.length} item(s):\n${itemText}\n\n${outcome.overview}${notes.length ? `\n\n${notes.join('\n')}` : ''}`;
    const entries = short ? outcome.entries.map((e) => ({ ...e, details: e.status === 'note' || e.status === 'skip' ? e.details : [] })) : outcome.entries;
    const structured = { planId: outcome.planId, expiresAt: outcome.expiresAt, items: rows, entries, choices: outcome.choices, overview, notes };
    const content = [{ type: 'text' as const, text: overview }];
    const what = `${rows.length} item(s) changed in bulk`;
    if (outcome.open.length) {
      return { summary: `${what}: ${outcome.open.length} special case(s) need a choice before the plan (see choices). Ask the user, or pass the defaults in answers, and plan again.`, structured, content };
    }
    if (!outcome.planId) return { summary: `${what}: nothing to do (the items are already so; see the overview).`, structured, content };
    return { summary: `Plan ${outcome.planId} (valid 30 minutes): ${what}, ${outcome.toDo} to do. Run it with helloid_apply_plan.`, structured, content };
  },
});

// ---------------------------------------------------------------------------------------------
// Copy between environments

const copyItemInput = z.object({
  kind: kindInput,
  id: z.string().optional().describe('The item\'s ID in the source environment'),
  name: z.string().optional().describe('The item\'s name in the source environment, instead of id'),
});

export const planCopy = defineTool({
  name: 'helloid_plan_copy',
  title: 'Plan copying items to another environment',
  description:
    'Plans copying items from one environment to another, entirely inside the server: reads the items\' exports in the source ' +
    '(as helloid_get_* gives them, secrets masked) and plans their import into the target with the planner of helloid_plan_import ' +
    '("Overwrite all": what matches by ID, else by name, is overwritten; the rest is made new, disabled where it can be switched on; ' +
    'business rules as drafts). A target system is copied with its notifications (they are in its export). Secrets are never ' +
    'copied: items that exist in the target keep their secrets, new items get empty secrets (set them in the target). Returns the ' +
    'overview and a plan ID for helloid_apply_plan with environment = the target (valid 30 minutes, this MCP session only). Writes ' +
    'nothing. Needs mode "read" for the source and mode "plan" for the target (applying needs "write"), logged in to both.',
  access: 'none',
  environment: false,
  input: {
    sourceEnvironment: z.string().min(1).describe('The environment to copy from'),
    targetEnvironment: z.string().min(1).describe('The environment to copy to'),
    items: z.array(copyItemInput).min(1).describe('The items to copy (several allowed)'),
    answers: answersInput,
  },
  output: {
    ...planOutputBase,
    sourceEnvironment: z.string(),
    targetEnvironment: z.string().describe('Apply the plan with helloid_apply_plan in this environment'),
    items: z.array(z.object({ kind: z.string(), id: z.string().nullable(), name: z.string().nullable() })).describe('What was read in the source'),
    skipped: z.array(z.string()),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(call, context) {
    const { sourceEnvironment, targetEnvironment } = call.args;
    if (sourceEnvironment === targetEnvironment) throw new Error('sourceEnvironment and targetEnvironment are the same: use helloid_plan_edit to change an item.');
    const source = environmentWithAccess(context, sourceEnvironment, 'read');
    const target: ResolvedEnvironment = environmentWithAccess(context, targetEnvironment, 'plan');
    const { trace } = callTrace(context, call, 'helloid_plan_copy', { label: `${sourceEnvironment} -> ${targetEnvironment}` });
    const reader = new ItemReader(exporterForEnvironment(source, context, call.signal, true, trace));
    const input: InputFile[] = [];
    const items: Array<{ kind: CanonicalKind; id: string | null; name: string | null }> = [];
    const notes: string[] = [
      'Secrets are masked in the exports: items that exist in the target keep their own secrets; new items get empty secrets (set them in the target).',
    ];
    for (const [n, wanted] of call.args.items.entries()) {
      const kind = canonicalKind(wanted.kind as ItemKind);
      const def = KINDS[kind];
      const item = await reader.find(kind, { id: wanted.id, name: wanted.name });
      const doc = await reader.read(kind, item);
      items.push({ kind, id: item.id, name: item.name });
      input.push({ name: `${def.label} "${item.name ?? def.label}" (item ${n + 1})`, content: def.file(doc) });
      if (kind === 'businessRule' && doc?.rule?.hasDraft === true) {
        notes.push(`Business rule "${item.name}" has an unpublished draft in '${sourceEnvironment}': its export (as the userscript's) is what is copied.`);
      }
      if (kind === 'targetSystem') notes.push(`Target system "${item.name}" is copied with its notifications and its business rule links (rules found by ID in the target).`);
    }
    if (items.some((i) => i.kind === 'businessRule')) notes.push('Business rules are saved as drafts in the target: publish them with helloid_plan_publish_rule.');
    const holder: PlannerHolder = { signal: call.signal as AbortSignal | undefined, trace, memo: new Map() };
    const env = plannerEnv(target, context, holder);
    const { files, skipped, kinds } = classifyFiles(input, env);
    if (!files.length) throw new Error(`Nothing the import takes: ${skipped.join('; ')}`);
    const closing =
      (skipped.length ? `\n\nSkipped:\n${skipped.map((s) => `  - ${s}`).join('\n')}` : '') + `\n\n${notes.join('\n')}`;
    const outcome = await planFilesInto({
      environment: target,
      sessionId: call.sessionId,
      context,
      env,
      holder,
      files,
      kinds,
      answers: call.args.answers ?? {},
      closing,
      intro: `Copy from '${sourceEnvironment}' to '${targetEnvironment}'. ⏳ will be done, ✅ already as in the source, ⚠️ will be done with a note, ❌ will not be done. Nothing is written before helloid_apply_plan runs this plan in '${targetEnvironment}'.`,
    });
    const structured = {
      planId: outcome.planId,
      expiresAt: outcome.expiresAt,
      sourceEnvironment,
      targetEnvironment,
      items,
      entries: outcome.entries,
      choices: outcome.choices,
      skipped,
      overview: outcome.overview,
      notes,
    };
    const content = [{ type: 'text' as const, text: outcome.overview }];
    const what = `copy ${items.length} item(s) from '${sourceEnvironment}' to '${targetEnvironment}'`;
    if (outcome.open.length) {
      return {
        summary: `To ${what}, ${outcome.open.length} special case(s) need a choice (see choices). Ask the user, or pass the defaults in answers, and plan again.`,
        structured,
        content,
      };
    }
    if (!outcome.planId) return { summary: `Nothing to do to ${what}: the target already has them so, or they will not be done (see the overview).`, structured, content };
    return {
      summary: `Plan ${outcome.planId} (valid 30 minutes): ${what}, ${outcome.toDo} item(s) to do. Run it with helloid_apply_plan with environment '${targetEnvironment}'.`,
      structured,
      content,
    };
  },
});

export const editTools: ToolGroup = [planEdit, planBulkEdit, planCopy];

