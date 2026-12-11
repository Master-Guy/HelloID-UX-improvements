// The labels of business rules (HelloID's "Categories" column): list them, and change them on many
// rules at once in two steps (helloid_plan_rule_labels, helloid_apply_rule_labels).
//
// HelloID keeps a rule's labels as its `categories` (a list of texts); the rules overview gives them
// for every rule, with each rule's changeId. Changing them is HelloID's "general" save of a rule
// (PUT rules/{id}/general with the whole rule), as the import does: it takes effect right away and
// does not touch the draft or the published conditions and entitlements.

import { z } from 'zod';
import { GATEWAY, IMPORT_PATHS } from '../helloid/endpoints.ts';
import { RefusedError } from '../safety.ts';
import { defineTool, page, pageOutput, pageText, pagingInput, readAnnotations, type ResolvedEnvironment, type ToolGroup } from './helpers.ts';
import { readRulesOverview } from './rules.ts';

type Any = any;

export const PLAN_KIND = 'rule-labels';
/** At most this many rules in one plan. */
export const MAX_RULES = 500;
const SAMPLE_RULES = 5;

/** A rule's labels: its categories, as texts (none: an empty list). */
export const labelsOf = (rule: Any): string[] => (Array.isArray(rule?.categories) ? rule.categories.filter((c: unknown) => typeof c === 'string') : []);

const fold = (text: string) => text.trim().toLocaleLowerCase();

/** Every label with the rules that have it, sorted by label (case-insensitively). */
export function collectLabels(rules: Any[]): Array<{ label: string; rules: number; ruleNames: string[] }> {
  const byLabel = new Map<string, string[]>();
  for (const rule of rules) {
    for (const label of new Set(labelsOf(rule))) {
      const names = byLabel.get(label) ?? [];
      names.push(String(rule?.name ?? rule?.ruleId ?? ''));
      byLabel.set(label, names);
    }
  }
  return [...byLabel.entries()]
    .map(([label, names]) => ({ label, rules: names.length, ruleNames: names.slice(0, SAMPLE_RULES) }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }) || a.label.localeCompare(b.label));
}

export const listRuleLabels = defineTool({
  name: 'helloid_list_rule_labels',
  title: 'List the labels of business rules',
  description:
    'Lists the labels of the business rules (HelloID\'s "Categories" column; a rule\'s categories): each label with the number of ' +
    `rules that have it and the names of the first ${SAMPLE_RULES}, in pages, sorted by label. Labels are compared exactly ` +
    '("BePoNO" and "BEPONO" are two labels). search: only labels containing this text (case-insensitive). ' +
    'helloid_list_business_rules with label gives the rules of one label. Changes nothing. Works in every mode.',
  access: 'read',
  environment: true,
  input: {
    search: z.string().optional().describe('Only labels containing this text (case-insensitive)'),
    ...pagingInput,
  },
  output: pageOutput(
    z.object({ label: z.string(), rules: z.number(), ruleNames: z.array(z.string()).describe(`The first ${SAMPLE_RULES} rules with the label`) }),
    'The labels',
  ),
  annotations: readAnnotations,
  async handler(call, context) {
    let labels = collectLabels(await readRulesOverview(call.environment, context.now, call.signal));
    const search = call.args.search?.trim();
    if (search) labels = labels.filter((l) => fold(l.label).includes(fold(search)));
    const result = page(labels, call.args.offset, call.args.limit);
    return { summary: pageText(result, 'label(s)'), structured: result };
  },
});

// ------------------------------------------------------------------------------------------------
// Plan and apply

interface RuleChange {
  ruleId: string;
  name: string;
  before: string[];
  after: string[];
}

interface LabelsPlanData {
  changes: RuleChange[];
}

/** What apply checks again: per rule its changeId and labels (another change of the rule refuses the plan). */
const fingerprinted = (rules: Any[]) =>
  Object.fromEntries(rules.map((r) => [String(r.ruleId), { changeId: r.changeId ?? null, labels: labelsOf(r) }]));

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** The labels of a rule after the change: rename, then remove, then add (no duplicates; the order kept, new ones at the end). */
export function changedLabels(labels: string[], change: { add: string[]; remove: string[]; rename?: { from: string; to: string } }): string[] {
  let result = [...labels];
  if (change.rename) result = result.map((l) => (l === change.rename!.from ? change.rename!.to : l));
  result = result.filter((l) => !change.remove.includes(l));
  for (const label of change.add) result.push(label);
  return [...new Set(result)];
}

const labelList = z.array(z.string().trim().min(1)).default([]);

export const planRuleLabels = defineTool({
  name: 'helloid_plan_rule_labels',
  title: 'Plan changing the labels of business rules',
  description:
    'Plans changing the labels (categories) of business rules. The rules: ruleIds, names (exact) and/or label (every rule that has ' +
    'that label now); at least one. The change: add (labels to give them), remove (labels to take away, exact), rename ({from, to}: ' +
    'only on rules that have "from"; without ruleIds, names or label, every rule with "from"). Applied in that order: rename, remove, ' +
    'add; the other labels stay. Labels are compared exactly. Warnings: a label that no rule has yet while another label differs only ' +
    'in case or spaces (e.g. adding "BEPONO" where rules use "BePoNO"), a label to remove or rename that a rule does not have. Returns ' +
    `per rule the labels before and after (rules that would not change are left out) and a plan ID for helloid_apply_rule_labels ` +
    `(valid 30 minutes, this MCP session only). At most ${MAX_RULES} rules. Changes nothing. Needs mode "plan" or "write".`,
  access: 'plan',
  environment: true,
  input: {
    ruleIds: z.array(z.string().min(1)).default([]).describe('Rule IDs (helloid_list_business_rules)'),
    names: z.array(z.string().min(1)).default([]).describe('Rule names, exactly'),
    label: z.string().min(1).optional().describe('Every rule that has this label now'),
    add: labelList.describe('Labels to add'),
    remove: labelList.describe('Labels to remove (exact)'),
    rename: z
      .object({ from: z.string().trim().min(1), to: z.string().trim().min(1) })
      .optional()
      .describe('Rename a label on the rules that have it'),
  },
  output: {
    planId: z.string().nullable().describe('The plan for helloid_apply_rule_labels; null when nothing would change'),
    expiresAt: z.string().nullable(),
    changes: z.array(z.object({ ruleId: z.string(), name: z.string(), before: z.array(z.string()), after: z.array(z.string()) })),
    unchanged: z.number().describe('Rules selected that already are as asked'),
    warnings: z.array(z.string()),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(call, context) {
    const { ruleIds, names, label, add, remove, rename } = call.args;
    if (!add.length && !remove.length && !rename) throw new RefusedError('Refused: nothing to change: give add, remove or rename.');
    const all = await readRulesOverview(call.environment, context.now, call.signal);
    const warnings: string[] = [];

    // The rules
    const selected = new Map<string, Any>();
    for (const id of ruleIds) {
      const rule = all.find((r) => r?.ruleId === id);
      if (rule) selected.set(id, rule);
      else warnings.push(`there is no rule with ID ${id}`);
    }
    for (const name of names) {
      const found = all.filter((r) => r?.name === name);
      if (!found.length) warnings.push(`there is no rule named ${JSON.stringify(name)}`);
      if (found.length > 1) warnings.push(`${found.length} rules are named ${JSON.stringify(name)}: all of them are included`);
      for (const rule of found) selected.set(rule.ruleId, rule);
    }
    if (label !== undefined) {
      const found = all.filter((r) => labelsOf(r).includes(label));
      if (!found.length) warnings.push(`no rule has the label ${JSON.stringify(label)}`);
      for (const rule of found) selected.set(rule.ruleId, rule);
    }
    if (!ruleIds.length && !names.length && label === undefined) {
      if (!rename) throw new RefusedError('Refused: which rules? Give ruleIds, names or label (only rename may go without: every rule with "from").');
      for (const rule of all.filter((r) => labelsOf(r).includes(rename.from))) selected.set(rule.ruleId, rule);
    }
    if (selected.size > MAX_RULES) throw new RefusedError(`Refused: ${selected.size} rules; at most ${MAX_RULES} in one plan.`);

    // Labels that are new while a similar one exists (a typo or a different case)
    const existing = new Set(all.flatMap(labelsOf));
    // (the labels this plan takes away are not "used": renaming "ENEXIS" to "Enexis" is the fix, not a typo)
    const leaving = new Set([...remove, ...(rename ? [rename.from] : [])]);
    const similar = (wanted: string) => [...existing].filter((e) => e !== wanted && !leaving.has(e) && fold(e) === fold(wanted));
    for (const wanted of [...add, ...(rename ? [rename.to] : [])]) {
      if (existing.has(wanted)) continue;
      const like = similar(wanted);
      warnings.push(
        like.length
          ? `the label ${JSON.stringify(wanted)} is new, but rules use ${like.map((l) => JSON.stringify(l)).join(', ')}: check the spelling`
          : `the label ${JSON.stringify(wanted)} is new (no rule has it yet)`,
      );
    }

    const changes: RuleChange[] = [];
    let unchanged = 0;
    for (const rule of selected.values()) {
      const before = labelsOf(rule);
      for (const gone of remove) if (!before.includes(gone)) warnings.push(`"${rule.name}" has no label ${JSON.stringify(gone)} to remove`);
      if (rename && !before.includes(rename.from)) warnings.push(`"${rule.name}" has no label ${JSON.stringify(rename.from)} to rename`);
      const after = changedLabels(before, { add, remove, rename: rename && before.includes(rename.from) ? rename : undefined });
      if (sameList(before, after)) unchanged++;
      else changes.push({ ruleId: String(rule.ruleId), name: String(rule.name ?? ''), before, after });
    }
    // (one warning per kind of missing label is enough when many rules lack it)
    const uniqueWarnings = [...new Set(warnings)];
    const shortWarnings = uniqueWarnings.length > 50 ? [...uniqueWarnings.slice(0, 50), `... and ${uniqueWarnings.length - 50} more`] : uniqueWarnings;

    if (!changes.length) {
      return {
        summary: `Nothing to change: ${unchanged} rule(s) already as asked.${shortWarnings.length ? ` Warnings: ${shortWarnings.join('; ')}.` : ''}`,
        structured: { planId: null, expiresAt: null, changes, unchanged, warnings: shortWarnings },
      };
    }
    const plan = context.plans.create<LabelsPlanData>({
      environment: call.environment.name,
      sessionId: call.sessionId,
      kind: PLAN_KIND,
      items: fingerprinted(changes.map((c) => selected.get(c.ruleId))),
      data: { changes },
    });
    const lines = changes.slice(0, 20).map((c) => `"${c.name}": [${c.before.join(', ')}] -> [${c.after.join(', ')}]`);
    return {
      summary:
        `Plan ${plan.id} (valid 30 minutes): change the labels of ${changes.length} rule(s)` +
        `${unchanged ? ` (${unchanged} already as asked)` : ''}. ${lines.join('; ')}${changes.length > 20 ? `; ... and ${changes.length - 20} more` : ''}.` +
        `${shortWarnings.length ? ` Warnings: ${shortWarnings.join('; ')}.` : ''} Run it with helloid_apply_rule_labels.`,
      structured: { planId: plan.id, expiresAt: new Date(plan.expiresAt).toISOString(), changes, unchanged, warnings: shortWarnings },
    };
  },
});

async function saveLabels(environment: ResolvedEnvironment, ruleId: string, labels: string[], now: () => number, signal?: AbortSignal) {
  const rule = await environment.client.gatewayJson<Any>({ path: GATEWAY.rule(ruleId), query: { cachebust: now() }, signal });
  await environment.client.gateway({
    method: 'PUT',
    path: `${IMPORT_PATHS.rules}/${encodeURIComponent(ruleId)}/general`,
    body: { ...rule, categories: labels },
    signal,
  });
  const read = await environment.client.gatewayJson<Any>({ path: GATEWAY.rule(ruleId), query: { cachebust: now() }, signal }).catch(() => null);
  return { before: rule, after: read };
}

export const applyRuleLabels = defineTool({
  name: 'helloid_apply_rule_labels',
  title: 'Change the labels of business rules (apply a labels plan)',
  description:
    'CHANGES the labels (categories) of business rules in HelloID, as planned by helloid_plan_rule_labels. Reads the rules again and ' +
    'refuses when any of them changed since the plan ("plan again"). Then saves each rule\'s labels (HelloID\'s save of the rule\'s ' +
    'general settings: it takes effect right away; the conditions, entitlements and draft are not touched), with progress per rule; a ' +
    'failure does not stop the others. A plan runs at most once, only in the MCP session that made it, within 30 minutes. Each rule ' +
    'before and after is written to the audit log. Needs mode "write".',
  access: 'write',
  environment: true,
  input: { planId: z.string().min(1).describe('The plan ID from helloid_plan_rule_labels') },
  output: {
    done: z.number(),
    failed: z.number(),
    rules: z.array(
      z.object({
        ruleId: z.string(),
        name: z.string(),
        labels: z.array(z.string()).nullable().describe('Read back after the save; null when it failed'),
        error: z.string().nullable(),
      }),
    ),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(call, context) {
    const environment = call.environment;
    return context.locks.run(environment.name, async () => {
      const plan = context.plans.get<LabelsPlanData>(call.args.planId, { environment: environment.name, sessionId: call.sessionId, kind: PLAN_KIND });
      const { changes } = plan.data;
      const all = await readRulesOverview(environment, context.now, call.signal);
      const current = changes.map((c) => all.find((r) => r?.ruleId === c.ruleId) ?? { ruleId: c.ruleId, changeId: 'gone', categories: [] });
      context.plans.verify(plan, fingerprinted(current));
      context.plans.markApplied(plan);

      const rules: Array<{ ruleId: string; name: string; labels: string[] | null; error: string | null }> = [];
      let done = 0;
      for (const [index, change] of changes.entries()) {
        await call.progress(index, `${index} of ${changes.length}: "${change.name}"`);
        const label = `business rule "${change.name}" (${change.ruleId}): labels`;
        try {
          const { before, after } = await saveLabels(environment, change.ruleId, change.after, context.now, call.signal);
          call.recordChanges([{ item: label, before, after }]);
          const labels = after ? labelsOf(after) : null;
          rules.push({ ruleId: change.ruleId, name: change.name, labels, error: labels && !sameList(labels, change.after) ? 'read back differs from the plan' : null });
          done++;
        } catch (error) {
          if (call.signal?.aborted) throw error;
          rules.push({ ruleId: change.ruleId, name: change.name, labels: null, error: error instanceof Error ? error.message : String(error) });
        }
      }
      await call.progress(changes.length, 'done');
      const failed = rules.filter((r) => r.error !== null).length;
      return {
        summary:
          `Labels saved on ${done} of ${changes.length} rule(s)${failed ? `; ${failed} failed or differ: ${rules.filter((r) => r.error).map((r) => `"${r.name}": ${r.error}`).join('; ')}` : ''}.`,
        structured: { done, failed, rules },
      };
    });
  },
});

export const ruleLabelTools: ToolGroup = [listRuleLabels, planRuleLabels, applyRuleLabels];
