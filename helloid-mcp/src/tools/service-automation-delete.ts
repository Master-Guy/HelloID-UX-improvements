// helloid_plan_service_automation_delete and helloid_apply_service_automation_delete: deleting one
// Service Automation item through the public API, in two steps, like helloid_plan_delete: the plan
// reads the item and what still uses it (in the areas the environment may read), refuses when
// deleting would break something, and keeps fingerprints; apply reads them again, refuses when
// anything changed or confirmName is not the item's current name, deletes, and reads back that the
// item is gone. See DESIGN.md, Service Automation, Deletes.

import { z } from 'zod';
import { type Area } from '../config.ts';
import { RefusedError, requireArea } from '../safety.ts';
import { PublicApi } from '../serviceautomation/api.ts';
import { NotFoundError } from '../helloid/exports.ts';
import { type Any, dataSourceGuids, FAMILIES, guidOf, ItemReader, type Kind, KINDS, NATIVE, PRODUCT_STATES } from '../serviceautomation/families.ts';
import { auditItem } from '../serviceautomation/plan.ts';
import type { AppContext } from './context.ts';
import { defineTool, type ResolvedEnvironment, type ToolGroup } from './helpers.ts';

export const SA_DELETE_PLAN_KIND = 'serviceAutomationDelete';

const seg = (value: unknown) => encodeURIComponent(String(value));
const list = (value: unknown): Any[] => (Array.isArray(value) ? value : []);

/** The delete request of each kind (a variable by its name: by GUID HelloID answers 500). */
const DELETE_PATH: Record<Kind, (item: Any) => string> = {
  variable: (v) => `/automation/variable/${seg(v.name)}`,
  automationTask: (t) => `/automationtasks/powershell/${seg(t.automationTaskGuid)}`,
  delegatedFormCategory: (c) => `/delegatedformcategories/${seg(c.delegatedFormCategoryGuid)}`,
  delegatedForm: (f) => `/delegatedforms/${seg(f.delegatedFormGUID)}`,
  dataSource: (d) => `/datasource/${seg(d.dataSourceGUID)}`,
  dynamicForm: (f) => `/forms/${seg(f.formOriginalGUID)}`,
  productCategory: (c) => `/selfservice/categories/${seg(c.selfServiceCategoryGUID)}`,
  product: (p) => `/products/${seg(p.productId)}`,
};

interface Checks {
  /** What still uses the item, by what it is (fingerprinted). */
  usedBy: Record<string, string[]>;
  warnings: string[];
  /** Why the delete is refused. */
  refusal?: string;
}

const nameOf = (kind: Kind, item: Any) => FAMILIES[kind].nameOf(item) ?? '?';
const named = (kind: Kind, items: Any[]) => items.map((i) => `"${nameOf(kind, i)}" (${i[FAMILIES[kind].idKey]})`);

/** The other areas this environment may read, and those it may not (not checked). */
function readable(environment: ResolvedEnvironment, area: Area): boolean {
  return environment.config[`allowRead${area}`] === true;
}

/** What uses the item, read in the areas the environment may read. */
async function checksOf(reader: ItemReader, environment: ResolvedEnvironment, kind: Kind, item: Any): Promise<Checks> {
  const usedBy: Record<string, string[]> = {};
  const warnings: string[] = [];
  const notChecked = new Set<Area>();
  const all = async (other: Kind): Promise<Any[]> => {
    if (!readable(environment, FAMILIES[other].area)) {
      notChecked.add(FAMILIES[other].area);
      return [];
    }
    return reader.all(other, (name, error) => warnings.push(`the ${FAMILIES[other].label} "${name}" could not be read (${error instanceof Error ? error.message : String(error)})`));
  };
  let refusal: string | undefined;
  switch (kind) {
    case 'variable': {
      // (scripts use a global variable by its name)
      const word = new RegExp(`(?<![\\w$])\\$?${item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w)`, 'i');
      for (const other of ['automationTask', 'delegatedForm', 'dataSource', 'product'] as Kind[]) {
        const users = (await all(other)).filter((o) => word.test(JSON.stringify(other === 'automationTask' ? list(o.variables).map((v) => v?.value) : o)));
        if (users.length) usedBy[FAMILIES[other].many] = named(other, users);
      }
      if (Object.keys(usedBy).length) warnings.push(`scripts that mention "${item.name}" may stop working: see usedBy (a match on the name, not proof of use)`);
      break;
    }
    case 'automationTask':
      if (item.isEnabled === false) warnings.push('the task is disabled: HelloID may not delete a disabled task');
      break;
    case 'delegatedFormCategory': {
      const forms = (await all('delegatedForm')).filter((f) => list(f.categoryGuids).some((g) => guidOf(g) === guidOf(item.delegatedFormCategoryGuid)));
      if (forms.length) {
        usedBy.delegated_forms = named('delegatedForm', forms);
        warnings.push(`${forms.length} delegated form(s) lose this category`);
      }
      break;
    }
    case 'delegatedForm':
      warnings.push('its activity history loses the link to the form; the dynamic form stays');
      break;
    case 'dataSource': {
      if (item.type === NATIVE) refusal = 'Refused: a native data source is part of HelloID and is not deleted.';
      const forms = (await all('dynamicForm')).filter((f) => dataSourceGuids(f.formSchema).includes(guidOf(item.dataSourceGUID)!));
      if (forms.length) usedBy.dynamic_forms = named('dynamicForm', forms);
      if (forms.length && !refusal) refusal = `Refused: dynamic form(s) ${usedBy.dynamic_forms!.join(', ')} use this data source: change them first.`;
      break;
    }
    case 'dynamicForm': {
      const own = new Set([guidOf(item.formOriginalGUID), guidOf(item.dynamicFormGUID)].filter((g) => g !== null));
      const forms = (await all('delegatedForm')).filter((f) => own.has(guidOf(f.dynamicFormGUID) ?? ''));
      const products = (await all('product')).filter((p) => own.has(guidOf(p.dynamicForm?.id) ?? ''));
      if (forms.length) usedBy.delegated_forms = named('delegatedForm', forms);
      if (products.length) usedBy.products = named('product', products);
      if (forms.length || products.length) refusal = `Refused: ${[...(usedBy.delegated_forms ?? []), ...(usedBy.products ?? [])].join(', ')} use this dynamic form: change them first.`;
      else warnings.push('a product that refers to an older version of this form is not found by this check');
      break;
    }
    case 'productCategory': {
      const id = guidOf(item.selfServiceCategoryGUID);
      const products = (await all('product')).filter((p) => list(p.categories).some((c) => guidOf(c?.id) === id));
      const only = products.filter((p) => list(p.categories).length === 1);
      if (products.length) usedBy.products = named('product', products);
      if (only.length) refusal = `Refused: this is the only category of product(s) ${named('product', only).join(', ')}: give them another category first.`;
      else if (products.length) warnings.push(`${products.length} product(s) lose this category`);
      break;
    }
    case 'product': {
      const groups = list(item.accessGroups);
      if (groups.length) warnings.push(`it is linked to ${groups.length} group(s): ${groups.map((g) => `"${g?.name ?? g?.id}"`).join(', ')}`);
      const actions = PRODUCT_STATES.reduce((n, state) => n + list(item[state]).length, 0) + list(item.actions).length;
      if (actions) warnings.push(`its ${actions} action(s) are deleted with it`);
      warnings.push('requests and owners of the product lose it');
      break;
    }
  }
  if (notChecked.size) warnings.push(`not checked (no allowRead flag): ${[...notChecked].join(', ')}`);
  return { usedBy, warnings, ...(refusal ? { refusal } : {}) };
}

interface DeletePlanData {
  kind: Kind;
  id: string;
  name: string;
}

function readerFor(environment: ResolvedEnvironment, context: AppContext, signal: AbortSignal): ItemReader {
  return new ItemReader(new PublicApi(environment.name, environment.config, { ...context.api, signal }));
}

/** The item by its ID; undefined when it is not in HelloID's list. */
async function read(reader: ItemReader, kind: Kind, id: string): Promise<Any | undefined> {
  const row = await reader.byId(kind, id);
  return row ? reader.whole(kind, row) : undefined;
}

const fingerprints = (item: Any | undefined, checks: Checks | undefined) => ({ item: item ?? null, usedBy: checks?.usedBy ?? null });

const kindArgument = z.enum(KINDS).describe('What to delete');

export const planServiceAutomationDelete = defineTool({
  name: 'helloid_plan_service_automation_delete',
  title: 'Plan deleting a Service Automation item',
  description:
    'Plans deleting one Service Automation item (public API): a variable, task, delegated form or its category, data source, dynamic ' +
    'form, product or product category. Reads the item and what still uses it, in the areas the environment may read. Refused: a native ' +
    'data source, a data source that a dynamic form uses, a dynamic form that a delegated form or product uses, the only category of a ' +
    'product. Returns what would be deleted, what uses it, warnings and a plan ID for helloid_apply_service_automation_delete (valid 30 ' +
    'minutes, this MCP session only). Deletes nothing. Only when the user asked for the delete. Needs mode "write", allowDelete, and ' +
    'allowRead and allowWrite of the item\'s area (no login).',
  access: 'delete',
  area: 'plan',
  environment: true,
  input: {
    kind: kindArgument,
    id: z.string().min(1).describe('The item\'s ID (GUID) from the list tools'),
  },
  output: {
    planId: z.string(),
    expiresAt: z.string(),
    kind: z.string(),
    id: z.string(),
    name: z.string().describe('The item\'s current name: helloid_apply_service_automation_delete needs it as confirmName, exactly'),
    deleteRequest: z.string(),
    usedBy: z.record(z.string(), z.array(z.string())).describe('What still uses the item'),
    warnings: z.array(z.string()),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(call, context) {
    const { kind, id } = call.args;
    const { environment } = call;
    requireArea(environment.name, environment.config, FAMILIES[kind].area, 'write');
    const reader = readerFor(environment, context, call.signal);
    const item = await read(reader, kind, id);
    if (!item) throw new NotFoundError(`There is no ${FAMILIES[kind].label} with ID '${id}' in '${environment.name}'.`);
    const checks = await checksOf(reader, environment, kind, item);
    if (checks.refusal) throw new RefusedError(checks.refusal);
    const name = nameOf(kind, item);
    const realId = String(item[FAMILIES[kind].idKey]);
    const plan = context.plans.create<DeletePlanData>({
      environment: environment.name,
      sessionId: call.sessionId,
      kind: SA_DELETE_PLAN_KIND,
      items: fingerprints(item, checks),
      data: { kind, id: realId, name },
    });
    const path = DELETE_PATH[kind](item);
    const warningText = checks.warnings.length ? ` Warnings: ${checks.warnings.join('; ')}.` : '';
    return {
      summary:
        `Plan ${plan.id} (valid 30 minutes): delete ${FAMILIES[kind].label} "${name}".${warningText} Deleting is for real: run it with ` +
        `helloid_apply_service_automation_delete, with confirmName exactly "${name}".`,
      structured: { planId: plan.id, expiresAt: new Date(plan.expiresAt).toISOString(), kind, id: realId, name, deleteRequest: `DELETE /api/v1${path}`, usedBy: checks.usedBy, warnings: checks.warnings },
    };
  },
});

export const applyServiceAutomationDelete = defineTool({
  name: 'helloid_apply_service_automation_delete',
  title: 'Delete a Service Automation item (apply a delete plan)',
  description:
    'DELETES a Service Automation item from HelloID, for real; it cannot be undone. Runs a plan of helloid_plan_service_automation_delete: ' +
    'reads the item and what uses it again and refuses when anything changed ("plan again"), refuses unless confirmName is exactly the ' +
    'item\'s current name, deletes it and reads back that it is gone. A plan runs at most once, in the MCP session that made it, within 30 ' +
    'minutes. The item as it was (secrets masked) is written to the audit log. Needs mode "write", allowDelete, and allowRead and allowWrite ' +
    'of the item\'s area.',
  access: 'delete',
  area: 'plan',
  environment: true,
  input: {
    planId: z.string().min(1).describe('The plan ID from helloid_plan_service_automation_delete'),
    confirmName: z.string().describe('The item\'s current name, exactly (as the plan shows it); anything else is refused'),
  },
  output: { kind: z.string(), id: z.string(), name: z.string(), deleteRequest: z.string(), deleted: z.boolean().describe('Read back: the item is gone') },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async handler(call, context) {
    const { environment } = call;
    return context.locks.run(environment.name, async () => {
      const plan = context.plans.get<DeletePlanData>(call.args.planId, { environment: environment.name, sessionId: call.sessionId, kind: SA_DELETE_PLAN_KIND });
      const { kind, id } = plan.data;
      const family = FAMILIES[kind];
      requireArea(environment.name, environment.config, family.area, 'write');
      const reader = readerFor(environment, context, call.signal);
      const item = await read(reader, kind, id);
      const checks = item ? await checksOf(reader, environment, kind, item) : undefined;
      context.plans.verify(plan, fingerprints(item, checks));
      if (!item || !checks) throw new RefusedError(`Refused: the ${family.label} '${id}' is no longer in HelloID; plan again.`);
      const name = nameOf(kind, item);
      if (call.args.confirmName !== name) {
        throw new RefusedError(`Refused: confirmName ${JSON.stringify(call.args.confirmName)} is not exactly the current name of the ${family.label} (${JSON.stringify(name)}). Nothing was deleted.`);
      }
      if (checks.refusal) throw new RefusedError(checks.refusal);
      context.plans.markApplied(plan);
      const path = DELETE_PATH[kind](item);
      const label = `${family.label} "${name}" (${id})`;
      let failure: unknown;
      try {
        await reader.api.write('DELETE', path);
      } catch (error) {
        failure = error;
      }
      reader.forget();
      const after = await reader.byId(kind, id);
      if (after === undefined) call.recordChanges([{ item: label, before: auditItem(item), after: null }]);
      if (failure) throw failure;
      if (after !== undefined) throw new Error(`HelloID answered the delete of the ${label}, but it is still there.`);
      return { summary: `Deleted the ${label}.`, structured: { kind, id, name, deleteRequest: `DELETE /api/v1${path}`, deleted: true } };
    });
  },
});

export const serviceAutomationDeleteTools: ToolGroup = [planServiceAutomationDelete, applyServiceAutomationDelete];
