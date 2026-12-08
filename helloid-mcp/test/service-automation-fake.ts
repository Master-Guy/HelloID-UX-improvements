// A fake public API of HelloID (made-up data), as a fetch. It has the traps of the real one: a product
// without its on* lists loses its actions, a delegated form with groups that are not GUIDs loses its
// groups, every post of a dynamic form is a new version, and so on.

type Any = any;

export const PORTAL = 'https://sa.example.test';
export const KEY = 'fake-api-key-1234';
export const SECRET = 'fake-api-secret-5678';
const AUTH = `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString('base64')}`;

export const G = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const ID = {
  plain: G(1), secret: G(2), named: G(3),
  task: G(11), disabledTask: G(12), taskVariable: G(13),
  category: G(21), form: G(22), taskOfForm: G(23),
  staticSource: G(31), psSource: G(32), nativeSource: G(33),
  dynamic: G(41), dynamicVersion: G(42),
  productCategory: G(51), product: G(52), action: G(53), workflow: G(54), otherCategory: G(55), otherWorkflow: G(56),
  users: G(61), admins: G(62), pool: G(71),
} as const;

export interface Sent {
  method: string;
  path: string;
  body: Any;
  headers: Record<string, string>;
}

export interface FakeApi {
  data: Any;
  sent: Sent[];
  writes(): Sent[];
  fetch: typeof fetch;
  /** Answers before the routes, when it gives one. */
  before: ((sent: Sent, url: URL) => Response | undefined) | undefined;
}

const json = (body: Any, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const copy = <T>(value: T): T => structuredClone(value);

export function makeData(): Any {
  return {
    variables: [
      { automationVariableGuid: ID.plain, name: 'BaseUrl', value: 'https://x.example.test', secret: false },
      { automationVariableGuid: ID.secret, name: 'Hidden', value: 'clear-variable-value', secret: true },
      { automationVariableGuid: ID.named, name: 'ApiToken', value: 'clear-named-value', secret: false },
    ],
    tasks: [
      {
        automationTaskGuid: ID.task, id: G(99), name: 'Sync', objectGuid: '00000000-0000-0000-0000-000000000000', agentPoolGUID: ID.pool, metaData: null, isEnabled: true, automationContainer: 1,
        variables: [
          { automationVariableGuid: G(14), name: 'powerShellScript', value: 'Write-Information "run"\n$password = "clear-literal-value"\n', typeConstraint: 'string', secret: false },
          { automationVariableGuid: G(15), name: 'useTemplate', value: 'false', typeConstraint: 'string', secret: false },
          { automationVariableGuid: ID.taskVariable, name: 'taskHidden', value: 'clear-task-value', typeConstraint: 'string', secret: true },
        ],
      },
      { automationTaskGuid: ID.disabledTask, id: G(98), name: 'Off', objectGuid: null, agentPoolGUID: null, metaData: null, isEnabled: false, automationContainer: 1, variables: [] },
    ],
    delegatedCategories: [{ delegatedFormCategoryGuid: ID.category, name: { en: 'Users', nl: 'Gebruikers' } }],
    delegatedForms: [
      {
        delegatedFormGUID: ID.form, name: 'Create user', slug: 'create-user', dynamicFormGUID: ID.dynamic, isEnabled: true, useFaIcon: true, faIcon: 'fa fa-user',
        accessGroups: [{ groupGUID: ID.users, name: 'Users', source: 'Local' }], categoryGuids: [ID.category],
        task: { id: ID.taskOfForm, name: 'Create user', script: 'Write-Information "create"', includedVariableNames: ['Hidden'], agentPoolId: null, runInCloud: true },
      },
    ],
    dataSources: [
      { dataSourceGUID: ID.staticSource, name: 'Colours', type: 2, value: [{ name: 'red', password: 'clear-row-value' }], model: [{ key: 'name', type: 0 }] },
      { dataSourceGUID: ID.psSource, name: 'People', type: 4, runInCloud: true, script: 'Write-Output 1', input: [{ key: 'apiKey', type: 0, options: 1, inputFieldType: 2, predefinedValue: 'clear-input-value' }], model: [{ key: 'id', type: 0 }] },
      { dataSourceGUID: ID.nativeSource, name: 'HelloID Users', type: 1, nativeType: 1, model: [], input: [] },
    ],
    forms: [
      {
        formOriginalGUID: ID.dynamic, dynamicFormGUID: ID.dynamicVersion, version: 2, isPendingDelete: false, isUpdated: false, name: 'User form',
        formSchema: [
          { key: 'person', type: 'grid', templateOptions: { label: 'Password', useDataSource: true, dataSourceConfig: { dataSourceGuid: ID.psSource } } },
          { key: 'pw', type: 'password', templateOptions: { label: 'Secret' }, defaultValue: 'clear-default-value' },
        ],
      },
    ],
    productCategories: [
      { selfServiceCategoryGUID: ID.productCategory, name: 'Software', isEnabled: true, useFaIcon: true, faIcon: 'fa-book', icon: null },
      { selfServiceCategoryGUID: ID.otherCategory, name: 'Hardware', isEnabled: true, useFaIcon: false, faIcon: null, icon: null },
    ],
    products: [
      {
        productId: ID.product, name: 'Office', description: 'd', code: 'OFFICE1', visibility: 'All', categories: [{ id: ID.productCategory, name: 'Software' }], approvalWorkflow: { id: ID.workflow, name: 'Default' },
        agentPool: null, resourceOwnerGroup: { id: ID.admins, name: 'Local/Admins' }, dynamicForm: { id: ID.dynamicVersion, name: 'User form' }, accessGroups: [{ id: ID.users, name: 'Users' }], price: null, maxCount: null,
        actions: [{ actionGUID: G(57), name: 'Old', options: 1, variables: [{ id: G(58), name: 'v', value: 'clear-action-value', realValue: 'clear-action-value', options: 1, secret: true }] }],
        onRequest: [], onApprove: [{ id: ID.action, name: 'Grant', script: 'Write-Information "grant"', includedVariableNames: [], agentPoolId: ID.pool, runInCloud: false }], onDeny: [], onReturn: [], onWithdrawn: [],
      },
    ],
    groups: [
      { groupGuid: ID.users, name: 'Users', source: 'Local', isDeleted: false },
      { groupGuid: ID.admins, name: 'Admins', source: 'Local', isDeleted: false },
    ],
    agentPools: [{ agentPoolGUID: ID.pool, name: 'Default pool' }],
  };
}

export function startFakeApi(): FakeApi {
  let made = 900;
  const newGuid = () => G(++made);
  const fake: FakeApi = { data: makeData(), sent: [], writes: () => fake.sent.filter((s) => s.method !== 'GET'), before: undefined, fetch: undefined as never };
  const bad = (message: string, status = 400) => json({ message }, status);

  const upsert = (rows: Any[], idKey: string, body: Any, merge: (current: Any, body: Any) => Any, fresh: (body: Any) => Any): Response => {
    if (body[idKey]) {
      const index = rows.findIndex((r) => r[idKey] === body[idKey]);
      if (index < 0) return bad('not found in database');
      rows[index] = merge(rows[index], body);
      return json(rows[index]);
    }
    const row = { ...fresh(body), [idKey]: newGuid() };
    rows.push(row);
    return json(row);
  };
  const strip = (row: Any, ...keys: string[]) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
  const paged = (rows: Any[], url: URL) => rows.slice(Number(url.searchParams.get('skip') ?? 0), Number(url.searchParams.get('skip') ?? 0) + Number(url.searchParams.get('take') ?? 100));

  const route = (sent: Sent, url: URL): Response => {
    const { method, body } = sent;
    const d = fake.data;
    const path = url.pathname.replace('/api/v1', '');
    const one = (prefix: string) => (path.startsWith(`${prefix}/`) ? decodeURIComponent(path.slice(prefix.length + 1)) : null);
    const all = `${method} ${path}`;
    if (all === 'GET /automation/variables') return json(d.variables);
    if (all === 'POST /automation/variable') {
      if (d.variables.some((v: Any) => v.name === body.name)) return bad('Variable name already exists');
      const row = { automationVariableGuid: newGuid(), name: body.name, value: body.value, secret: body.secret };
      d.variables.push(row);
      return json(row);
    }
    if (method === 'PUT' && one('/automation/variable')) {
      const row = d.variables.find((v: Any) => v.name === one('/automation/variable'));
      if (!row || !('value' in body)) return bad(`bad value ${body.value}`);
      row.value = body.value;
      return json(row);
    }
    if (all === 'GET /automationtasks') return json(d.tasks.filter((t: Any) => t.isEnabled || url.searchParams.get('includeDisabledTasks') === 'true').map((t: Any) => ({ ...t, variables: [] })));
    if (method === 'GET' && one('/automationtasks')) return json(d.tasks.find((t: Any) => t.automationTaskGuid === one('/automationtasks')) ?? null);
    if (all === 'POST /automationtasks/powershell') {
      const script = body.powerShellScript === undefined ? [] : [{ name: 'powerShellScript', value: body.powerShellScript, secret: false }];
      if (body.automationTaskGuid) {
        const row = d.tasks.find((t: Any) => t.automationTaskGuid === body.automationTaskGuid && t.isEnabled);
        if (!row) return bad('No AutomationTask with GUID could be found');
        row.name = body.name;
        if ('agentPoolGuid' in body) row.agentPoolGUID = body.agentPoolGuid;
        if (body.variables) row.variables = [...script, { name: 'useTemplate', value: 'false', secret: false }, ...body.variables.map((v: Any) => ({ automationVariableGuid: newGuid(), ...v, secret: false }))]; // (never a secret)
        return json(row);
      }
      const row = { automationTaskGuid: newGuid(), id: newGuid(), name: body.name, objectGuid: null, agentPoolGUID: body.agentPoolGuid ?? null, metaData: null, isEnabled: body.isEnabled, automationContainer: body.automationContainer, variables: [...script, ...body.variables] };
      d.tasks.push(row);
      return json(row);
    }
    if (all === 'GET /delegatedformcategories') return json(d.delegatedCategories);
    if (all === 'POST /delegatedformcategories' && body.id) return bad('an ID means an update');
    if (all === 'POST /delegatedformcategories') return upsert(d.delegatedCategories, 'delegatedFormCategoryGuid', body, (c, b) => ({ ...c, ...b }), (b) => b);
    if (all === 'GET /delegatedforms') return json({ total: d.delegatedForms.length, data: paged(d.delegatedForms, url).map((f) => ({ ...f, task: null })) });
    if (method === 'GET' && one('/delegatedforms')) return json(d.delegatedForms.find((f: Any) => f.delegatedFormGUID === one('/delegatedforms')) ?? null);
    if (all === 'POST /delegatedforms') {
      if (!d.forms.some((f: Any) => f.formOriginalGUID === body.dynamicFormGUID)) return bad('dynamic form not found');
      // (groups that are not GUIDs are dropped)
      const accessGroups = (body.accessGroups ?? []).filter((g: Any) => typeof g === 'string').map((g: string) => ({ groupGUID: g, name: d.groups.find((x: Any) => x.groupGuid === g)?.name, source: 'Local' }));
      return upsert(d.delegatedForms, 'delegatedFormGUID', body, (c, b) => ({ ...c, ...b, accessGroups }), (b) => ({ ...b, accessGroups, task: { id: newGuid(), ...b.task } }));
    }
    if (all === 'GET /datasource/all') return json(d.dataSources);
    if (all === 'POST /datasource') {
      if (!body.model || !body.type || (body.type === 4 ? body.script === undefined : body.value === undefined)) return new Response('Internal error', { status: 500 });
      return upsert(d.dataSources, 'dataSourceGUID', body, (_c, b) => b, (b) => b);
    }
    if (all === 'GET /forms') return json({ total: d.forms.length, data: paged(d.forms, url).map((f) => strip(f, 'formSchema')) });
    if (method === 'GET' && one('/forms')) return json(d.forms.find((f: Any) => [f.formOriginalGUID, f.dynamicFormGUID].includes(one('/forms'))) ?? null);
    if (all === 'POST /forms') {
      if (body.dynamicFormGUID) {
        const row = d.forms.find((f: Any) => f.dynamicFormGUID === body.dynamicFormGUID);
        if (!row) return bad('not found');
        Object.assign(row, body, { dynamicFormGUID: newGuid(), version: row.version + 1 });
        return json(row);
      }
      const id = newGuid();
      const row = { formOriginalGUID: id, version: 1, isPendingDelete: false, isUpdated: false, ...body, dynamicFormGUID: id };
      d.forms.push(row);
      return json(row);
    }
    if (all === 'GET /selfservice/categories') return json(d.productCategories);
    if (all === 'POST /selfservice/categories') {
      const defaults = { name: null, isEnabled: false, useFaIcon: false, faIcon: null, icon: null };
      return upsert(d.productCategories, 'selfServiceCategoryGUID', body, (_c, b) => ({ ...defaults, ...b }), (b) => ({ ...defaults, ...b }));
    }
    if (all === 'GET /products') return json(paged(d.products, url).map((p) => strip(p, 'actions', 'onRequest', 'onApprove', 'onDeny', 'onReturn', 'onWithdrawn')));
    if (method === 'GET' && one('/products')) return json(d.products.find((p: Any) => p.productId === one('/products')) ?? null);
    if (all === 'POST /products') {
      if (!body.categories?.length) return bad('Categories can not be empty');
      if (!body.code) return bad('code can not be empty or missing when updating');
      const current = d.products.find((p: Any) => p.productId === body.productId);
      if (current && current.code !== body.code) return bad("Changing an existing product's code (SKU) is not supported");
      // (HelloID has two workflows; only the first is used by a product)
      const workflows: Record<string, string> = { [ID.workflow]: 'Default', [ID.otherWorkflow]: 'Manager' };
      if (body.approvalWorkflow && !workflows[body.approvalWorkflow.id]) return bad(`Approval workflow with id '${body.approvalWorkflow.id}' could not be found`);
      if (body.approvalWorkflow) body.approvalWorkflow = { id: body.approvalWorkflow.id, name: workflows[body.approvalWorkflow.id] };
      const states = Object.fromEntries(['onRequest', 'onApprove', 'onDeny', 'onReturn', 'onWithdrawn'].map((s) => [s, (body[s] ?? []).map((t: Any) => ({ id: newGuid(), ...t }))]));
      const shape = (c: Any, b: Any) => ({
        ...c, ...b, ...states, accessGroups: c.accessGroups ?? [], actions: b.actions ?? [],
        categories: b.categories.map((x: Any) => ({ id: x.id, name: d.productCategories.find((p: Any) => p.selfServiceCategoryGUID === x.id)?.name })),
        approvalWorkflow: b.approvalWorkflow ?? { id: ID.workflow, name: 'Default' },
      });
      // (a code is stored in capitals)
      return upsert(d.products, 'productId', body, shape, (b) => shape({}, { ...b, code: b.code.toUpperCase() }));
    }
    const link = /^\/groups\/([^/]+)\/selfserviceproducts(?:\/([^/]+))?$/.exec(path);
    if (link && method === 'POST') {
      d.products.find((p: Any) => p.productId === body.selfServiceProductGUID).accessGroups.push({ id: link[1], name: d.groups.find((g: Any) => g.groupGuid === link[1])?.name });
      return new Response('', { status: 200 });
    }
    if (link && method === 'DELETE') {
      const product = d.products.find((p: Any) => p.productId === link[2]);
      product.accessGroups = product.accessGroups.filter((g: Any) => g.id !== link[1]);
      return new Response('', { status: 200 });
    }
    // Deletes: by GUID, a variable by name
    if (method === 'DELETE') {
      const tables: Array<[string, string, string]> = [
        ['/automation/variable', 'variables', 'name'], ['/automationtasks/powershell', 'tasks', 'automationTaskGuid'], ['/delegatedformcategories', 'delegatedCategories', 'delegatedFormCategoryGuid'],
        ['/delegatedforms', 'delegatedForms', 'delegatedFormGUID'], ['/datasource', 'dataSources', 'dataSourceGUID'], ['/forms', 'forms', 'formOriginalGUID'],
        ['/selfservice/categories', 'productCategories', 'selfServiceCategoryGUID'], ['/products', 'products', 'productId'],
      ];
      for (const [prefix, table, key] of tables) {
        const id = one(prefix);
        if (id === null || id.includes('/')) continue;
        const index = d[table].findIndex((row: Any) => row[key] === id);
        if (index < 0) return bad('not found', 404);
        d[table].splice(index, 1);
        return new Response('', { status: 200 });
      }
    }
    if (all === 'GET /groups') return json(paged(d.groups, url));
    if (all === 'GET /agentpools') return json(d.agentPools);
    return new Response('Not found', { status: 404 });
  };

  fake.fetch = (async (input: Any, init: Any = {}) => {
    const url = new URL(String(input));
    const sent: Sent = { method: init.method ?? 'GET', path: url.pathname + url.search, body: init.body ? JSON.parse(init.body) : undefined, headers: { ...init.headers } };
    fake.sent.push(sent);
    const early = fake.before?.(sent, url);
    if (early) return early;
    if (url.origin !== PORTAL) return new Response('wrong host', { status: 418 });
    if (sent.headers.Authorization !== AUTH) return new Response('', { status: 401 });
    const response = route(copy(sent), url);
    return response;
  }) as typeof fetch;
  return fake;
}
