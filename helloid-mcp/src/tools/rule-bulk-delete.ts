// helloid_plan_bulk_delete and helloid_apply_bulk_delete: deleting several business rules in one
// plan. Only business rules, and only where the environment has allowBulkDelete (besides
// allowDelete): deleting is for real and cannot be undone, so the bulk version is a separate switch.
// All or nothing when planning (every problem is listed, no plan is made); apply reads every rule
// again, refuses when any changed, wants the exact names of all of them, and deletes one by one,
// stopping at the first failure (HelloID has no rollback, so the rules before it stay deleted).

import { z } from 'zod';
import { mapLimit, READ_CONCURRENCY } from '../concurrency.ts';
import { HelloIdHttpError } from '../helloid/client.ts';
import { DELETE_PATHS, GATEWAY } from '../helloid/endpoints.ts';
import { rowsOf } from '../helloid/exports.ts';
import { RefusedError, requireRevokingRuleDelete } from '../safety.ts';
import { detailInput, nameFilter, nameFilterInput, nameList, refusedAll } from './bulk.ts';
import { RULE_ENTITLEMENTS, RULE_PERSONS_TAKE, type RuleEntitlements } from './delete.ts';
import { callTrace, defineTool, type ResolvedEnvironment, type ToolGroup } from './helpers.ts';
import { readRulesOverview } from './rules.ts';
import type { RequestTrace } from '../helloid/client.ts';

type Any = any;

export const BULK_DELETE_PLAN_KIND = 'bulk-delete-rule';
/** The most rules one bulk delete plan takes. */
export const MAX_BULK_DELETE = 25;

interface Reader {
  environment: ResolvedEnvironment;
  now: () => number;
  signal: AbortSignal;
  trace: RequestTrace;
}

/** A rule as the plan and the apply read it. */
interface RuleState {
  ruleId: string;
  name: string;
  published: boolean;
  hasDraft: boolean;
  /** The rule as HelloID gives it (fingerprinted, and the audit's "before"). */
  rule: Any;
  persons: number;
}

async function readRules(reader: Reader, rows: Any[], ids: string[]): Promise<Array<RuleState | undefined>> {
  const { client } = reader.environment;
  const byId = new Map<string, Any>(rows.map((r: Any) => [String(r?.ruleId), r]));
  return mapLimit(ids, READ_CONCURRENCY, async (ruleId) => {
    const row = byId.get(ruleId);
    if (!row) return undefined;
    const [rule, answer] = await Promise.all([
      client.gatewayJson<Any>({ path: GATEWAY.rule(ruleId), signal: reader.signal, trace: reader.trace }),
      client
        .gatewayJson<Any>({ path: GATEWAY.ruleResultPersons(ruleId), query: { skip: 0, take: RULE_PERSONS_TAKE }, signal: reader.signal, trace: reader.trace })
        // (a rule that was never evaluated has no result: HelloID answers 404, which means no persons)
        .catch((e) => {
          if (e instanceof HelloIdHttpError && e.status === 404) return null;
          throw e;
        }),
    ]);
    const persons = typeof answer?.totalRowCount === 'number' ? answer.totalRowCount : rowsOf(answer).length;
    return {
      ruleId,
      name: String(row.name ?? rule?.name ?? ''),
      published: typeof row.published === 'boolean' ? row.published : rule?.published === true,
      hasDraft: typeof row.hasDraft === 'boolean' ? row.hasDraft : rule?.hasDraft === true,
      rule,
      persons,
    } satisfies RuleState;
  });
}

const fingerprinted = (s: RuleState) => ({ rule: s.rule, published: s.published, hasDraft: s.hasDraft, personsInRuleLastEvaluation: s.persons });

interface BulkDeletePlanData {
  rules: Array<{ ruleId: string; name: string; published: boolean }>;
  choice: RuleEntitlements | null;
}

export const planBulkDelete = defineTool({
  name: 'helloid_plan_bulk_delete',
  title: 'Plan deleting several business rules',
  description:
    `Plans deleting several business rules (up to ${MAX_BULK_DELETE}) in one plan: only business rules, and only in an environment with ` +
    'allowBulkDelete (besides allowDelete); everything else is deleted one by one with helloid_plan_delete. Select the rules one of ' +
    'two ways: ruleIds (a list; the safest) or filter {nameContains and/or nameRegex} (every rule whose name matches: check the ' +
    'list in the plan, and the user\'s wish, before applying). Reads each rule and the persons in it at the last evaluation. ' +
    'ALL OR NOTHING: when any rule cannot be deleted (not found, listed twice, ...), NO plan is made and the error lists every ' +
    'problem. When any rule is published, ruleEntitlements is required once for all of them, with no default (ask the user): ' +
    '"unmanaged" (mark their entitlements as unmanaged) or "revoke" (revoke them; also needs allowRevokingRuleDelete). Draft-only ' +
    'rules need none. Returns the rules, what each is, and a plan ID for helloid_apply_bulk_delete (valid 30 minutes, this MCP ' +
    'session only), which needs the names of all of them. Deletes nothing. Needs mode "write", allowDelete and allowBulkDelete.',
  access: 'bulkDelete',
  environment: true,
  input: {
    ruleIds: z.array(z.string().min(1)).min(1).optional().describe('The rules to delete (helloid_list_business_rules)'),
    filter: nameFilterInput.optional().describe('Instead of ruleIds: every rule whose name matches'),
    ruleEntitlements: z
      .enum(RULE_ENTITLEMENTS)
      .optional()
      .describe('Required when any rule is published (no default; ask the user): unmanaged, or revoke (needs allowRevokingRuleDelete)'),
    detail: detailInput,
  },
  output: {
    planId: z.string(),
    expiresAt: z.string(),
    count: z.number(),
    ruleEntitlements: z.enum(RULE_ENTITLEMENTS).nullable().describe('null when every rule is a draft only'),
    confirmNames: z.array(z.string()).describe('The names helloid_apply_bulk_delete needs as confirmNames, exactly (any order)'),
    rules: z.array(
      z.object({
        ruleId: z.string(),
        name: z.string(),
        published: z.boolean(),
        hasDraft: z.boolean(),
        personsInRuleLastEvaluation: z.number(),
        entitlementCount: z.number().nullable().describe('Omitted detail in short: null'),
      }),
    ),
    warnings: z.array(z.string()),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(call, context) {
    const { ruleIds, filter, ruleEntitlements, detail } = call.args;
    if (!ruleIds && !filter) throw new Error('Select the rules: give ruleIds (a list) or filter.');
    if (ruleIds && filter) throw new Error('Give ruleIds or filter, not both.');
    const environment = call.environment;
    const { trace } = callTrace(context, call, 'helloid_plan_bulk_delete');
    const reader: Reader = { environment, now: context.now, signal: call.signal, trace };
    const rows = await readRulesOverview(environment, context.now, call.signal);
    const byId = new Map<string, Any>(rows.map((r: Any) => [String(r?.ruleId), r]));
    const problems: string[] = [];
    const ids: string[] = [];
    if (filter) {
      const matches = nameFilter(filter);
      ids.push(...rows.filter((r: Any) => matches(r?.name ?? null)).map((r: Any) => String(r.ruleId)));
      if (!ids.length) throw new Error(`No business rule matches the filter (of ${rows.length} rules).`);
      if (ids.length > MAX_BULK_DELETE) throw new Error(`${ids.length} rules match the filter; one plan takes at most ${MAX_BULK_DELETE}. Narrow the filter or use ruleIds.`);
    } else {
      if (ruleIds!.length > MAX_BULK_DELETE) throw new Error(`${ruleIds!.length} rules; one plan takes at most ${MAX_BULK_DELETE}. Split them over several plans.`);
      const seen = new Set<string>();
      for (const id of ruleIds!) {
        if (seen.has(id)) problems.push(`"${byId.get(id)?.name ?? id}" (${id}): listed more than once`);
        else if (!byId.has(id)) problems.push(`(${id}): there is no business rule with this ID in '${environment.name}'`);
        else ids.push(id);
        seen.add(id);
      }
    }
    const states = (await readRules(reader, rows, ids)).filter((s): s is RuleState => s !== undefined);
    const published = states.filter((s) => s.published);
    if (published.length && ruleEntitlements === undefined) {
      problems.push(`${published.length} rule(s) are published (${nameList(published.map((s) => s.name))}), so ruleEntitlements is required: "unmanaged" or "revoke" (no default: ask the user)`);
    }
    if (problems.length) throw refusedAll(problems);
    const choice = published.length ? (ruleEntitlements ?? null) : null;
    if (choice === 'revoke') requireRevokingRuleDelete(environment.name, environment.config);

    const warnings: string[] = [];
    if (published.length) warnings.push(`${published.length} published rule(s): their entitlements are ${choice === 'revoke' ? 'revoked' : 'marked as unmanaged'}`);
    const inScope = states.filter((s) => s.persons > 0);
    if (inScope.length) warnings.push(`${inScope.length} rule(s) had persons at the last evaluation: ${nameList(inScope.map((s) => `${s.name} (${s.persons})`))}`);
    if (ruleEntitlements !== undefined && !published.length) warnings.push(`ruleEntitlements "${ruleEntitlements}" is not used: every rule is a draft only`);
    const plan = context.plans.create<BulkDeletePlanData>({
      environment: environment.name,
      sessionId: call.sessionId,
      kind: BULK_DELETE_PLAN_KIND,
      items: Object.fromEntries(states.map((s) => [`rule:${s.ruleId}`, fingerprinted(s)])),
      data: { rules: states.map((s) => ({ ruleId: s.ruleId, name: s.name, published: s.published })), choice },
    });
    const rules = states.map((s) => ({
      ruleId: s.ruleId,
      name: s.name,
      published: s.published,
      hasDraft: s.hasDraft,
      personsInRuleLastEvaluation: s.persons,
      entitlementCount: detail === 'full' && Array.isArray(s.rule?.entitlements) ? s.rule.entitlements.length : null,
    }));
    const lines = rules.map((r) => `  "${r.name}" (${r.published ? 'published' : 'draft only'}, ${r.personsInRuleLastEvaluation} person(s))`);
    return {
      summary:
        `Plan ${plan.id} (valid 30 minutes): delete ${rules.length} business rule(s). ${warnings.length ? `${warnings.join('; ')}. ` : ''}` +
        `Deleting is for real: run it with helloid_apply_bulk_delete, with confirmNames exactly the names of the plan.\n${lines.join('\n')}`,
      structured: {
        planId: plan.id,
        expiresAt: new Date(plan.expiresAt).toISOString(),
        count: rules.length,
        ruleEntitlements: choice,
        confirmNames: rules.map((r) => r.name),
        rules,
        warnings,
      },
    };
  },
});

export const applyBulkDelete = defineTool({
  name: 'helloid_apply_bulk_delete',
  title: 'Delete several business rules (apply a bulk delete plan)',
  description:
    'DELETES several business rules from HelloID, for real; it cannot be undone. Runs a plan of helloid_plan_bulk_delete: reads every ' +
    'rule again and refuses, before deleting anything, when any changed since the plan ("plan again"), and refuses unless ' +
    'confirmNames holds exactly the current names of all the rules in the plan (no more, no fewer; any order). Then deletes one by ' +
    'one and stops at the first failure: HelloID has no rollback, so the rules deleted before it stay deleted (the result says ' +
    'which). Reads back, with one fresh list, that they are gone. A plan runs at most once, only in the MCP session that made it, ' +
    'within 30 minutes. Each rule as it was is written to the audit log. Needs mode "write", allowDelete and allowBulkDelete; ' +
    '"revoke" also needs allowRevokingRuleDelete.',
  access: 'bulkDelete',
  environment: true,
  input: {
    planId: z.string().min(1).describe('The plan ID from helloid_plan_bulk_delete'),
    confirmNames: z.array(z.string()).min(1).describe('The names of all the rules in the plan, exactly (as the plan shows them)'),
  },
  output: {
    count: z.number(),
    deleted: z.number().describe('Rules read back as gone'),
    rules: z.array(z.object({ ruleId: z.string(), name: z.string(), status: z.enum(['deleted', 'failed', 'not run']), reason: z.string().nullable() })),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async handler(call, context) {
    const environment = call.environment;
    return context.locks.run(environment.name, async () => {
      const plan = context.plans.get<BulkDeletePlanData>(call.args.planId, { environment: environment.name, sessionId: call.sessionId, kind: BULK_DELETE_PLAN_KIND });
      const { rules, choice } = plan.data;
      const { trace, say } = callTrace(context, call, 'helloid_apply_bulk_delete');
      const reader: Reader = { environment, now: context.now, signal: call.signal, trace };
      say('checking that nothing changed since the plan');
      const ids = rules.map((r) => r.ruleId);
      const states = await readRules(reader, await readRulesOverview(environment, context.now, call.signal), ids);
      const present = states.filter((s): s is RuleState => s !== undefined);
      context.plans.verify(plan, Object.fromEntries(present.map((s) => [`rule:${s.ruleId}`, fingerprinted(s)])));
      if (present.length !== rules.length) throw new RefusedError('Refused: a rule of the plan is no longer in HelloID; plan again.');
      const wanted = [...present.map((s) => s.name)].sort();
      const given = [...call.args.confirmNames].sort();
      if (wanted.length !== given.length || wanted.some((n, i) => n !== given[i])) {
        throw new RefusedError(
          `Refused: confirmNames is not exactly the current names of the ${rules.length} rule(s) of the plan (${nameList(present.map((s) => s.name))}). Nothing was deleted.`,
        );
      }
      if (choice === 'revoke') requireRevokingRuleDelete(environment.name, environment.config);
      context.plans.markApplied(plan);

      const results: Array<{ ruleId: string; name: string; status: 'deleted' | 'failed' | 'not run'; reason: string | null }> = present.map((s) => ({
        ruleId: s.ruleId,
        name: s.name,
        status: 'not run',
        reason: null,
      }));
      let stopped = false;
      for (const [i, state] of present.entries()) {
        if (stopped) {
          results[i]!.reason = 'an earlier rule failed and the bulk delete stops at the first failure';
          continue;
        }
        say(`deleting rule ${i + 1} of ${present.length}: ${state.name}`);
        // A draft-only rule is deleted with /true, as HelloID's page does
        const revoke = state.published ? choice === 'revoke' : true;
        try {
          await environment.client.gateway({ method: 'DELETE', path: DELETE_PATHS.businessRule(state.ruleId, revoke), signal: call.signal, trace });
          results[i]!.status = 'deleted';
        } catch (error) {
          results[i]!.status = 'failed';
          results[i]!.reason = (error as Error).message;
          stopped = true;
        }
      }
      // Read back with one fresh list
      const remaining = new Set((await readRulesOverview(environment, context.now, call.signal)).map((r: Any) => String(r?.ruleId)));
      const changes: Array<{ item: string; before: unknown; after: unknown }> = [];
      for (const [i, state] of present.entries()) {
        const gone = !remaining.has(state.ruleId);
        if (gone) changes.push({ item: `business rule "${state.name}" (${state.ruleId})`, before: state.rule, after: null });
        if (results[i]!.status === 'deleted' && !gone) {
          results[i]!.status = 'failed';
          results[i]!.reason = 'HelloID answered the delete, but the rule is still there';
        } else if (results[i]!.status === 'failed' && gone) {
          results[i]!.status = 'deleted';
          results[i]!.reason = null;
        }
      }
      call.recordChanges(changes);
      const failed = results.filter((r) => r.status === 'failed');
      const done = results.filter((r) => r.status === 'deleted');
      if (failed.length) {
        throw new Error(
          `Deleted ${done.length} of ${results.length} rule(s); NOT undone (HelloID has no rollback). Failed: ${failed.map((r) => `"${r.name}" (${r.reason})`).join('; ')}. ` +
            `${results.filter((r) => r.status === 'not run').length} rule(s) were not run. Deleted: ${nameList(done.map((r) => r.name))}.`,
        );
      }
      const how = choice === 'revoke' ? ', entitlements revoked' : choice === 'unmanaged' ? ', published rules\' entitlements marked as unmanaged' : '';
      return {
        summary: `Deleted ${done.length} business rule(s)${how}.`,
        structured: { count: results.length, deleted: done.length, rules: results },
      };
    });
  },
});

export const ruleBulkDeleteTools: ToolGroup = [planBulkDelete, applyBulkDelete];
