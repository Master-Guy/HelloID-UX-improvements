// Business rules in bulk: publishing many drafts at once (helloid_plan_bulk_publish_rule and
// helloid_apply_bulk_publish_rule) and reading many rules (helloid_get_business_rules).
//
// Publishing uses HelloID's own bulk publish, as its Business rules page does it (recorded, see
// RULE_PATHS): the change IDs of the drafts in one request (rules/for-selection), HelloID's summary
// of each draft (as the single publish reads it, but a few at a time), and one PUT rules/bulk-publish
// with every rule's change ID. All or nothing: the plan is only made when every rule can be
// published, and the apply checks again, before anything is sent, that no rule changed.

import { z } from 'zod';
import { mapLimit, READ_CONCURRENCY } from '../concurrency.ts';
import { ACTION_PATHS, GATEWAY, RULE_PATHS } from '../helloid/endpoints.ts';
import type { RequestTrace } from '../helloid/client.ts';
import { RefusedError, requireRevokingRulePublish } from '../safety.ts';
import { detailInput, nameFilter, nameFilterInput, nameList, refusedAll } from './bulk.ts';
import type { AppContext } from './context.ts';
import { callTrace, defineTool, readAnnotations, type ResolvedEnvironment, type ToolGroup } from './helpers.ts';
import { after, choiceNeeded, CHOICE_TEXT, type PublishSummary, REMOVED_ENTITLEMENTS, type RemovedEntitlements, toSummary } from './rule-publish.ts';
import { readRulesOverview } from './rules.ts';

type Any = any;

export const BULK_PUBLISH_PLAN_KIND = 'bulk-publish-rule';
/** The most rules one bulk publish plan takes. */
export const MAX_BULK_PUBLISH = 50;
/** The most rules helloid_get_business_rules reads in one call. */
export const MAX_BULK_READ = 50;

/** A rule's draft as the plan and the apply read it. */
interface DraftState {
  ruleId: string;
  name: string;
  changeId: string;
  summary: PublishSummary;
}

/** What is fingerprinted per rule: apply refuses when any of it changed since the plan. */
const fingerprinted = (state: DraftState) => ({ name: state.name, changeId: state.changeId, summary: state.summary });

interface Reader {
  environment: ResolvedEnvironment;
  now: () => number;
  signal: AbortSignal;
  trace: RequestTrace;
}

/** The rules overview, once: the names of the rules, and whether they have a draft. */
const overviewOf = (reader: Reader) => readRulesOverview(reader.environment, reader.now, reader.signal);

/**
 * The drafts of rules: their change IDs in one request, then HelloID's summary of each (a few at a
 * time). A rule HelloID gives no change ID for is not in the answer.
 */
async function readDrafts(reader: Reader, rows: Any[], ruleIds: string[]): Promise<Map<string, DraftState>> {
  const { client } = reader.environment;
  const names = new Map<string, string>(rows.map((r: Any) => [String(r?.ruleId), String(r?.name ?? '')]));
  const selection = await client.gatewayJson<Any>({
    method: 'POST',
    path: RULE_PATHS.forSelection,
    body: { search: '', published: false, draft: true, includeRuleIds: true, ruleIds },
    signal: reader.signal,
    trace: reader.trace,
  });
  const changeIds = new Map<string, string>();
  for (const entry of Array.isArray(selection) ? selection : []) {
    if (typeof entry?.ruleId === 'string' && typeof entry?.changeId === 'string' && entry.changeId) changeIds.set(entry.ruleId, entry.changeId);
  }
  const found = ruleIds.filter((id) => changeIds.has(id));
  const read = await mapLimit(found, READ_CONCURRENCY, async (ruleId) => {
    const changeId = changeIds.get(ruleId)!;
    const raw = await client.gatewayJson<Any>({ path: RULE_PATHS.publishSummary(ruleId, changeId), signal: reader.signal, trace: reader.trace });
    return { ruleId, name: names.get(ruleId) ?? '', changeId, summary: toSummary(raw) } satisfies DraftState;
  });
  return new Map(read.map((state) => [state.ruleId, state]));
}

const countsOutput = z.object({ current: z.number(), added: z.number(), removed: z.number(), after: z.number() });

const countsOf = (c: { current: number; added: number; removed: number }) => ({ ...c, after: after(c) });

// ---------------------------------------------------------------------------------------------
// Plan

interface BulkPublishPlanData {
  rules: Array<{ ruleId: string; name: string }>;
  /** Whether any rule takes entitlements away (so a choice was needed). */
  needsChoice: boolean;
  choice: RemovedEntitlements | null;
}

export const planBulkPublishRule = defineTool({
  name: 'helloid_plan_bulk_publish_rule',
  title: 'Plan publishing several business rules',
  description:
    'Plans publishing the drafts of several business rules in one go, with HelloID\'s own bulk publish (a fraction of a second for ' +
    `the lot, instead of two calls per rule with helloid_plan_publish_rule). Up to ${MAX_BULK_PUBLISH} rules per plan. Select the ` +
    'rules one of two ways: ruleIds (a list; the safest) or filter {nameContains and/or nameRegex}: every rule that has a draft ' +
    'and a matching name (check the list in the plan before applying). Reads each rule\'s draft change and HelloID\'s summary of ' +
    'what publishing it does (persons and entitlements: current, added, removed). ALL OR NOTHING: when any rule cannot be ' +
    'published (not found, no draft, ...), NO plan is made and the error lists every problem. When any rule takes entitlements ' +
    `away (entitlements removed, or persons out of scope), removedEntitlements is required once for all of them: ${CHOICE_TEXT} ` +
    'Rules that take nothing away are not affected by it. Returns the rules with their counts and a plan ID for ' +
    'helloid_apply_bulk_publish_rule (valid 30 minutes, this MCP session only), which needs confirmCount. Publishes nothing. ' +
    'Needs mode "write".',
  access: 'write',
  environment: true,
  input: {
    ruleIds: z.array(z.string().min(1)).min(1).optional().describe('The rules to publish (helloid_list_business_rules); each must have a draft'),
    filter: nameFilterInput.optional().describe('Instead of ruleIds: every rule with a draft whose name matches'),
    removedEntitlements: z
      .enum(REMOVED_ENTITLEMENTS)
      .optional()
      .describe(`Required once when any rule takes entitlements away; not needed otherwise. ${CHOICE_TEXT}`),
    detail: detailInput,
  },
  output: {
    planId: z.string(),
    expiresAt: z.string(),
    count: z.number().describe('The number of rules in the plan: helloid_apply_bulk_publish_rule needs it as confirmCount'),
    removedEntitlementsChoice: z.enum(REMOVED_ENTITLEMENTS).nullable().describe('revoke or unmanaged; null when no rule takes entitlements away'),
    rules: z.array(
      z.object({
        ruleId: z.string(),
        name: z.string(),
        changeId: z.string(),
        persons: countsOutput,
        entitlements: countsOutput,
        addedEntitlements: z.array(z.string()).describe('Names; empty in short detail'),
        removedEntitlements: z.array(z.string()).describe('Names; empty in short detail'),
        choiceNeeded: z.boolean().describe('Whether publishing this rule takes entitlements away'),
      }),
    ),
    warnings: z.array(z.string()),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(call, context) {
    const { ruleIds, filter, removedEntitlements, detail } = call.args;
    if (!ruleIds && !filter) throw new Error('Select the rules: give ruleIds (a list) or filter.');
    if (ruleIds && filter) throw new Error('Give ruleIds or filter, not both.');
    const environment = call.environment;
    const { trace } = callTrace(context, call, 'helloid_plan_bulk_publish_rule');
    const reader: Reader = { environment, now: context.now, signal: call.signal, trace };
    const rows = await overviewOf(reader);
    const byId = new Map<string, Any>(rows.map((r: Any) => [String(r?.ruleId), r]));
    const problems: string[] = [];
    const ids: string[] = [];
    if (filter) {
      const matches = nameFilter(filter);
      ids.push(...rows.filter((r: Any) => r?.hasDraft === true && matches(r?.name ?? null)).map((r: Any) => String(r.ruleId)));
      if (!ids.length) throw new Error(`No business rule with a draft matches the filter (of ${rows.length} rules).`);
      if (ids.length > MAX_BULK_PUBLISH) {
        throw new Error(`${ids.length} rules with a draft match the filter; one plan takes at most ${MAX_BULK_PUBLISH}. Narrow the filter or use ruleIds.`);
      }
    } else {
      if (ruleIds!.length > MAX_BULK_PUBLISH) throw new Error(`${ruleIds!.length} rules; one plan takes at most ${MAX_BULK_PUBLISH}. Split them over several plans.`);
      const seen = new Set<string>();
      for (const id of ruleIds!) {
        const row = byId.get(id);
        if (seen.has(id)) problems.push(`${row ? `"${row.name}" ` : ''}(${id}): listed more than once`);
        else if (!row) problems.push(`(${id}): there is no business rule with this ID in '${environment.name}'`);
        else if (row.hasDraft !== true) problems.push(`"${row.name}" (${id}): has no draft, so there is nothing to publish`);
        else ids.push(id);
        seen.add(id);
      }
    }
    const states = ids.length ? await readDrafts(reader, rows, ids) : new Map<string, DraftState>();
    for (const id of ids) {
      if (!states.has(id)) problems.push(`"${byId.get(id)?.name ?? id}" (${id}): HelloID gives no draft change for it, so there is nothing to publish`);
    }
    const needing = ids.map((id) => states.get(id)).filter((s): s is DraftState => s !== undefined && choiceNeeded(s.summary));
    if (needing.length && removedEntitlements === undefined) {
      problems.push(`${needing.length} rule(s) take entitlements away (${nameList(needing.map((s) => s.name))}), so removedEntitlements is required. ${CHOICE_TEXT}`);
    }
    if (problems.length) throw refusedAll(problems);
    const choice = needing.length ? (removedEntitlements ?? null) : null;
    if (choice === 'revoke') requireRevokingRulePublish(environment.name, environment.config);

    const warnings: string[] = [];
    if (choice === 'revoke') warnings.push(`${needing.length} rule(s) take entitlements away: at the next enforcement HelloID takes them from the persons, unless another rule grants them`);
    if (choice === 'unmanaged') warnings.push(`${needing.length} rule(s) take entitlements away: the persons keep them, no longer managed by the rule`);
    if (removedEntitlements !== undefined && !needing.length) warnings.push(`removedEntitlements "${removedEntitlements}" is not used: no rule takes entitlements away`);
    const ordered = ids.map((id) => states.get(id)!);
    const plan = context.plans.create<BulkPublishPlanData>({
      environment: environment.name,
      sessionId: call.sessionId,
      kind: BULK_PUBLISH_PLAN_KIND,
      items: Object.fromEntries(ordered.map((s) => [`rule:${s.ruleId}`, fingerprinted(s)])),
      data: { rules: ordered.map((s) => ({ ruleId: s.ruleId, name: s.name })), needsChoice: needing.length > 0, choice },
    });
    const rules = ordered.map((s) => ({
      ruleId: s.ruleId,
      name: s.name,
      changeId: s.changeId,
      persons: countsOf(s.summary.personCounts),
      entitlements: countsOf(s.summary.entitlementCounts),
      addedEntitlements: detail === 'full' ? (s.summary.addedEntitlements ?? []) : [],
      removedEntitlements: detail === 'full' ? (s.summary.removedEntitlements ?? []) : [],
      choiceNeeded: choiceNeeded(s.summary),
    }));
    const lines = rules.map(
      (r) =>
        `  "${r.name}": persons ${r.persons.current} -> ${r.persons.after}, entitlements ${r.entitlements.current} -> ${r.entitlements.after} ` +
        `(+${r.entitlements.added} -${r.entitlements.removed})${r.choiceNeeded ? ' [takes entitlements away]' : ''}`,
    );
    return {
      summary:
        `Plan ${plan.id} (valid 30 minutes): publish ${rules.length} business rule(s)${choice ? `; removed entitlements: ${choice}` : ''}. ` +
        `${warnings.length ? `${warnings.join('; ')}. ` : ''}Run it with helloid_apply_bulk_publish_rule, with confirmCount ${rules.length}.` +
        (detail === 'full' ? `\n${lines.join('\n')}` : ''),
      structured: { planId: plan.id, expiresAt: new Date(plan.expiresAt).toISOString(), count: rules.length, removedEntitlementsChoice: choice, rules, warnings },
    };
  },
});

// ---------------------------------------------------------------------------------------------
// Apply

export const applyBulkPublishRule = defineTool({
  name: 'helloid_apply_bulk_publish_rule',
  title: 'Publish several business rules (apply a bulk publish plan)',
  description:
    'PUBLISHES the drafts of several business rules in HelloID, for real: their new conditions and entitlements take effect (HelloID ' +
    'grants and, with "revoke", takes away entitlements at the next enforcement). Runs a plan of helloid_plan_bulk_publish_rule: reads ' +
    'every rule\'s draft and summary again and refuses, before anything is sent, when any changed since the plan ("plan again"); ' +
    'refuses unless confirmCount is the number of rules in the plan; then sends HelloID\'s bulk publish and reads every rule back. ' +
    'When any rule is not published afterwards the call fails and says which (HelloID has no rollback: the others stay published). ' +
    'A plan runs at most once, only in the MCP session that made it, within 30 minutes. Each rule before and after is written to ' +
    'the audit log. Needs mode "write"; "revoke" also needs allowRevokingRulePublish.',
  access: 'write',
  environment: true,
  input: {
    planId: z.string().min(1).describe('The plan ID from helloid_plan_bulk_publish_rule'),
    confirmCount: z.number().int().min(1).describe('The number of rules in the plan (as the plan shows it); anything else is refused'),
  },
  output: {
    count: z.number(),
    published: z.number().describe('Rules read back as published without a draft'),
    rules: z.array(z.object({ ruleId: z.string(), name: z.string(), status: z.enum(['published', 'failed']), reason: z.string().nullable() })),
    successCount: z.number().nullable().describe('HelloID\'s own count'),
    orphanedEntitlements: z.boolean().nullable().describe('HelloID\'s check after publishing; null when it could not be read'),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async handler(call, context) {
    const environment = call.environment;
    const { client } = environment;
    return context.locks.run(environment.name, async () => {
      const plan = context.plans.get<BulkPublishPlanData>(call.args.planId, { environment: environment.name, sessionId: call.sessionId, kind: BULK_PUBLISH_PLAN_KIND });
      const { rules, needsChoice, choice } = plan.data;
      if (call.args.confirmCount !== rules.length) {
        throw new RefusedError(`Refused: confirmCount ${call.args.confirmCount} is not the number of rules in the plan (${rules.length}). Nothing was published.`);
      }
      const { trace, say } = callTrace(context, call, 'helloid_apply_bulk_publish_rule');
      const reader: Reader = { environment, now: context.now, signal: call.signal, trace };
      say('checking that nothing changed since the plan');
      const ids = rules.map((r) => r.ruleId);
      const states = await readDrafts(reader, await overviewOf(reader), ids);
      context.plans.verify(plan, Object.fromEntries([...states.values()].map((s) => [`rule:${s.ruleId}`, fingerprinted(s)])));
      if (needsChoice && choice === 'revoke') requireRevokingRulePublish(environment.name, environment.config);
      context.plans.markApplied(plan);

      const readRules = (cachebust: boolean) =>
        mapLimit(ids, READ_CONCURRENCY, (ruleId) =>
          client
            .gatewayJson<Any>({ path: GATEWAY.rule(ruleId), ...(cachebust ? { query: { cachebust: context.now() } } : {}), signal: call.signal, trace })
            .catch(() => null),
        );
      const before = await readRules(false);
      say(`publishing ${ids.length} rule(s)`);
      let answer: Any = null;
      let failure: unknown;
      try {
        answer = await client.gatewayJson<Any>({
          method: 'PUT',
          path: RULE_PATHS.bulkPublish,
          body: { rules: Object.fromEntries(ids.map((id) => [id, states.get(id)!.changeId])), unmanageRemovedEntitlements: choice !== 'revoke' },
          signal: call.signal,
          trace,
        });
      } catch (error) {
        failure = error;
      }
      const read = await readRules(true);
      call.recordChanges(rules.map((r, i) => ({ item: `business rule "${r.name}" (${r.ruleId})`, before: before[i], after: read[i] })));
      if (failure) throw failure;

      const invalid: Record<string, unknown> = { ...(answer?.invalidRules ?? {}), ...(answer?.rulesWithMismatchedChangeId ?? {}) };
      const failedIds = new Set<string>(Array.isArray(answer?.failedRuleIds) ? answer.failedRuleIds.map(String) : []);
      const results = rules.map((r, i) => {
        const now = read[i];
        const ok = now?.published === true && now?.hasDraft !== true && !failedIds.has(r.ruleId) && !(r.ruleId in invalid);
        const reason = ok
          ? null
          : r.ruleId in invalid
            ? String(typeof invalid[r.ruleId] === 'string' ? invalid[r.ruleId] : JSON.stringify(invalid[r.ruleId]))
            : failedIds.has(r.ruleId)
              ? 'HelloID reports the publish of this rule as failed'
              : now === null
                ? 'the rule could not be read back'
                : 'the rule is not published, or still has a draft';
        return { ruleId: r.ruleId, name: r.name, status: ok ? ('published' as const) : ('failed' as const), reason };
      });
      const failed = results.filter((r) => r.status === 'failed');
      if (failed.length) {
        throw new Error(
          `${failed.length} of ${results.length} rule(s) are not published (HelloID has no rollback: the others stay published). ` +
            `Not published: ${failed.map((r) => `"${r.name}" (${r.reason})`).join('; ')}. Published: ${nameList(results.filter((r) => r.status === 'published').map((r) => r.name))}.`,
        );
      }
      const orphaned = await client
        .gatewayJson<unknown>({ path: ACTION_PATHS.orphanedAny, signal: call.signal, trace })
        .then((value) => (typeof value === 'boolean' ? value : null))
        .catch(() => null);
      const how = choice === 'revoke' ? ' (removed entitlements: revoke)' : choice === 'unmanaged' ? ' (removed entitlements: unmanaged)' : '';
      return {
        summary:
          `Published ${results.length} business rule(s)${how}.` +
          (orphaned === true ? ' HelloID now has orphaned entitlements (see helloid_check_health).' : orphaned === false ? ' No orphaned entitlements.' : ''),
        structured: {
          count: results.length,
          published: results.length,
          rules: results,
          successCount: typeof answer?.successCount === 'number' ? answer.successCount : null,
          orphanedEntitlements: orphaned,
        },
      };
    });
  },
});

// ---------------------------------------------------------------------------------------------
// Read many

export const getBusinessRules = defineTool({
  name: 'helloid_get_business_rules',
  title: 'Get several business rules',
  description:
    `Gets up to ${MAX_BULK_READ} business rules in one call, a few at a time (instead of one helloid_get_business_rule call each): ` +
    'each rule as HelloID gives it (conditions, entitlements and its draft), or a short row: name, published, hasDraft, changeId and ' +
    'the number of entitlements (and of the draft\'s). A rule that is not there is reported in its row, it does not fail the call. ' +
    'Changes nothing. Works in every mode.',
  access: 'read',
  environment: true,
  input: {
    ruleIds: z.array(z.string().min(1)).min(1).max(MAX_BULK_READ).describe('The rules (helloid_list_business_rules)'),
    detail: z
      .enum(['full', 'short'])
      .default('short')
      .describe('short (default): name, state and counts. full: each rule with its conditions and entitlements (large: ask only for the rules that need it)'),
  },
  output: {
    count: z.number(),
    found: z.number(),
    rules: z.array(
      z.object({
        ruleId: z.string(),
        found: z.boolean(),
        error: z.string().nullable().describe('Why the rule could not be read (not found, or HelloID\'s answer)'),
        name: z.string().nullable(),
        published: z.boolean().nullable(),
        hasDraft: z.boolean().nullable(),
        changeId: z.string().nullable(),
        entitlementCount: z.number().nullable(),
        draftEntitlementCount: z.number().nullable(),
        rule: z.record(z.string(), z.unknown()).nullable().describe('The rule as HelloID gives it; null in short detail'),
      }),
    ),
  },
  annotations: readAnnotations,
  async handler(call, context) {
    const { client } = call.environment;
    const { trace } = callTrace(context, call, 'helloid_get_business_rules');
    const rules = await mapLimit(call.args.ruleIds, READ_CONCURRENCY, async (ruleId) => {
      const empty = { ruleId, found: false, name: null, published: null, hasDraft: null, changeId: null, entitlementCount: null, draftEntitlementCount: null, rule: null };
      try {
        const rule = await client.gatewayJson<Any>({ path: GATEWAY.rule(ruleId), signal: call.signal, trace });
        return {
          ...empty,
          found: true,
          error: null,
          name: typeof rule?.name === 'string' ? rule.name : null,
          published: typeof rule?.published === 'boolean' ? rule.published : null,
          hasDraft: typeof rule?.hasDraft === 'boolean' ? rule.hasDraft : null,
          changeId: typeof rule?.changeId === 'string' ? rule.changeId : null,
          entitlementCount: Array.isArray(rule?.entitlements) ? rule.entitlements.length : null,
          draftEntitlementCount: Array.isArray(rule?.draft?.entitlements) ? rule.draft.entitlements.length : null,
          rule: call.args.detail === 'full' && rule && typeof rule === 'object' ? (rule as Record<string, unknown>) : null,
        };
      } catch (error) {
        const status = (error as { status?: number }).status;
        return { ...empty, error: status === 404 ? `there is no business rule '${ruleId}'` : `HelloID answered: ${(error as Error).message}` };
      }
    });
    const found = rules.filter((r) => r.found).length;
    return { summary: `${found} of ${rules.length} business rule(s) read.`, structured: { count: rules.length, found, rules } };
  },
});

export const ruleBulkTools: ToolGroup = [planBulkPublishRule, applyBulkPublishRule, getBusinessRules];

// (kept for the delete tools' shared reader)
export type { AppContext };
