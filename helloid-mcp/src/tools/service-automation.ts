// Service Automation through the public API: lists and items per kind, the export of an area, and
// plan and apply. See DESIGN.md, Service Automation. Secrets are never in an answer.

import { z } from 'zod';
import type { AuditChange } from '../audit.ts';
import { type Area, AREAS } from '../config.ts';
import { errorMessage } from '../log.ts';
import { RefusedError, requireArea } from '../safety.ts';
import { PublicApi } from '../serviceautomation/api.ts';
import { type Any, FAMILIES, type Family, ItemReader, KINDS } from '../serviceautomation/families.ts';
import { applyEntries, classify, type PlanEntry, planItems, readState, toDo } from '../serviceautomation/plan.ts';
import { maskItem, possibleSecrets, scriptWarnings, hasCredential, secretCount, secretsOf } from '../serviceautomation/secrets.ts';
import type { AppContext } from './context.ts';
import { defineTool, page, pageOutput, pageText, pagingInput, readAnnotations, type ResolvedEnvironment, type ToolGroup } from './helpers.ts';

export const SA_PLAN_KIND = 'serviceAutomation';

interface SaPlanData {
  area: Area;
  entries: PlanEntry[];
}

const areaArgument = z.enum(AREAS).describe('Automation (variables, tasks), DelegatedForms (forms, categories), DynamicForms (forms, data sources) or SelfService (products, categories)');

function readerFor(environment: ResolvedEnvironment, context: AppContext, signal: AbortSignal): ItemReader {
  return new ItemReader(new PublicApi(environment.name, environment.config, { ...context.api, signal }));
}

/** The export file of an item, as Export-HelloID.ps1 writes it. */
async function exportFile(family: Family, item: Any, reader: ItemReader, environment: ResolvedEnvironment, context: AppContext, shown: Any = maskItem(item)): Promise<Any> {
  const references = await reader.references(family.kind, item);
  const possible = possibleSecrets(item);
  return {
    exportedAt: new Date(context.now()).toISOString(),
    exportedFrom: environment.config.baseUrl,
    exportedBy: context.exportedBy,
    contents: family.kind,
    secretsIncluded: false,
    source: 'publicApi',
    id: item[family.idKey] ?? null,
    name: family.nameOf(item),
    [family.kind]: shown,
    references,
    secrets: secretsOf(item),
    ...(possible.length ? { possibleSecrets: possible } : {}),
  };
}

const flagText = (area: Area) => `Needs mode "read" and allowRead${area} for the environment, and its public API key in config.json (no login).`;

function listTool(family: Family) {
  const many = family.many.replaceAll('_', ' ');
  return defineTool({
    name: `helloid_list_${family.many}`,
    title: `List ${many}`,
    description:
      `Lists the ${many} of Service Automation (public API), secrets masked.` +
      (family.kind === 'automationTask' ? ' Disabled tasks too (isEnabled).' : '') +
      ` Changes nothing. ${flagText(family.area)}`,
    access: 'read',
    area: family.area,
    environment: true,
    input: { search: z.string().optional().describe('Only those with this in their name'), ...pagingInput },
    output: pageOutput(z.object({ id: z.string().nullable(), name: z.string().nullable(), values: z.record(z.string(), z.unknown()) }), `The ${many}`),
    annotations: readAnnotations,
    async handler(call, context) {
      const reader = readerFor(call.environment, context, call.signal);
      const search = call.args.search?.trim().toLowerCase();
      const rows = (await reader.list(family.kind))
        .map((item) => ({ id: typeof item?.[family.idKey] === 'string' ? (item[family.idKey] as string) : null, name: family.nameOf(item), values: family.row(maskItem(item)) }))
        .filter((row) => !search || (row.name ?? '').toLowerCase().includes(search))
        .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
      const result = page(rows, call.args.offset, call.args.limit);
      return { summary: pageText(result, many), structured: result };
    },
  });
}

const unmaskSecrets = z
  .boolean()
  .default(false)
  .describe(
    'ONLY when the user explicitly asked to see the secrets of this item: shows them unmasked (secret values, marked secrets, literals in scripts), ' +
      'for this call only. Never set it on your own initiative. Needs allowUnmaskedSecrets for the environment in config.json; every use is in the audit log.',
  );

/** The server's own credentials for an environment: never shown. */
function credentialsOf(environment: ResolvedEnvironment, context: AppContext, reader: ItemReader): string[] {
  const session = environment.session;
  const password = environment.config.login?.password;
  return [
    ...reader.api.hidden,
    context.config.auth.bearerToken,
    ...(password ? [password] : []),
    ...(session.token ? [session.token] : []),
    ...session.jar.all().map((cookie) => cookie.value),
  ];
}

function getTool(family: Family) {
  const one = family.label;
  return defineTool({
    name: `helloid_get_${family.one}`,
    title: `Get a ${one}`,
    description:
      `One ${one} of Service Automation (public API) as its export file (as Export-HelloID.ps1 writes it): the item under "${family.kind}", ` +
      'the names of what it refers to, and which values are secrets ("***"). Secret literals in scripts are masked too, with a warning; ' +
        'unmaskSecrets shows them, only when the user asked for it and the environment allows it. ' +
      `Change it and give the file to helloid_plan_service_automation. Changes nothing. ${flagText(family.area)}`,
    access: 'read',
    area: family.area,
    environment: true,
    input: {
      id: z.string().min(1).optional().describe('Its ID (GUID)'),
      name: z.string().min(1).optional().describe(`Its name, instead of id${family.kind === 'product' ? ' (or the code of the product)' : ''}; refused when several have it`),
      unmaskSecrets,
    },
    output: { file: z.record(z.string(), z.unknown()).describe('The export file'), warnings: z.array(z.string()) },
    annotations: readAnnotations,
    // (the audit would mask a name with "Secret" in it: the fact as "unmasked")
    auditArguments: ({ unmaskSecrets: asked, ...args }) => ({ ...args, unmasked: asked === true }),
    async handler(call, context) {
      const reader = readerFor(call.environment, context, call.signal);
      const item = await reader.find(family.kind, { id: call.args.id, name: call.args.name });
      // (for this call only; the summary is the audit line: the item and the fact, never a value)
      if (call.args.unmaskSecrets === true) {
        const { name, config } = call.environment;
        if (!config.allowUnmaskedSecrets) {
          throw new RefusedError(`Refused: unmaskSecrets needs environments.${name}.allowUnmaskedSecrets in config.json, which is false.`);
        }
        // (the server's own credentials are never shown: not the item either, when it has one)
        if (hasCredential(item, credentialsOf(call.environment, context, reader))) {
          throw new RefusedError(
            `Refused: ${one} "${family.nameOf(item)}" (${String(item[family.idKey])}) contains a credential of this server (its API key or secret, bearer token or session), so its secrets are not shown unmasked.`,
          );
        }
        const count = secretCount(item);
        return {
          summary: `${one} "${family.nameOf(item)}" (${String(item[family.idKey])}): its secrets are shown UNMASKED, as asked for (unmaskSecrets): ${count} secret value(s).`,
          structured: {
            file: { ...(await exportFile(family, item, reader, call.environment, context, item)), secretsIncluded: true },
            warnings: [`${count} secret value(s) are shown: do not repeat them or write them anywhere the user did not ask for.`],
          },
          strictAudit: true,
        };
      }
      const warnings = scriptWarnings(item);
      return {
        summary: `${one} "${family.nameOf(item)}".${warnings.length ? ` ${warnings.length} warning(s).` : ''}`,
        structured: { file: await exportFile(family, item, reader, call.environment, context), warnings },
      };
    },
  });
}

export const exportArea = defineTool({
  name: 'helloid_export_service_automation',
  title: 'Export an area of Service Automation',
  description:
    'Exports every item of one area of Service Automation (public API) to one file (contents "backups", an export file per item, as ' +
    'Export-HelloID.ps1 writes them), secrets masked as "***". The file is kept by the server for 30 minutes and returned as a resource ' +
    'link. Groups and agent pools are not in it. Changes nothing. Needs mode "read", the area\'s allowRead flag and the public API key (no login).',
  access: 'read',
  area: 'argument',
  environment: true,
  input: { area: areaArgument },
  output: {
    uri: z.string().describe('The resource with the file (JSON)'),
    fileName: z.string(),
    sizeBytes: z.number(),
    expiresAt: z.string().describe('ISO time until the server keeps it'),
    complete: z.boolean(),
    couldNotRead: z.array(z.string()),
    counts: z.record(z.string(), z.number()).describe('The number of files per kind'),
    warnings: z.array(z.string()).describe('Scripts with a secret in plain text'),
  },
  annotations: readAnnotations,
  async handler(call, context) {
    const { environment, args } = call;
    const reader = readerFor(environment, context, call.signal);
    const files: Any[] = [];
    const couldNotRead: string[] = [];
    const warnings: string[] = [];
    const counts: Record<string, number> = {};
    const kinds = KINDS.filter((kind) => FAMILIES[kind].area === args.area);
    for (const [n, kind] of kinds.entries()) {
      const family = FAMILIES[kind];
      await call.progress(n + 1, family.many.replaceAll('_', ' '));
      let items: Any[];
      try {
        items = await reader.all(kind, (name, error) => couldNotRead.push(`${family.label} "${name}" (${errorMessage(error)})`));
      } catch (error) {
        call.signal.throwIfAborted();
        couldNotRead.push(`${family.many.replaceAll('_', ' ')}: the list could not be read (${errorMessage(error)})`);
        continue;
      }
      counts[kind] = items.length;
      for (const item of items) {
        files.push(await exportFile(family, item, reader, environment, context));
        warnings.push(...scriptWarnings(item).map((w) => `${family.label} "${family.nameOf(item)}": ${w}`));
      }
    }
    const data = {
      exportedAt: new Date(context.now()).toISOString(),
      exportedFrom: environment.config.baseUrl,
      exportedBy: context.exportedBy,
      contents: 'backups',
      secretsIncluded: false,
      source: 'publicApi',
      area: args.area,
      complete: !couldNotRead.length,
      ...(couldNotRead.length ? { couldNotRead } : {}),
      files,
    };
    const fileName = `HelloID ${args.area} - ${new URL(environment.config.baseUrl).hostname} - ${data.exportedAt.slice(0, 10)}.json`;
    const stored = context.exports.add({ environment: environment.name, sessionId: call.sessionId, fileName, text: JSON.stringify(data, null, 2) });
    return {
      summary:
        `${args.area} of '${environment.name}': ${files.length} export file(s), ${stored.sizeBytes} bytes, secrets masked. ` +
        (couldNotRead.length ? `${couldNotRead.length} could not be read. ` : '') +
        `Read it from ${stored.uri} (kept 30 minutes, this MCP session only).`,
      structured: { uri: stored.uri, fileName, sizeBytes: stored.sizeBytes, expiresAt: new Date(stored.expiresAt).toISOString(), complete: data.complete, couldNotRead, counts, warnings },
      content: [{ type: 'resource_link', uri: stored.uri, name: fileName, mimeType: 'application/json', description: `HelloID ${args.area} of '${environment.name}' (secrets masked)`, size: stored.sizeBytes }],
    };
  },
});

const entryOutput = z.object({
  kind: z.enum(KINDS),
  label: z.string().describe('The item, with (new), (update) or (refused)'),
  id: z.string().nullable().describe('Its ID in HelloID; null for an item that is not there (yet)'),
  status: z.string().describe('Plan: todo, note (will be done, with notes), same (already so) or skip (refused, with the reason). Apply: done or failed; the others keep their planned status'),
  details: z.array(z.string()).describe('The changes (secrets masked), notes and reasons'),
});
const rowOf = ({ kind, label, id, status, details }: PlanEntry) => ({ kind, label, id, status, details });

const overviewOf = (entries: PlanEntry[], skipped: string[] = []) =>
  [
    ...entries.flatMap((e) => [`${e.status}: ${e.label}`, ...e.details.map((d) => `  - ${d.split('\n').join('\n    ')}`)]),
    ...(skipped.length ? ['Skipped:', ...skipped.map((s) => `  - ${s}`)] : []),
  ].join('\n');

/** The audit of a plan: only the kinds and names of the items (their values can be secrets). */
function auditFiles(args: Record<string, unknown>): unknown {
  const files = (Array.isArray(args.files) ? args.files : []) as Any[];
  return {
    ...args,
    files: files.map((file) => {
      const content = file?.content;
      const parts: Any[] = content?.contents === 'backups' && Array.isArray(content.files) ? content.files : [content];
      return { name: file?.name ?? null, items: parts.map((p) => ({ kind: typeof p?.contents === 'string' ? p.contents : null, name: typeof p?.name === 'string' ? p.name : null })) };
    }),
  };
}

export const planServiceAutomation = defineTool({
  name: 'helloid_plan_service_automation',
  title: 'Plan changes of Service Automation',
  description:
    'Plans the import of Service Automation items of one area from export files (of helloid_get_*, helloid_export_service_automation or ' +
    'Export-HelloID.ps1): compares them with HelloID and writes nothing. An item can be partial: under its kind, keys that are left out keep ' +
    'what HelloID has; a list that is given replaces the list, but groups of products and ' +
    'delegated forms are only added (with removeGroups also removed; the plan lists each one). "***" keeps the value in HelloID. Items are ' +
    'matched by ID, else by name (products by code, variables by name); references by ID, else by the names in "references". New products ' +
    'and delegated forms are made disabled. A product\'s approval workflow is set when a product here uses it (by ID, else name) or the file ' +
    'is of this same environment; otherwise a new product gets the default one and a product here keeps its own. Refused: native data sources, changes of disabled tasks, tasks with secret variables (the public API ' +
    'would store them in plain text), another product code, ' +
    'references that are not there. Returns per item the changes and a plan ID for helloid_apply_service_automation (valid 30 minutes, ' +
    'this MCP session only). Needs mode "plan" or "write", the area\'s allowRead flag and the public API key (no login).',
  access: 'plan',
  area: 'argument',
  environment: true,
  input: {
    area: areaArgument,
    files: z
      .array(z.object({ name: z.string().optional().describe('The file name (for messages)'), content: z.unknown().describe('The export file: its JSON, or its text') }))
      .min(1)
      .describe('The export files; items of other areas are skipped'),
    removeGroups: z
      .boolean()
      .default(false)
      .describe('Also REMOVE the groups of products and delegated forms that are in HelloID but not in the file (only when the user asked for that). Default false: groups are only added.'),
  },
  output: {
    planId: z.string().nullable().describe('The plan for helloid_apply_service_automation; null when there is nothing to do'),
    expiresAt: z.string().nullable(),
    entries: z.array(entryOutput),
    skipped: z.array(z.string()).describe('Files that are not imported, with the reason'),
    overview: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  auditArguments: auditFiles,
  async handler(call, context) {
    const { environment, args } = call;
    const { inputs, skipped } = classify(args.files.map((f, i) => ({ name: f.name ?? `file ${i + 1}`, content: f.content })), args.area);
    const reader = readerFor(environment, context, call.signal);
    const entries = await planItems(reader, inputs, call.signal, args.removeGroups);
    const todo = toDo(entries);
    const overview = overviewOf(entries, skipped);
    const base = { entries: entries.map(rowOf), skipped, overview };
    const content = [{ type: 'text' as const, text: overview }];
    if (!todo.length) {
      return { summary: 'Nothing to do: everything is already so, or is refused or skipped (see the overview).', structured: { planId: null, expiresAt: null, ...base }, content };
    }
    const plan = context.plans.create<SaPlanData>({
      environment: environment.name,
      sessionId: call.sessionId,
      kind: SA_PLAN_KIND,
      items: await readState(reader, todo),
      data: { area: args.area, entries },
    });
    return {
      summary: `Plan ${plan.id} (valid 30 minutes): ${todo.length} item(s) of ${args.area} to do. Run it with helloid_apply_service_automation.`,
      structured: { planId: plan.id, expiresAt: new Date(plan.expiresAt).toISOString(), ...base },
      content,
    };
  },
});

export const applyServiceAutomation = defineTool({
  name: 'helloid_apply_service_automation',
  title: 'Apply a Service Automation plan',
  description:
    'Runs a plan of helloid_plan_service_automation: WRITES to HelloID. First reads the items again and refuses when any changed since the ' +
    'plan. A failure does not stop the other items. Nothing is deleted and nothing is run; groups are added and removed as the plan ' +
    'lists them, and an item whose groups changed since the plan fails. Every changed item is in the audit log as it was before and after (secrets masked). Needs mode "write" and the allowRead and ' +
    'allowWrite flags of the plan\'s area.',
  access: 'write',
  area: 'plan',
  environment: true,
  input: { planId: z.string().min(1).describe('The plan ID from helloid_plan_service_automation') },
  output: { entries: z.array(entryOutput), done: z.number(), failed: z.number(), overview: z.string() },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async handler(call, context) {
    const { environment } = call;
    return context.locks.run(environment.name, async () => {
      const plan = context.plans.get<SaPlanData>(call.args.planId, { environment: environment.name, sessionId: call.sessionId, kind: SA_PLAN_KIND });
      const { area, entries } = plan.data;
      requireArea(environment.name, environment.config, area, 'write');
      const reader = readerFor(environment, context, call.signal);
      context.plans.verify(plan, await readState(reader, toDo(entries)));
      context.plans.markApplied(plan);
      const changes: AuditChange[] = [];
      try {
        const { done, failed } = await applyEntries(reader, entries, (change) => changes.push(change), call.signal);
        const overview = overviewOf(entries);
        return {
          summary: `${done} item(s) of ${area} done${failed ? `, ${failed} FAILED (see the overview)` : ''}.`,
          structured: { entries: entries.map(rowOf), done, failed, overview },
          content: [{ type: 'text' as const, text: overview }],
        };
      } finally {
        call.recordChanges(changes);
      }
    });
  },
});

export const serviceAutomationTools: ToolGroup = [
  ...KINDS.flatMap((kind) => [listTool(FAMILIES[kind]), getTool(FAMILIES[kind])] as ToolGroup),
  exportArea,
  planServiceAutomation,
  applyServiceAutomation,
];
