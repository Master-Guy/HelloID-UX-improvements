// The kinds of Service Automation items the public API covers: how each is listed, read and matched,
// and what it refers to. The data is HelloID's own JSON, of many shapes; it is handled as `any`.

import type { Area } from '../config.ts';
import { inBatches, NotFoundError } from '../helloid/exports.ts';
import { isPlainObject } from '../safety.ts';
import type { PublicApi } from './api.ts';

export type Any = any;

export const KINDS = ['variable', 'automationTask', 'delegatedFormCategory', 'delegatedForm', 'dataSource', 'dynamicForm', 'productCategory', 'product'] as const;
export type Kind = (typeof KINDS)[number];

/** What an item can refer to. */
export type RefKind = 'group' | 'agentPool' | 'dynamicForm' | 'dataSource' | 'delegatedFormCategory' | 'productCategory' | 'approvalWorkflow';
/** What an item refers to, as an export file has it (a dynamic form: id is formOriginalGUID). */
export interface Reference {
  type: RefKind;
  id: string;
  name: string | null;
  dynamicFormGUID?: string;
}

export const PRODUCT_STATES = ['onRequest', 'onApprove', 'onDeny', 'onReturn', 'onWithdrawn'] as const;
/** type of a data source */
export const NATIVE = 1;
const NO_GUID = '00000000-0000-0000-0000-000000000000';

/** A GUID that is filled in, in lower case, or null. */
export const guidOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() && value !== NO_GUID ? value.trim().toLowerCase() : null);
const seg = (value: unknown) => encodeURIComponent(String(value));

export interface Family {
  kind: Kind;
  area: Area;
  /** For the tool names and texts. */
  one: string;
  many: string;
  label: string;
  /** The key of its GUID. */
  idKey: string;
  list(api: PublicApi): Promise<Any[]>;
  /** The whole item (the list has only a part of it); null: not there. */
  get?(api: PublicApi, id: string): Promise<Any>;
  nameOf(item: Any): string | null;
  /** The text it is matched by in another environment (default: its name). */
  keyOf?(item: Any): string | null;
  /** More GUIDs it can be found by. */
  alsoIds?(item: Any): unknown[];
  /** What the list tool shows. */
  row(item: Any): Record<string, unknown>;
  /** It has scripts. */
  scripts?: boolean;
  /** The keys a plan can change, and the ones that are only read (given unchanged they are ignored). */
  writable: readonly string[];
  fixed: readonly string[];
  ignored: readonly string[];
}

const areaOf = { variable: 'Automation', automationTask: 'Automation', delegatedFormCategory: 'DelegatedForms', delegatedForm: 'DelegatedForms', dataSource: 'DynamicForms', dynamicForm: 'DynamicForms', productCategory: 'SelfService', product: 'SelfService' } as const satisfies Record<Kind, Area>;

const plainName = (item: Any) => (typeof item?.name === 'string' ? item.name : null);
const keys = (item: Any, ...names: string[]) => Object.fromEntries(names.map((name) => [name, item?.[name] ?? null]));

export const FAMILIES: Record<Kind, Family> = {
  variable: {
    kind: 'variable', area: areaOf.variable, one: 'variable', many: 'variables', label: 'variable', idKey: 'automationVariableGuid',
    list: (api) => api.list('/automation/variables'),
    nameOf: plainName,
    row: (v) => keys(v, 'name', 'value', 'secret'),
    writable: ['name', 'value'], fixed: ['secret'], ignored: ['automationVariableGuid'],
  },
  automationTask: {
    kind: 'automationTask', area: areaOf.automationTask, one: 'automation_task', many: 'automation_tasks', label: 'task', idKey: 'automationTaskGuid',
    list: (api) => api.list('/automationtasks?includeDisabledTasks=true'),
    get: (api, id) => api.get(`/automationtasks/${seg(id)}`),
    nameOf: plainName,
    scripts: true,
    row: (t) => keys(t, 'name', 'isEnabled', 'automationContainer', 'agentPoolGUID'),
    writable: ['name', 'agentPoolGUID', 'variables'], fixed: ['automationContainer', 'objectGuid', 'metaData', 'isEnabled'], ignored: ['automationTaskGuid', 'id'],
  },
  delegatedFormCategory: {
    kind: 'delegatedFormCategory', area: areaOf.delegatedFormCategory, one: 'delegated_form_category', many: 'delegated_form_categories', label: 'delegated form category', idKey: 'delegatedFormCategoryGuid',
    list: (api) => api.list('/delegatedformcategories'),
    nameOf: (c) => (isPlainObject(c?.name) ? ((c.name.en ?? Object.values(c.name).find((n) => typeof n === 'string' && n) ?? null) as string | null) : plainName(c)),
    row: () => ({}),
    writable: ['name'], fixed: [], ignored: ['delegatedFormCategoryGuid'],
  },
  delegatedForm: {
    kind: 'delegatedForm', area: areaOf.delegatedForm, one: 'delegated_form', many: 'delegated_forms', label: 'delegated form', idKey: 'delegatedFormGUID',
    list: (api) => api.total('/delegatedforms', (f) => f?.delegatedFormGUID),
    get: (api, id) => api.get(`/delegatedforms/${seg(id)}`),
    nameOf: plainName,
    scripts: true,
    row: (f) => keys(f, 'slug', 'isEnabled', 'dynamicFormGUID'),
    writable: ['name', 'slug', 'dynamicFormGUID', 'isEnabled', 'useFaIcon', 'faIcon', 'accessGroups', 'categoryGuids', 'task'],
    fixed: [],
    ignored: ['delegatedFormGUID', 'adConfigurationGUID', 'templateID', 'useManagedUsers', 'useUsersFromGroups', 'sourceGroups', 'adCommentAttribute'],
  },
  dataSource: {
    kind: 'dataSource', area: areaOf.dataSource, one: 'data_source', many: 'data_sources', label: 'data source', idKey: 'dataSourceGUID',
    list: (api) => api.list('/datasource/all'),
    nameOf: plainName,
    scripts: true,
    row: (d) => keys(d, 'type', 'nativeType', 'runInCloud'),
    writable: ['name', 'value', 'script', 'runInCloud', 'input', 'model'], fixed: ['type', 'nativeType'], ignored: ['dataSourceGUID'],
  },
  dynamicForm: {
    kind: 'dynamicForm', area: areaOf.dynamicForm, one: 'dynamic_form', many: 'dynamic_forms', label: 'dynamic form', idKey: 'formOriginalGUID',
    list: (api) => api.total('/forms', (f) => f?.formOriginalGUID),
    get: (api, id) => api.get(`/forms/${seg(id)}`),
    nameOf: plainName,
    alsoIds: (f) => [f?.dynamicFormGUID],
    row: (f) => keys(f, 'dynamicFormGUID', 'version'),
    writable: ['name', 'formSchema'], fixed: [], ignored: ['formOriginalGUID', 'dynamicFormGUID', 'version', 'isPendingDelete', 'isUpdated'],
  },
  productCategory: {
    kind: 'productCategory', area: areaOf.productCategory, one: 'product_category', many: 'product_categories', label: 'product category', idKey: 'selfServiceCategoryGUID',
    list: (api) => api.list('/selfservice/categories'),
    nameOf: plainName,
    row: (c) => keys(c, 'isEnabled'),
    writable: ['name', 'isEnabled', 'useFaIcon', 'faIcon', 'icon'], fixed: [], ignored: ['selfServiceCategoryGUID'],
  },
  product: {
    kind: 'product', area: areaOf.product, one: 'product', many: 'products', label: 'product', idKey: 'productId',
    list: (api) => api.pages('/products', (p) => p?.productId),
    get: (api, id) => api.get(`/products/${seg(id)}`),
    nameOf: plainName,
    scripts: true,
    keyOf: (p) => (typeof p?.code === 'string' ? p.code : null),
    row: (p) => keys(p, 'code', 'visibility'),
    writable: [
      'name', 'description', 'categories', 'resourceOwnerGroup', 'agentPool', 'dynamicForm', ...PRODUCT_STATES, 'hasTimeLimit', 'managerCanOverrideDuration',
      'limitType', 'ownershipMaxDuration', 'showPrice', 'price', 'icon', 'useFaIcon', 'faIcon', 'allowMultipleRequests', 'hasRiskFactor', 'riskFactor',
      'maxCount', 'sourceIdentifier', 'visibility', 'returnOnUserDisable', 'requestComment', 'accessGroups', 'approvalWorkflow',
    ],
    fixed: ['code', 'actions'],
    ignored: ['productId'],
  },
};

/** What an object can be referred to by. */
interface Ref {
  id: string;
  /** The value to write (the version GUID of a dynamic form in a product: see versionOf). */
  item: Any;
  names: string[];
  ids: string[];
}

const REF_LISTS: Record<Exclude<RefKind, 'approvalWorkflow'>, { path(api: PublicApi): Promise<Any[]>; id: string; kind?: Kind }> = {
  group: { path: (api) => api.pages('/groups', (g) => g?.groupGuid), id: 'groupGuid' },
  agentPool: { path: (api) => api.list('/agentpools'), id: 'agentPoolGUID' },
  dynamicForm: { path: FAMILIES.dynamicForm.list, id: 'formOriginalGUID', kind: 'dynamicForm' },
  dataSource: { path: FAMILIES.dataSource.list, id: 'dataSourceGUID', kind: 'dataSource' },
  delegatedFormCategory: { path: FAMILIES.delegatedFormCategory.list, id: 'delegatedFormCategoryGuid', kind: 'delegatedFormCategory' },
  productCategory: { path: FAMILIES.productCategory.list, id: 'selfServiceCategoryGUID', kind: 'productCategory' },
};

/** Reads items of one environment; each list is read once (until forget). */
export class ItemReader {
  readonly api: PublicApi;
  private readonly lists = new Map<string, Promise<Any[]>>();
  private workflows: Promise<Map<string, string | null>> | undefined;

  constructor(api: PublicApi) {
    this.api = api;
  }

  /** The lists are read again (after a write). */
  forget(): void {
    this.lists.clear();
    this.workflows = undefined;
  }

  private memo(key: string, read: () => Promise<Any[]>): Promise<Any[]> {
    let rows = this.lists.get(key);
    if (!rows) {
      rows = read();
      this.lists.set(key, rows);
      rows.catch(() => this.lists.delete(key));
    }
    return rows;
  }

  list(kind: Kind): Promise<Any[]> {
    return this.memo(kind, () => FAMILIES[kind].list(this.api));
  }

  /** The whole item of a row of the list. */
  async whole(kind: Kind, row: Any): Promise<Any> {
    const family = FAMILIES[kind];
    if (!family.get) return row;
    const id = row?.[family.idKey];
    const item = await family.get(this.api, id);
    // (an unknown GUID answers 200 with null)
    if (!isPlainObject(item)) throw new NotFoundError(`There is no ${family.label} with ID '${id}' in '${this.api.environment}'.`);
    return item;
  }

  /** The row with this GUID, or undefined. */
  async byId(kind: Kind, id: unknown): Promise<Any | undefined> {
    const guid = guidOf(id);
    if (!guid) return undefined;
    const family = FAMILIES[kind];
    return (await this.list(kind)).find((row) => [row?.[family.idKey], ...(family.alsoIds?.(row) ?? [])].some((own) => guidOf(own) === guid));
  }

  /** The rows with this key (its name, or a product's code). */
  async byKey(kind: Kind, key: string | null): Promise<Any[]> {
    if (key === null) return [];
    const family = FAMILIES[kind];
    const keyOf = family.keyOf ?? family.nameOf;
    const wanted = key.trim().toLowerCase();
    return (await this.list(kind)).filter((row) => keyOf(row)?.trim().toLowerCase() === wanted);
  }

  /** The one item by ID, or by name (a product also by code). */
  async find(kind: Kind, by: { id?: string | undefined; name?: string | undefined }): Promise<Any> {
    const family = FAMILIES[kind];
    if ((by.id === undefined) === (by.name === undefined)) throw new Error('Give id or name (one of them).');
    let rows: Any[];
    if (by.id !== undefined) {
      const row = await this.byId(kind, by.id);
      rows = row ? [row] : [];
    } else {
      const wanted = by.name!.trim().toLowerCase();
      rows = (await this.list(kind)).filter((row) => family.nameOf(row)?.trim().toLowerCase() === wanted);
      if (!rows.length && family.keyOf) rows = await this.byKey(kind, by.name!);
    }
    const what = by.id !== undefined ? `ID '${by.id}'` : `the name '${by.name}'`;
    if (!rows.length) {
      throw new NotFoundError(
        `There is no ${family.label} with ${what} in '${this.api.environment}'.`,
      );
    }
    if (rows.length > 1) throw new Error(`There are ${rows.length} of ${family.label} with ${what}: give the id.`);
    return this.whole(kind, rows[0]);
  }

  // --- references

  /**
   * The approval workflows that products here use, by GUID, with their names (the public API has no
   * list of workflows: one product per workflow is read for its name).
   */
  approvalWorkflows(): Promise<Map<string, string | null>> {
    let found = this.workflows;
    if (!found) {
      found = (async () => {
        const byId = new Map<string, string | null>();
        const first = new Map<string, Any>();
        for (const row of await this.list('product')) {
          const id = guidOf(row?.approvalWorkflow?.id);
          if (id && !first.has(id)) first.set(id, row);
        }
        for (const [id, row] of first) {
          const named = typeof row.approvalWorkflow?.name === 'string' ? row.approvalWorkflow.name : (await this.whole('product', row).catch(() => null))?.approvalWorkflow?.name;
          byId.set(id, typeof named === 'string' && named ? named : null);
        }
        return byId;
      })();
      this.workflows = found;
      found.catch(() => {
        this.workflows = undefined;
      });
    }
    return found;
  }

  private async refs(kind: Exclude<RefKind, 'approvalWorkflow'>): Promise<Ref[]> {
    const def = REF_LISTS[kind];
    const rows = def.kind ? await this.list(def.kind) : await this.memo(`ref ${kind}`, () => def.path(this.api));
    return rows.flatMap((row) => {
      const id = guidOf(row?.[def.id]);
      if (!id || (kind === 'group' && row.isDeleted === true)) return [];
      const name = def.kind ? FAMILIES[def.kind].nameOf(row) : plainName(row);
      const names = name === null ? [] : [name.trim().toLowerCase()];
      if (kind === 'group' && name !== null && typeof row.source === 'string') names.push(`${row.source}/${name}`.trim().toLowerCase());
      return [{ id, item: row, names, ids: [id, ...(def.kind ? (FAMILIES[def.kind].alsoIds?.(row) ?? []) : []).flatMap((i) => guidOf(i) ?? [])] }];
    });
  }

  /** The object that has this GUID, or else the only one with this name; undefined: there is none. Throws when several have the name. */
  async ref(kind: Exclude<RefKind, 'approvalWorkflow'>, guid: string, name: string | undefined): Promise<Any | undefined> {
    const all = await this.refs(kind);
    const own = all.find((r) => r.ids.includes(guid));
    if (own) return own.item;
    if (name === undefined) return undefined;
    const named = all.filter((r) => r.names.includes(name.trim().toLowerCase()));
    if (named.length > 1) throw new Error(`Several of ${kind} are named "${name}".`);
    return named[0]?.item;
  }

  /** What an item refers to, by name. A list that cannot be read gives no names. */
  async references(kind: Kind, item: Any): Promise<Reference[]> {
    const found: Reference[] = [];
    const add = (reference: Reference) => {
      if (!found.some((f) => f.type === reference.type && f.id === reference.id)) found.push(reference);
    };
    const note = (refKind: RefKind, guid: unknown, name: unknown) => {
      const id = guidOf(guid);
      if (id) add({ type: refKind, id, name: typeof name === 'string' && name ? name : null });
    };
    const look = async (refKind: Exclude<RefKind, 'approvalWorkflow'>, ...guids: unknown[]) => {
      const wanted = guids.map(guidOf).filter((g) => g !== null);
      if (!wanted.length) return;
      const all = await this.refs(refKind).catch(() => [] as Ref[]);
      for (const guid of wanted) {
        const ref = all.find((r) => r.ids.includes(guid));
        const def = REF_LISTS[refKind];
        if (ref && refKind === 'dynamicForm') add({ type: refKind, id: ref.id, name: FAMILIES.dynamicForm.nameOf(ref.item), dynamicFormGUID: ref.item.dynamicFormGUID });
        else note(refKind, guid, ref && (def.kind ? FAMILIES[def.kind].nameOf(ref.item) : ref.item.name));
      }
    };
    const list = (value: unknown): Any[] => (Array.isArray(value) ? value : []);
    switch (kind) {
      case 'automationTask':
        await look('agentPool', item.agentPoolGUID);
        break;
      case 'delegatedForm':
        for (const g of list(item.accessGroups)) note('group', g?.groupGUID, g?.name);
        await look('delegatedFormCategory', ...list(item.categoryGuids));
        await look('dynamicForm', item.dynamicFormGUID);
        await look('agentPool', item.task?.agentPoolId);
        break;
      case 'dynamicForm':
        await look('dataSource', ...dataSourceGuids(item.formSchema));
        break;
      case 'product':
        for (const c of list(item.categories)) note('productCategory', c?.id, c?.name);
        for (const g of list(item.accessGroups)) note('group', g?.id, g?.name);
        note('group', item.resourceOwnerGroup?.id, item.resourceOwnerGroup?.name);
        note('agentPool', item.agentPool?.id, item.agentPool?.name);
        note('approvalWorkflow', item.approvalWorkflow?.id, item.approvalWorkflow?.name);
        await look('dynamicForm', item.dynamicForm?.id);
        await look('agentPool', ...PRODUCT_STATES.flatMap((state) => list(item[state]).map((task) => task?.agentPoolId)));
        break;
      default:
        break;
    }
    return found;
  }

  /** Every item of a kind, whole. */
  async all(kind: Kind, onFail: (name: string, error: unknown) => void): Promise<Any[]> {
    const rows = await this.list(kind);
    const read = await inBatches(rows, async (row: Any) => {
      try {
        return await this.whole(kind, row);
      } catch (error) {
        onFail(FAMILIES[kind].nameOf(row) ?? '?', error);
        return null;
      }
    });
    return read.filter((item) => item !== null);
  }
}

const DATA_SOURCE_KEY = /^dataSourceGuid$/i;

/** The GUIDs of the data sources in a form's schema. */
export function dataSourceGuids(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(dataSourceGuids);
  if (!isPlainObject(value)) return [];
  return Object.entries(value).flatMap(([key, inner]) => {
    const guid = DATA_SOURCE_KEY.test(key) ? guidOf(inner) : null;
    return guid ? [guid] : dataSourceGuids(inner);
  });
}

/** A form's schema with the GUIDs of its data sources replaced. */
export function withDataSources(value: unknown, guidFor: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map((item) => withDataSources(item, guidFor));
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => {
      const guid = DATA_SOURCE_KEY.test(key) ? guidOf(inner) : null;
      return [key, guid ? (guidFor.get(guid) === guid ? inner : (guidFor.get(guid) ?? inner)) : withDataSources(inner, guidFor)];
    }),
  );
}
