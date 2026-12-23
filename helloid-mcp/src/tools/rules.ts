// Read tools for business rules, entitlements and toxic combinations (toxic policies).

import { z } from 'zod';
import { DEFAULT_CACHE } from '../config.ts';
import { cachebust, GATEWAY, TAKE_ALL } from '../helloid/endpoints.ts';
import { ENTITLEMENT_TYPES, NotFoundError, rowsOf } from '../helloid/exports.ts';
import {
  bool,
  defineTool,
  exporterFor,
  exporterForEnvironment,
  num,
  page,
  pageOutput,
  pageText,
  pagingInput,
  pathMatcher,
  readAnnotations,
  resolveEnvironment,
  str,
  type ToolCall,
  type ToolGroup,
} from './helpers.ts';
import type { ResolvedEnvironment } from './helpers.ts';
import type { AppContext } from './context.ts';
import { ageText, type CacheSettings, hasList, idleMs, listOf, RETRY_AFTER_FAILURE_MS } from './list-cache.ts';
import { errorMessage } from '../log.ts';

/** The rules overview, all rules (published and draft), as HelloID's Business rules page reads it. */
export async function readRulesOverview(environment: ResolvedEnvironment, now: () => number, signal?: AbortSignal): Promise<any[]> {
  return rowsOf(
    await environment.client.gatewayJson({
      method: 'POST',
      path: GATEWAY.rulesOverview,
      query: { cachebust: cachebust(now) },
      body: { search: '', skip: 0, take: TAKE_ALL, published: true, draft: true },
      signal,
    }),
  );
}

export const ruleRow = z.object({
  ruleId: z.string().nullable(),
  name: z.string().nullable(),
  published: z.boolean().nullable(),
  hasDraft: z.boolean().nullable(),
  categories: z.array(z.string()).describe('The rule\'s labels (HelloID\'s "Categories")'),
  configuredEntitlementCount: z.number().nullable(),
  personInRuleLastEvaluationCount: z.number().nullable(),
  lastChanged: z.string().nullable(),
});

export const toRuleRow = (r: any) => ({
  ruleId: str(r?.ruleId),
  name: str(r?.name),
  published: bool(r?.published),
  hasDraft: bool(r?.hasDraft),
  categories: Array.isArray(r?.categories) ? r.categories.filter((c: unknown) => typeof c === 'string') : [],
  configuredEntitlementCount: num(r?.configuredEntitlementCount),
  personInRuleLastEvaluationCount: num(r?.personInRuleLastEvaluationCount),
  lastChanged: str(r?.lastChanged),
});

export const listBusinessRules = defineTool({
  name: 'helloid_list_business_rules',
  title: 'List business rules',
  description:
    'Lists the business rules (published and draft) with their labels (categories), number of configured entitlements and of ' +
    'persons in the last evaluation, in pages. label: only rules with this label (exact; helloid_list_rule_labels lists them); ' +
    'search: only rules whose name contains this text (case-insensitive). helloid_get_business_rule gives one rule with its ' +
    'conditions and entitlements. ' +
    'The list is kept in memory (cache.maxAgeMinutes, 30 by default; every change made through this server drops it); ' +
    'the answer says where it came from and how old it is, and live=true reads it from HelloID again now. ' +
    'Changes nothing. Works in every mode.',
  access: 'read',
  environment: true,
  input: {
    label: z.string().min(1).optional().describe('Only rules with this label (exact)'),
    search: z.string().optional().describe('Only rules whose name contains this text (case-insensitive)'),
    live: z.boolean().default(false).describe('true: read the rules from HelloID now instead of the kept copy (use when the data must be current)'),
    ...pagingInput,
  },
  output: {
    ...pageOutput(ruleRow, 'The business rules'),
    source: z.enum(['cache', 'live']).describe('cache: the kept copy; live: read from HelloID for this call'),
    readAt: z.string().describe('When the rules were read from HelloID (ISO time)'),
    ageSeconds: z.number().describe('How old the list is'),
  },
  annotations: readAnnotations,
  async handler(call, context) {
    const { label } = call.args;
    const search = call.args.search?.trim().toLocaleLowerCase();
    const listed = await keptList('rules', call, context, call.args.live);
    const rows = listed.rows
      .map(toRuleRow)
      .filter((r) => (label === undefined || r.categories.includes(label)) && (!search || (r.name ?? '').toLocaleLowerCase().includes(search)));
    const result = page(rows, call.args.offset, call.args.limit);
    const age = context.now() - listed.at;
    return {
      summary: `${pageText(result, 'business rule(s)')} ` + (listed.source === 'cache' ? `From the kept list, read ${ageText(age)} ago; live=true reads it again.` : 'Read from HelloID now.'),
      structured: { ...result, source: listed.source, readAt: new Date(listed.at).toISOString(), ageSeconds: Math.round(age / 1000) },
    };
  },
});

export const getBusinessRule = defineTool({
  name: 'helloid_get_business_rule',
  title: 'Get a business rule',
  description:
    'Gets one business rule: its conditions and entitlements (and its draft, when it has one), with HelloID\'s condition ' +
    'summary of the published rule. Changes nothing. Works in every mode.',
  access: 'read',
  environment: true,
  input: { ruleId: z.string().min(1).describe('The rule ID (helloid_list_business_rules)') },
  output: {
    rule: z.record(z.string(), z.unknown()).describe('The rule as HelloID gives it'),
    conditionSummary: z.unknown().describe('HelloID\'s condition summary (draft=false); null when it could not be read'),
  },
  annotations: readAnnotations,
  async handler(call) {
    const { client } = call.environment;
    const [rule, conditionSummary] = await Promise.all([
      client.gatewayJson<any>({ path: GATEWAY.rule(call.args.ruleId), signal: call.signal }),
      client
        .gatewayJson({ path: GATEWAY.ruleConditionSummary(call.args.ruleId), query: { draft: false }, signal: call.signal })
        .catch(() => null),
    ]);
    const entitlements = Array.isArray(rule?.entitlements) ? rule.entitlements.length : 0;
    const state = rule?.published ? (rule?.hasDraft ? 'published, with a draft' : 'published') : 'draft only';
    return {
      summary: `Business rule "${rule?.name}" (${state}): ${entitlements} entitlement(s).`,
      structured: { rule, conditionSummary: conditionSummary ?? null },
    };
  },
});

/** An entitlement type as a name (HelloID gives a number in some answers). */
export const typeName = (type: unknown): string | null =>
  type === null || type === undefined ? null : (ENTITLEMENT_TYPES[String(type)] ?? String(type));

const entitlementRow = z.object({
  entitlementId: z.string().nullable(),
  systemId: z.string().nullable(),
  systemName: z.string().nullable(),
  type: z.string().nullable().describe('Account, AccountAccess or Permission'),
  displayName: z.string().nullable(),
  permissionDefinitionDisplayName: z.string().nullable(),
  inTargetSystem: z.boolean().nullable(),
  ruleCount: z.number().nullable(),
});

type EntitlementRow = z.infer<typeof entitlementRow>;

/** Reads the whole entitlement list of an environment and maps it to rows (slow with tens of thousands). */
async function readEntitlementRows(environment: ResolvedEnvironment, context: AppContext, signal?: AbortSignal): Promise<EntitlementRow[]> {
  const exporter = exporterForEnvironment(environment, context, signal);
  const [answer, systems] = await Promise.all([
    exporter.reader.get(GATEWAY.entitlements, { skip: 0, take: TAKE_ALL }),
    exporter.fetchSystems().catch(() => []),
  ]);
  const names = new Map<unknown, string | null>(systems.map((s) => [s?.systemId, str(s?.displayName)]));
  return rowsOf(answer).map((e) => ({
    entitlementId: str(e?.entitlementId),
    systemId: str(e?.systemIdentifier),
    systemName: names.get(e?.systemIdentifier) ?? null,
    type: typeName(e?.type),
    displayName: str(e?.displayName),
    permissionDefinitionDisplayName: str(e?.permissionDefinitionDisplayName),
    inTargetSystem: bool(e?.inTargetSystem),
    ruleCount: num(e?.ruleCount),
  }));
}

/** The lists kept per environment: how each is read. */
const LISTS = {
  entitlements: readEntitlementRows as (environment: ResolvedEnvironment, context: AppContext, signal?: AbortSignal) => Promise<unknown[]>,
  rules: ((environment, context, signal) => readRulesOverview(environment, context.now, signal)) as (environment: ResolvedEnvironment, context: AppContext, signal?: AbortSignal) => Promise<unknown[]>,
};
type ListKind = keyof typeof LISTS;
const listKey = (environment: string, kind: ListKind) => `${environment}|${kind}`;
const warmFailedUntil = new Map<string, number>();

/** The environment's cache settings, read when needed (a reload of config.json applies). */
const cacheOf = (context: AppContext, name: string) => () => context.config.environments[name]?.cache ?? DEFAULT_CACHE;

/**
 * The background work may use the session only: with cache.autoLogin it logs in by itself (login.password only),
 * otherwise it waits for a session. False: nothing is read now.
 */
const backgroundReady = (environment: ResolvedEnvironment, settings: () => CacheSettings) => async (): Promise<boolean> => {
  if (environment.session.state !== 'logged-in') {
    if (!settings().autoLogin || !environment.client.logsInByItself) return false;
    await environment.client.ensureSession();
  }
  return environment.session.state === 'logged-in';
};

/** A kept list (entitlements or business rules) of the call's environment, read when it is not kept or too old (or live). */
async function keptList<K extends ListKind>(kind: K, call: ToolCall<unknown, true>, context: AppContext, live: boolean) {
  const settings = cacheOf(context, call.environment.name);
  return listOf(
    settings,
    listKey(call.environment.name, kind),
    call.environment.client,
    context.now,
    live,
    (signal) => LISTS[kind](call.environment, context, signal) as Promise<any[]>,
    call.signal,
    backgroundReady(call.environment, settings),
  );
}

/**
 * The idle warm-up: reads the lists (entitlements, business rules) of one environment that has cache.idleWarmup, no kept
 * list yet and a session (with cache.autoLogin and login.password: it logs in), once no tool call has run for its
 * cache.idleSeconds. Read only. Returns what it read ("<environment> <list>"), or null when there was nothing to do.
 */
export async function warmLists(context: AppContext): Promise<string | null> {
  for (const name of Object.keys(context.config.environments)) {
    const settings = cacheOf(context, name);
    const wanted = settings();
    if (!wanted.enabled || !wanted.idleWarmup || idleMs(context.now()) < wanted.idleSeconds * 1000) continue;
    const environment = resolveEnvironment(context, name);
    for (const kind of Object.keys(LISTS) as ListKind[]) {
      const key = listKey(name, kind);
      if ((warmFailedUntil.get(key) ?? 0) > context.now() || hasList(key, environment.client)) continue;
      const ready = backgroundReady(environment, settings);
      try {
        if (!(await ready())) continue;
        await listOf(settings, key, environment.client, context.now, false, (signal) => LISTS[kind](environment, context, signal) as Promise<any[]>, undefined, ready);
        return `${name} ${kind}`;
      } catch (error) {
        warmFailedUntil.set(key, context.now() + RETRY_AFTER_FAILURE_MS);
        context.logger.warn(`Idle warm-up of the ${kind} of '${name}' failed (tried again in 5 minutes): ${errorMessage(error)}`);
        return null;
      }
    }
  }
  return null;
}

/** A search text as a matcher: "*" is a wildcard; without one the text may be anywhere in the name. */
const nameMatcher = (text: string | undefined) => pathMatcher(text === undefined ? undefined : [text.includes('*') ? text : `*${text}*`]);

export const listEntitlements = defineTool({
  name: 'helloid_list_entitlements',
  title: 'List and search entitlements',
  description:
    'Lists the entitlements business rules can have (/service/rules/api/entitlements): ID, target system, type, name, ' +
    'whether it is still in the target system, and the number of rules, in pages. To find one, give name (case-insensitive; ' +
    '* is a wildcard, without one the text may be anywhere in the name; matches the display name or the permission name), and ' +
    'systemId, type or inTargetSystem to narrow it: only the matching rows come back. An environment can have tens of ' +
    'thousands of entitlements: filter. The full list is kept in memory (cache.maxAgeMinutes, 30 by default) so a repeated ' +
    'search is fast; the answer says where it came from and how old it is, and live=true reads it from HelloID again now. ' +
    'helloid_report_rules_for_entitlement gives the rules of one. Changes nothing. Works in every mode.',
  access: 'read',
  environment: true,
  input: {
    name: z.string().min(1).optional().describe('Search text for the entitlement name (display name or permission name); * is a wildcard; case-insensitive'),
    systemId: z.string().min(1).optional().describe('Only the entitlements of this target system (helloid_list_target_systems)'),
    type: z.string().min(1).optional().describe('Only this type: Account, AccountAccess or Permission'),
    inTargetSystem: z.boolean().optional().describe('true: only those still in the target system; false: only those that are gone'),
    live: z.boolean().default(false).describe('true: read the list from HelloID now instead of the kept copy (use when the data must be current)'),
    ...pagingInput,
  },
  output: {
    ...pageOutput(entitlementRow, 'The entitlements'),
    source: z.enum(['cache', 'live']).describe('cache: the kept copy; live: read from HelloID for this call'),
    readAt: z.string().describe('When the list was read from HelloID (ISO time)'),
    ageSeconds: z.number().describe('How old the list is'),
    listSize: z.number().describe('The number of entitlements in the whole environment, before filtering'),
  },
  annotations: readAnnotations,
  async handler(call, context) {
    const { name, systemId, type, inTargetSystem, live } = call.args;
    const listed = await keptList('entitlements', call, context, live);
    const matches = nameMatcher(name);
    const wantedType = type?.replace(/\s+/g, '').toLowerCase();
    const rows = listed.rows.filter(
      (e) =>
        (name === undefined || matches(e.displayName ?? '') || matches(e.permissionDefinitionDisplayName ?? '')) &&
        (systemId === undefined || e.systemId === systemId) &&
        (wantedType === undefined || (e.type ?? '').toLowerCase() === wantedType) &&
        (inTargetSystem === undefined || e.inTargetSystem === inTargetSystem),
    );
    const result = page(rows, call.args.offset, call.args.limit);
    const age = context.now() - listed.at;
    const filtered = rows.length !== listed.rows.length;
    return {
      summary:
        `${pageText(result, 'entitlement(s)')}${filtered ? ` (of ${listed.rows.length} in the environment)` : ''} ` +
        (listed.source === 'cache' ? `From the kept list, read ${ageText(age)} ago; live=true reads it again.` : 'Read from HelloID now.'),
      structured: {
        ...result,
        source: listed.source,
        readAt: new Date(listed.at).toISOString(),
        ageSeconds: Math.round(age / 1000),
        listSize: listed.rows.length,
      },
    };
  },
});

const toxicRow = z.object({
  toxicCombinationId: z.string().nullable(),
  name: z.string().nullable(),
  description: z.string().nullable(),
  enabled: z.boolean().nullable(),
  type: z.number().nullable(),
  inputCount: z.number().describe('Number of input entitlements'),
  outputCount: z.number().describe('Number of output entitlements'),
});

export const listToxicCombinations = defineTool({
  name: 'helloid_list_toxic_combinations',
  title: 'List toxic combinations',
  description:
    'Lists the toxic combinations (toxic policies): ID, name, enabled, type and the number of input and output ' +
    'entitlements, in pages. helloid_get_toxic_combination gives one with its entitlements. Changes nothing. Works in every mode.',
  access: 'read',
  environment: true,
  input: { ...pagingInput },
  output: pageOutput(toxicRow, 'The toxic combinations'),
  annotations: readAnnotations,
  async handler(call, context) {
    const rows = (await exporterFor(call, context).listToxicPolicies()).map((p) => ({
      toxicCombinationId: str(p?.toxicCombinationId),
      name: str(p?.name),
      description: str(p?.description),
      enabled: bool(p?.enabled),
      type: num(p?.type),
      inputCount: Array.isArray(p?.inputObjectIds) ? p.inputObjectIds.length : 0,
      outputCount: Array.isArray(p?.outputObjectIds) ? p.outputObjectIds.length : 0,
    }));
    const result = page(rows, call.args.offset, call.args.limit);
    return { summary: pageText(result, 'toxic combination(s)'), structured: result };
  },
});

export const getToxicCombination = defineTool({
  name: 'helloid_get_toxic_combination',
  title: 'Get a toxic combination',
  description:
    'Gets one toxic combination (toxic policy) as the userscript\'s export makes it: the policy, its entitlements, and the ' +
    'names of their target systems. Changes nothing. Works in every mode.',
  access: 'read',
  environment: true,
  input: { toxicCombinationId: z.string().min(1).describe('The toxic combination ID (helloid_list_toxic_combinations)') },
  output: { toxicCombination: z.record(z.string(), z.unknown()).describe('The export file of the toxic policy') },
  annotations: readAnnotations,
  async handler(call, context) {
    const exporter = exporterFor(call, context);
    const [policies, systems] = await Promise.all([exporter.listToxicPolicies(), exporter.systemDirectory()]);
    const policy = policies.find((p) => p?.toxicCombinationId === call.args.toxicCombinationId);
    if (!policy) throw new NotFoundError(`There is no toxic combination '${call.args.toxicCombinationId}' in '${call.environment.name}'.`);
    const toxicCombination = await exporter.toxicPolicy(policy, systems);
    return {
      summary: `Toxic combination "${policy.name}" (${policy.enabled ? 'enabled' : 'disabled'}): ${toxicCombination.entitlements.length} entitlement(s).`,
      structured: { toxicCombination },
    };
  },
});

export const ruleTools: ToolGroup = [listBusinessRules, getBusinessRule, listEntitlements, listToxicCombinations, getToxicCombination];
