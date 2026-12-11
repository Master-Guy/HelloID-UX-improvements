// Service Automation: the public API client, the flags, every kind, and the import rules, against a
// fake public API with the traps of the real one.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { PublicApi } from '../src/serviceautomation/api.ts';
import { KINDS } from '../src/serviceautomation/families.ts';
import { hasSecret, maskItem, maskScript, restoreItem, restoreScript } from '../src/serviceautomation/secrets.ts';
import type { AuditWriter } from '../src/audit.ts';
import { auditLines, auditText, callOk, callTool, makeConfig, removeDir, resultText, startTestServer, tempDir, type TestServer, TOKEN } from './helpers.ts';
import { type FakeApi, G, ID, KEY, PORTAL, SECRET, startFakeApi } from './service-automation-fake.ts';

type Any = any;

const AREAS = ['Automation', 'DelegatedForms', 'DynamicForms', 'SelfService'];
const ALL_FLAGS = Object.fromEntries(AREAS.flatMap((area) => [[`allowRead${area}`, true], [`allowWrite${area}`, true]]));
const TOOLS: Record<string, [string, string, string]> = {
  variable: ['variables', 'variable', 'Automation'],
  automationTask: ['automation_tasks', 'automation_task', 'Automation'],
  delegatedFormCategory: ['delegated_form_categories', 'delegated_form_category', 'DelegatedForms'],
  delegatedForm: ['delegated_forms', 'delegated_form', 'DelegatedForms'],
  dataSource: ['data_sources', 'data_source', 'DynamicForms'],
  dynamicForm: ['dynamic_forms', 'dynamic_form', 'DynamicForms'],
  productCategory: ['product_categories', 'product_category', 'SelfService'],
  product: ['products', 'product', 'SelfService'],
};

let fake: FakeApi;
let dir: string;
let server: TestServer;
let client: Client;
const answers: string[] = [];

async function start(environment: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, audit?: AuditWriter): Promise<void> {
  const config = makeConfig(undefined, dir, { training: { baseUrl: PORTAL, mode: 'write', api: { key: KEY, secret: SECRET }, ...ALL_FLAGS, ...environment } }, extra);
  server = await startTestServer(config, { fetch: fake.fetch, apiRetryMs: 1, ...(audit ? { audit } : {}) });
  client = await server.connect();
}
async function restart(environment: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<void> {
  await server.close();
  await start(environment, extra);
}

beforeEach(async () => {
  dir = tempDir();
  fake = startFakeApi();
  answers.length = 0;
  await start();
});
afterEach(async () => {
  // Never a secret or the credentials, in no answer and not in the audit
  const everything = answers.join('\n') + auditText(dir);
  assert.doesNotMatch(everything, /clear-/);
  for (const hidden of [KEY, SECRET, Buffer.from(`${KEY}:${SECRET}`).toString('base64')]) assert.ok(!everything.includes(hidden));
  await server.close();
  removeDir(dir);
});

const env = (args: Record<string, unknown> = {}) => ({ environment: 'training', ...args });
async function ok(name: string, args: Record<string, unknown> = {}): Promise<Any> {
  const result = await callTool(client, name, env(args));
  answers.push(JSON.stringify(result));
  assert.notEqual(result.isError, true, resultText(result));
  return result.structuredContent;
}
async function refused(name: string, args: Record<string, unknown>, pattern: RegExp): Promise<void> {
  const result = await callTool(client, name, env(args));
  answers.push(JSON.stringify(result));
  assert.equal(result.isError, true, resultText(result));
  assert.match(resultText(result), pattern);
}
const get = async (kind: string, by: Record<string, unknown>) => (await ok(`helloid_get_${TOOLS[kind]![1]}`, by)).file;
/** A made-up file of a kind. */
const file = (kind: string, item: Any, references: Any[] = []) => ({ contents: kind, source: 'publicApi', [kind]: item, references });
const planRemoving = (kind: string, content: Any) => ok('helloid_plan_service_automation', { area: TOOLS[kind]![2], files: [{ content }], removeGroups: true });
const plan = (kind: string, ...contents: Any[]) => ok('helloid_plan_service_automation', { area: TOOLS[kind]![2], files: contents.map((content) => ({ content })) });
const apply = (planId: string) => ok('helloid_apply_service_automation', { planId });
/** Plans and applies one item that must be done. */
async function done(kind: string, ...contents: Any[]): Promise<Any> {
  const planned = await plan(kind, ...contents);
  assert.ok(planned.planId, planned.overview);
  assert.deepEqual(fake.writes(), [], 'planning writes nothing');
  const applied = await apply(planned.planId);
  assert.equal(applied.failed, 0, applied.overview);
  return { planned, applied };
}
/** Plans one item that must be refused. */
async function skip(kind: string, content: Any, pattern: RegExp): Promise<void> {
  const planned = await plan(kind, content);
  assert.equal(planned.planId, null, planned.overview);
  assert.equal(planned.entries[0].status, 'skip');
  assert.match(planned.entries[0].details.join('\n'), pattern);
  assert.deepEqual(fake.writes(), []);
}

describe('the API client', () => {
  const api = (baseUrl = PORTAL) =>
    new PublicApi('training', makeConfig(undefined, dir, { training: { baseUrl, mode: 'read', api: { key: KEY, secret: SECRET } } }).environments.training!, { fetch: fake.fetch, retryMs: 1 });

  it('sends Basic credentials and a client name to baseUrl + /api/v1', async () => {
    await api().get('/agentpools');
    const { path, headers } = fake.sent[0]!;
    assert.equal(path, '/api/v1/agentpools');
    assert.equal(headers.Authorization, `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString('base64')}`);
    assert.equal(headers['User-Agent'], 'helloid-mcp');
  });

  it('follows a redirect on the same host only, and never for a write', async () => {
    fake.before = (sent) => (sent.path === '/api/v1/agentpools' ? new Response(null, { status: 302, headers: { location: '/api/v1/groups' } }) : undefined);
    assert.equal((await api().get('/agentpools')).length, 2);
    fake.sent.length = 0;
    for (const location of ['https://evil.example.test/api/v1/groups', 'http://sa.example.test/api/v1/groups', '//evil.example.test/']) {
      fake.before = () => new Response(null, { status: 302, headers: { location } });
      await assert.rejects(api().get('/agentpools'), /a redirect to another host/);
    }
    assert.equal(fake.sent.length, 3, 'nothing was sent to the other host');
    fake.before = () => new Response(null, { status: 307, headers: { location: '/api/v1/other' } });
    fake.sent.length = 0;
    await assert.rejects(api().write('POST', '/groups', {}), /a redirect.*not followed/);
    assert.equal(fake.sent.length, 1);
    fake.before = () => new Response(null, { status: 302, headers: { location: '/api/v1/agentpools' } });
    await assert.rejects(api().get('/agentpools'), /not followed/, 'a loop ends');
  });

  it('tries a GET again, never a write', async () => {
    let fails = 2;
    fake.before = () => (fails-- > 0 ? new Response('busy', { status: 503 }) : undefined);
    assert.equal((await api().get('/agentpools')).length, 1);
    assert.equal(fake.sent.length, 3);
    for (const status of [429, 500]) {
      fake.sent.length = 0;
      fake.before = () => new Response('busy', { status });
      await assert.rejects(api().get('/agentpools'), new RegExp(`answered ${status}`));
      assert.equal(fake.sent.length, 3);
    }
    fake.sent.length = 0;
    await assert.rejects(api().write('POST', '/groups', { a: 1 }), /answered 500/);
    fake.before = () => new Response('no', { status: 404 });
    await assert.rejects(api().get('/agentpools'), /answered 404/);
    assert.equal(fake.sent.length, 2, 'a write and a 404 are sent once');
    fake.before = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };
    await assert.rejects(api().get('/agentpools'), /could not be reached for GET \/agentpools \(ECONNRESET\)/);
  });

  it('scrubs the credentials, and leaves out the message after a write with a secret', async () => {
    const encoded = Buffer.from(`${KEY}:${SECRET}`).toString('base64');
    fake.before = () => new Response(JSON.stringify({ message: `no ${KEY} ${SECRET} ${encoded}` }), { status: 400 });
    await assert.rejects(api().get('/agentpools'), (error: Error) => {
      assert.match(error.message, /no \*\*\* \*\*\* \*\*\*/);
      return true;
    });
    fake.before = (sent) => new Response(JSON.stringify({ message: `bad ${JSON.stringify(sent.body)}` }), { status: 409 });
    await assert.rejects(api().write('POST', '/x', { name: 'v', value: 'hidden-value', secret: true }), (error: Error) => {
      assert.doesNotMatch(error.message, /hidden-value/);
      return true;
    });
    await assert.rejects(api().write('POST', '/x', { name: 'v' }), /answered 409 for POST \/x: bad/);
    fake.before = () => new Response('<html>a page</html>', { status: 403 });
    await assert.rejects(api().get('/x'), /answered 403 for GET \/x$/);
  });

  it('reads lists in pages, and until total', async () => {
    const rows = Array.from({ length: 2500 }, (_, i) => ({ id: i }));
    fake.before = (_sent, url) => {
      const skip = Number(url.searchParams.get('skip'));
      const take = Number(url.searchParams.get('take'));
      if (url.pathname.endsWith('/bare')) return Response.json(rows.slice(skip, skip + take));
      if (url.pathname.endsWith('/unpaged')) return Response.json(rows);
      if (url.pathname.endsWith('/total')) return Response.json({ total: 2500, data: rows.slice(skip, skip + 400) });
      return Response.json({ total: 5, data: [] });
    };
    assert.equal((await api().pages('/bare', (r) => r.id)).length, 2500);
    assert.equal((await api().pages('/unpaged', (r) => r.id)).length, 2500, 'a list that ignores skip and take');
    assert.equal((await api().total('/total', (r) => r.id)).length, 2500, 'smaller pages than asked for');
    await assert.rejects(api().total('/short', (r) => r.id), /gave 0 of 5 rows/);
  });
});

describe('flags and modes', () => {
  it('every read needs the flag of its area, and the API key; no login is needed', async () => {
    for (const area of AREAS) {
      await restart({ [`allowRead${area}`]: false });
      for (const [many, one, own] of Object.values(TOOLS)) {
        if (own === area) {
          await refused(`helloid_list_${many}`, {}, new RegExp(`environments\\.training\\.allowRead${area} is false`));
          await refused(`helloid_get_${one}`, { name: 'x' }, new RegExp(`allowRead${area} is false`));
        } else await ok(`helloid_list_${many}`);
      }
      await refused('helloid_export_service_automation', { area }, new RegExp(`allowRead${area} is false`));
      await refused('helloid_plan_service_automation', { area, files: [{ content: {} }] }, new RegExp(`allowRead${area} is false`));
    }
    await restart({ api: undefined });
    await refused('helloid_list_variables', {}, /environments\.training\.api .* is not set/);
    assert.ok(auditLines(dir).filter((l) => l.result === 'refused').length > 10);
  });

  it('plan needs mode plan, apply mode write and the write flag; readOnly blocks both', async () => {
    const content = file('variable', { name: 'BaseUrl', value: 'new' });
    const files = { area: 'Automation', files: [{ content }] };
    await restart({ mode: 'read' });
    await refused('helloid_plan_service_automation', files, /needs mode "plan"/);
    await restart({}, { safety: { readOnly: true } });
    await ok('helloid_list_variables');
    await refused('helloid_plan_service_automation', files, /safety\.readOnly is true/);
    await refused('helloid_apply_service_automation', { planId: 'x' }, /safety\.readOnly is true/);
    await restart({ mode: 'plan' });
    const planned = await ok('helloid_plan_service_automation', files);
    await refused('helloid_apply_service_automation', { planId: planned.planId }, /needs mode "write"/);
    await restart({ allowWriteAutomation: false });
    const second = await ok('helloid_plan_service_automation', files);
    await refused('helloid_apply_service_automation', { planId: second.planId }, /allowWriteAutomation is false/);
    assert.deepEqual(fake.writes(), []);
  });

  it('lists the flags, not the credentials', async () => {
    await restart({ allowWriteSelfService: false });
    const environment = (await callOk(client, 'helloid_list_environments')).environments[0];
    answers.push(JSON.stringify(environment));
    assert.equal(environment.apiConfigured, true);
    assert.deepEqual(environment.areas.at(-1), { area: 'SelfService', read: true, write: false });
  });

  it('a plan is applied once, and not when HelloID changed', async () => {
    const planned = await plan('variable', file('variable', { name: 'BaseUrl', value: 'new' }));
    fake.data.variables[0].value = 'changed meanwhile';
    await refused('helloid_apply_service_automation', { planId: planned.planId }, /HelloID changed since the plan/);
    const second = await plan('variable', file('variable', { name: 'BaseUrl', value: 'new' }));
    await apply(second.planId);
    await refused('helloid_apply_service_automation', { planId: second.planId }, /applied already/);
    await refused('helloid_apply_plan', { planId: second.planId }, /./);
    // (an item that was new and is there now)
    const third = await plan('variable', file('variable', { name: 'Fresh', value: 'x' }));
    fake.data.variables.push({ automationVariableGuid: G(500), name: 'Fresh', value: 'y', secret: false });
    await refused('helloid_apply_service_automation', { planId: third.planId }, /HelloID changed since the plan/);
  });
});

describe('reads and export', () => {
  it('lists and gets every kind, with search, paging and masked secrets', async () => {
    for (const kind of KINDS) {
      const [many, one] = TOOLS[kind]!;
      const listed = await ok(`helloid_list_${many}`);
      assert.ok(listed.total > 0, kind);
      const { id, name } = listed.items[0];
      const { file: byId } = await ok(`helloid_get_${one}`, { id });
      assert.equal(byId.contents, kind);
      assert.equal(byId.source, 'publicApi');
      assert.equal(byId.secretsIncluded, false);
      assert.equal(byId.id, id);
      assert.equal(byId.name, name);
      assert.deepEqual((await get(kind, { name: name.toUpperCase() }))[kind], byId[kind]);
      await refused(`helloid_get_${one}`, { name: 'nothing' }, /There is no/);
      await refused(`helloid_get_${one}`, {}, /id or name/);
    }
    const found = await ok('helloid_list_variables', { search: 'BASE', limit: 1 });
    assert.deepEqual(found.items, [{ id: ID.plain, name: 'BaseUrl', values: { name: 'BaseUrl', value: 'https://x.example.test', secret: false } }]);
    const tasks = await ok('helloid_list_automation_tasks');
    assert.deepEqual(tasks.items.map((t: Any) => [t.name, t.values.isEnabled]), [['Off', false], ['Sync', true]], 'disabled tasks too');
    assert.equal((await get('automationTask', { name: 'Off' })).automationTask.isEnabled, false);
    assert.equal((await get('product', { name: 'OFFICE1' })).id, ID.product, 'by code');
  });

  it('an unknown GUID that answers 200 with null is not found', async () => {
    fake.before = (sent) => (sent.path === `/api/v1/products/${ID.product}` ? Response.json(null) : undefined);
    await refused('helloid_get_product', { id: ID.product }, /There is no product with ID/);
  });

  it('gives the references by name, the secrets and the lines of secret literals', async () => {
    const form = await get('delegatedForm', { id: ID.form });
    assert.deepEqual(form.references, [
      { type: 'group', id: ID.users, name: 'Users' },
      { type: 'delegatedFormCategory', id: ID.category, name: 'Users' },
      { type: 'dynamicForm', id: ID.dynamic, name: 'User form', dynamicFormGUID: ID.dynamicVersion },
    ]);
    const dynamic = await get('dynamicForm', { id: ID.dynamic });
    assert.deepEqual(dynamic.references, [{ type: 'dataSource', id: ID.psSource, name: 'People' }]);
    assert.equal(dynamic.dynamicForm.formSchema[1].defaultValue, '***');
    assert.equal(dynamic.dynamicForm.formSchema[0].templateOptions.label, 'Password', 'a label is not a secret');
    const task = await ok('helloid_get_automation_task', { id: ID.task });
    assert.match(task.file.automationTask.variables[0].value, /\$password = "\*\*\*"/);
    assert.deepEqual(task.file.possibleSecrets, [{ field: 'variables[powerShellScript].value', lines: [2] }]);
    assert.match(task.warnings[0], /line 2/);
    assert.deepEqual((await get('variable', { name: 'Hidden' })).secrets, [{ key: 'value', hasValue: true }]);
    assert.equal((await get('variable', { name: 'ApiToken' })).variable.value, '***', 'a name that says it is a secret');
    const source = await get('dataSource', { name: 'Colours' });
    assert.deepEqual(source.dataSource.value, [{ name: 'red', password: '***' }]);
    assert.equal((await get('dataSource', { name: 'People' })).dataSource.input[0].predefinedValue, '***');
    const product = await get('product', { id: ID.product });
    assert.equal(product.product.actions[0].variables[0].realValue, '***');
  });

  it('exports an area, also when an item cannot be read', async () => {
    fake.before = (sent) => (sent.path === `/api/v1/forms/${ID.dynamic}` ? new Response('', { status: 404 }) : undefined);
    const result = await ok('helloid_export_service_automation', { area: 'DynamicForms' });
    assert.deepEqual(result.counts, { dataSource: 3, dynamicForm: 0 });
    assert.equal(result.complete, false);
    assert.match(result.couldNotRead[0], /dynamic form "User form"/);
    fake.before = undefined;
    for (const area of AREAS) {
      const { uri, complete } = await ok('helloid_export_service_automation', { area });
      assert.equal(complete, true);
      const text = ((await client.readResource({ uri })).contents[0] as Any).text as string;
      answers.push(text);
      const data = JSON.parse(text);
      assert.equal(data.contents, 'backups');
      // What was exported can be planned: nothing to do, except for what cannot be imported
      const planned = await ok('helloid_plan_service_automation', { area, files: [{ name: 'backup', content: text }] });
      assert.equal(planned.planId, null, planned.overview);
      assert.ok(planned.entries.every((e: Any) => e.status === 'same' || /native/.test(e.details[0])), planned.overview);
    }
    assert.deepEqual(fake.writes(), []);
  });
});

describe('variables', () => {
  it('changes the value, with PUT', async () => {
    await done('variable', file('variable', { name: 'BaseUrl', value: 'https://new.example.test' }));
    assert.deepEqual(fake.writes().map((w) => [w.method, w.path, w.body]), [['PUT', '/api/v1/automation/variable/BaseUrl', { name: 'BaseUrl', value: 'https://new.example.test' }]]);
  });

  it('a masked value is never written; a given secret always is', async () => {
    const hidden = await get('variable', { name: 'Hidden' });
    const planned = await plan('variable', hidden, file('variable', { name: 'ApiToken', value: '***' }));
    assert.deepEqual(planned.entries.map((e: Any) => e.status), ['same', 'same']);
    await skip('variable', file('variable', { ...hidden.variable, secret: false }), /"secret" of a variable cannot be changed/);
    // (the same value: the plan does not tell; a flag that is only in HelloID)
    const guess = await plan('variable', file('variable', { name: 'Hidden', value: fake.data.variables[1].value }));
    assert.equal(guess.entries[0].status, 'todo');
    assert.deepEqual(guess.entries[0].details, ['value: "***" -> "***"']);
    await apply(guess.planId);
    assert.equal(fake.writes().length, 1);
  });

  it('makes new ones, a masked one empty and reported', async () => {
    const { planned } = await done('variable', file('variable', { name: 'NewSecret', value: '***', secret: true }), file('variable', { automationVariableGuid: ID.plain, name: 'Plain2', value: 5 }));
    assert.match(planned.entries[0].details.join('\n'), /made EMPTY/);
    assert.deepEqual(fake.writes().map((w) => [w.method, w.body]), [
      ['POST', { name: 'NewSecret', value: '', secret: true }],
      ['POST', { name: 'Plain2', value: 5, secret: false }],
    ], 'matched by name only, and without a GUID');
    await skip2(file('variable', { name: 'has-hyphen', value: 'x' }), /letters, digits and underscores/);
    await skip2(file('variable', { name: 'NoValue' }), /needs a value/);
    await skip2(file('variable', { name: 'BaseUrl', valeu: 'x' }), /"valeu" is not a key/);
  });
  const skip2 = async (content: Any, pattern: RegExp) => {
    const planned = await plan('variable', content);
    assert.match(planned.overview, pattern);
    assert.equal(planned.planId, null);
  };

  it('an error of a write does not repeat the value', async () => {
    const planned = await plan('variable', file('variable', { name: 'Hidden', value: 'clear-new-value' }));
    fake.before = (sent) => (sent.method === 'PUT' ? Response.json({ message: `bad value ${sent.body.value}` }, { status: 409 }) : undefined);
    const applied = await apply(planned.planId);
    assert.equal(applied.failed, 1);
    assert.match(applied.overview, /the message is left out/);
  });
});

describe('automation tasks', () => {
  it('changes the script of an enabled task, and keeps what is masked', async () => {
    fake.data.tasks[0].variables.pop();
    fake.data.tasks[0].variables.push({ automationVariableGuid: G(16), name: 'apiTokenName', value: 'clear-plain-in-helloid', typeConstraint: 'string', secret: false });
    const task = await get('automationTask', { id: ID.task });
    assert.equal(task.automationTask.variables[2].value, '***', 'its name says it is a secret');
    task.automationTask.variables[0].value += 'Write-Information "more"\n';
    await done('automationTask', task);
    const [sent] = fake.writes();
    assert.equal(sent!.path, '/api/v1/automationtasks/powershell');
    assert.equal(sent!.body.automationTaskGuid, ID.task);
    assert.equal(sent!.body.powerShellScript, 'Write-Information "run"\n$password = "clear-literal-value"\nWrite-Information "more"\n');
    assert.deepEqual(sent!.body.variables, [{ name: 'apiTokenName', value: 'clear-plain-in-helloid', typeConstraint: 'string', secret: false }], 'plain text in HelloID already: as it is');
    assert.ok(!('isEnabled' in sent!.body));
    await skip2(file('automationTask', { name: 'Sync', variables: [{ name: 'apiTokenName', value: 'clear-guess' }] }), /has a secret or a name that says so/);
  });
  const skip2 = async (content: Any, pattern: RegExp) => {
    const planned = await plan('automationTask', content);
    assert.equal(planned.planId, null, planned.overview);
    assert.match(planned.overview, pattern);
  };

  it('a task with a secret variable is left alone, or refused: the API would make it plain text', async () => {
    const task = await get('automationTask', { id: ID.task });
    assert.equal((await plan('automationTask', task)).entries[0].status, 'same', 'unchanged');
    task.automationTask.variables[0].value += '# more';
    await skip('automationTask', task, /secret variable "taskHidden" in HelloID.*plain text/);
    await skip('automationTask', file('automationTask', { name: 'Sync', agentPoolGUID: null }), /secret variable "taskHidden"/);
    await skip('automationTask', file('automationTask', { name: 'Sync', variables: [{ name: 'taskHidden', value: fake.data.tasks[0].variables[2].value }] }), /secret variable "taskHidden"/);
    const script = { name: 'powerShellScript', value: 'Write-Output 1' };
    for (const variable of [{ name: 'v', value: 'x', secret: true }, { name: 'v', value: '***', secret: true }, { name: 'v', value: '***', secret: false }, { name: 'v', value: 'x', options: 1 }, { name: 'apiKey', value: 'clear-x', secret: false }]) {
      await skip('automationTask', file('automationTask', { name: 'New', variables: [script, variable] }), /the public API stores the variables of a task in plain text/);
    }
    fake.data.tasks[0].variables.pop();
    await skip('automationTask', file('automationTask', { name: 'Sync', variables: [{ name: 'v', value: '***' }] }), /plain text/);
    assert.deepEqual(fake.writes(), []);
  });

  it('refuses disabled tasks, templates and other containers; makes new ones enabled', async () => {
    assert.equal((await plan('automationTask', file('automationTask', { name: 'Off', isEnabled: false }))).entries[0].status, 'same');
    await skip('automationTask', file('automationTask', { name: 'Off', agentPoolGUID: ID.pool }), /cannot update disabled tasks/);
    await skip('automationTask', file('automationTask', { name: 'Off', isEnabled: true }), /"isEnabled" of a task cannot be changed/);
    await skip('automationTask', file('automationTask', { name: 'None', isEnabled: false }), /so none is made/);
    fake.data.tasks[0].variables.pop();
    await skip('automationTask', file('automationTask', { name: 'P', automationContainer: 2, variables: [] }), /container 1/);
    await skip('automationTask', file('automationTask', { name: 'P' }), /needs its script/);
    await skip('automationTask', file('automationTask', { automationTaskGuid: ID.task, name: 'Sync', automationContainer: 2 }), /"automationContainer" of a task cannot be changed/);
    fake.data.tasks[0].variables[1].value = 'true';
    await skip('automationTask', file('automationTask', { name: 'Sync', agentPoolGUID: null }), /template/);
    await done('automationTask', file('automationTask', { name: 'New', agentPoolGUID: G(700), variables: [{ name: 'powerShellScript', value: 'Write-Output 1' }] }, [{ type: 'agentPool', id: G(700), name: 'default POOL' }]));
    const { body } = fake.writes()[0]!;
    assert.deepEqual([body.isEnabled, body.automationContainer, body.useTemplate, body.powerShellScript, body.agentPoolGuid], [true, 1, false, 'Write-Output 1', ID.pool]);
    assert.ok(!('automationTaskGuid' in body));
  });

  it('refuses a script with a masked literal HelloID does not have', async () => {
    await skip('automationTask', file('automationTask', { name: 'Sync', variables: [{ name: 'powerShellScript', value: '$apiKey = "***"' }] }), /masked literal/);
    await skip('automationTask', file('automationTask', { name: 'New', variables: [{ name: 'powerShellScript', value: '$apiKey = "***"' }] }), /masked literal/);
  });
});

describe('delegated forms and categories', () => {
  it('always sends the groups as GUIDs, and keeps them when only something else changes', async () => {
    await done('delegatedForm', file('delegatedForm', { delegatedFormGUID: ID.form, name: 'Create a user' }));
    const { body } = fake.writes()[0]!;
    assert.deepEqual(body.accessGroups, [ID.users]);
    assert.equal(body.task.script, 'Write-Information "create"', 'the script is in the full body');
    assert.equal(body.isEnabled, true);
    assert.equal(fake.data.delegatedForms[0].accessGroups.length, 1);
    const applied = auditLines(dir).at(-1)!;
    assert.equal(applied.changes[0].before.name, 'Create user');
    assert.equal(applied.changes[0].after.name, 'Create a user');
  });

  it('a file as it was exported and edited keeps its groups (objects become GUIDs)', async () => {
    const form = await get('delegatedForm', { id: ID.form });
    form.delegatedForm.task.script = 'Write-Information "other"';
    await done('delegatedForm', form);
    assert.deepEqual(fake.writes()[0]!.body.accessGroups, [ID.users]);
    assert.equal(fake.writes()[0]!.body.task.id, ID.taskOfForm);
  });

  it('a form of another environment is made disabled, with everything mapped by name', async () => {
    const references = [
      { type: 'group', id: G(801), name: 'Local/Admins' },
      { type: 'delegatedFormCategory', id: G(802), name: 'users' },
      { type: 'dynamicForm', id: G(803), name: 'User form', dynamicFormGUID: G(804) },
    ];
    // (the GUID of a version: the form is referred to by formOriginalGUID)
    const item = { delegatedFormGUID: G(800), name: 'Delete user', slug: 'delete-user', isEnabled: true, dynamicFormGUID: G(804), accessGroups: [{ groupGUID: G(801), name: 'Admins' }], categoryGuids: [G(802)], task: { id: G(805), script: 'Write-Output 1', runInCloud: true, agentPoolId: null } };
    const { planned } = await done('delegatedForm', file('delegatedForm', item, references));
    assert.equal(planned.entries[0].status, 'note');
    const { body } = fake.writes()[0]!;
    assert.deepEqual([body.dynamicFormGUID, body.accessGroups, body.categoryGuids, body.isEnabled], [ID.dynamic, [ID.admins], [ID.category], false]);
    assert.ok(!('delegatedFormGUID' in body) && !('id' in body.task), 'GUIDs come from HelloID');
  });

  it('groups are added; only removeGroups removes them, for that call only', async () => {
    const content = file('delegatedForm', { delegatedFormGUID: ID.form, accessGroups: [ID.admins] });
    const planned = await plan('delegatedForm', content);
    assert.deepEqual(planned.entries[0].details, [
      `group to ADD: Local/Admins (${ID.admins})`,
      `group stays (not in the file; removeGroups removes it): Local/Users (${ID.users})`,
    ]);
    const removing = await planRemoving('delegatedForm', content);
    assert.deepEqual(removing.entries[0].details, [`group to ADD: Local/Admins (${ID.admins})`, `group to REMOVE: Local/Users (${ID.users})`]);
    await apply(planned.planId);
    assert.deepEqual(fake.writes()[0]!.body.accessGroups, [ID.users, ID.admins], 'the merged list');
    // (the plan that removes was made before: HelloID changed since)
    await refused('helloid_apply_service_automation', { planId: removing.planId }, /HelloID changed since the plan/);
    const again = await plan('delegatedForm', content);
    assert.equal(again.planId, null, 'not remembered: nothing to do');
    assert.match(again.entries[0].details[0], /group stays/);
    const last = await planRemoving('delegatedForm', content);
    await apply(last.planId);
    assert.deepEqual(fake.writes().at(-1)!.body.accessGroups, [ID.admins]);
    const none = await plan('delegatedForm', file('delegatedForm', { delegatedFormGUID: ID.form, accessGroups: [] }));
    assert.equal(none.planId, null, 'an empty list removes nothing');
  });

  it('a form whose groups change while the plan runs is not written', async () => {
    const planned = await planRemoving('delegatedForm', file('delegatedForm', { delegatedFormGUID: ID.form, name: 'New name', accessGroups: [ID.admins] }));
    // (after the check of the whole plan, and before the item is written)
    let reads = 0;
    fake.before = (sent) => {
      if (sent.path === `/api/v1/delegatedforms/${ID.form}` && ++reads === 2) fake.data.delegatedForms[0].accessGroups = [{ groupGUID: ID.users, name: 'Users', source: 'Local' }, { groupGUID: G(64), name: 'Late', source: 'Local' }];
      return undefined;
    };
    const applied = await apply(planned.planId);
    assert.equal(applied.failed, 1);
    assert.match(applied.overview, /the groups are not those of the plan any more: nothing was written/);
    assert.deepEqual(fake.writes(), []);
  });

  it('a write after which the groups are not those of the plan is a failure', async () => {
    const planned = await plan('delegatedForm', file('delegatedForm', { delegatedFormGUID: ID.form, accessGroups: [ID.admins] }));
    fake.before = (sent) => (sent.method === 'POST' ? Response.json({ delegatedFormGUID: ID.form }) : undefined); // (does nothing)
    const applied = await apply(planned.planId);
    assert.deepEqual([applied.done, applied.failed], [0, 1]);
    assert.match(applied.overview, /its groups in HelloID are not those of the plan/);
  });

  it('refuses what cannot be mapped, and ambiguous names', async () => {
    const item = { name: 'X', dynamicFormGUID: ID.dynamic, accessGroups: [G(801)] };
    await skip('delegatedForm', file('delegatedForm', item), /refers to a group with ID/);
    await skip('delegatedForm', file('delegatedForm', item, [{ type: 'group', id: G(801), name: 'Nobody' }]), /group "Nobody" that is not in HelloID/);
    fake.data.groups.push({ groupGuid: G(63), name: 'Users', source: 'AD' });
    await skip('delegatedForm', file('delegatedForm', item, [{ type: 'group', id: G(801), name: 'Users' }]), /Several of group are named "Users"/);
    fake.data.delegatedForms.push({ ...fake.data.delegatedForms[0], delegatedFormGUID: G(24) });
    await skip('delegatedForm', file('delegatedForm', { name: 'Create user', isEnabled: false }), /there are 2 of delegated form with this name/);
  });

  it('a category: only the given languages change; new ones can be used in the same plan', async () => {
    const category = file('delegatedFormCategory', { name: { en: 'Users', de: 'Benutzer' } });
    const fresh = file('delegatedFormCategory', { delegatedFormCategoryGuid: G(810), id: G(810), name: { en: 'Mailboxes' } });
    const form = file('delegatedForm', { delegatedFormGUID: ID.form, categoryGuids: [ID.category, G(810)] }, [{ type: 'delegatedFormCategory', id: G(810), name: 'Mailboxes' }]);
    const { planned } = await done('delegatedForm', form, category, fresh);
    assert.deepEqual(planned.entries.map((e: Any) => e.kind), ['delegatedFormCategory', 'delegatedFormCategory', 'delegatedForm']);
    assert.deepEqual(fake.writes()[0]!.body, { delegatedFormCategoryGuid: ID.category, name: { en: 'Users', nl: 'Gebruikers', de: 'Benutzer' } });
    assert.deepEqual(fake.writes()[1]!.body, { name: { en: 'Mailboxes' } }, 'a new one is sent without any ID (an ID means an update)');
    const made = fake.data.delegatedCategories[1];
    assert.ok(made.delegatedFormCategoryGuid !== G(810));
    assert.deepEqual(new Set(fake.data.delegatedForms[0].categoryGuids), new Set([ID.category, made.delegatedFormCategoryGuid]));
  });

  it('what needs a failed item fails too', async () => {
    const planned = await plan(
      'delegatedForm',
      file('delegatedFormCategory', { name: { en: 'Mailboxes' } }),
      file('delegatedForm', { delegatedFormGUID: ID.form, categoryGuids: [G(810)] }, [{ type: 'delegatedFormCategory', id: G(810), name: 'Mailboxes' }]),
    );
    fake.before = (sent) => (sent.method === 'POST' && sent.path.endsWith('/delegatedformcategories') ? Response.json({ message: 'no room' }, { status: 400 }) : undefined);
    const applied = await apply(planned.planId);
    assert.deepEqual([applied.done, applied.failed], [0, 2]);
    assert.match(applied.overview, /no room/);
    assert.match(applied.overview, /Mailboxes" that is not in HelloID/);
  });
});

describe('dynamic forms and data sources', () => {
  it('a form is only posted when it changed, with the GUID of its version', async () => {
    const form = await get('dynamicForm', { id: ID.dynamic });
    assert.equal((await plan('dynamicForm', form)).entries[0].status, 'same');
    form.dynamicForm.formSchema[0].templateOptions.label = 'Person';
    const { planned } = await done('dynamicForm', form);
    assert.match(planned.overview, /makes a new version/);
    const { body } = fake.writes()[0]!;
    assert.equal(body.dynamicFormGUID, ID.dynamicVersion);
    assert.equal(body.formSchema[1].defaultValue, 'clear-default-value', 'the masked default as it is');
    assert.equal(fake.data.forms[0].version, 3);
    assert.equal(fake.data.forms[0].formOriginalGUID, ID.dynamic);
  });

  it('maps the data sources in a schema by name, also one made in the same plan', async () => {
    const schema = (...guids: string[]) => guids.map((guid, i) => ({ key: `f${i}`, type: 'grid', templateOptions: { dataSourceConfig: { dataSourceGuid: guid } } }));
    const references = [{ type: 'dataSource', id: G(820), name: 'People' }, { type: 'dataSource', id: G(821), name: 'Sizes' }, { type: 'dataSource', id: G(822), name: 'HelloID Users' }];
    const { applied } = await done(
      'dynamicForm',
      file('dynamicForm', { formOriginalGUID: G(823), dynamicFormGUID: G(824), name: 'New form', formSchema: schema(G(820), G(821), G(822)) }, references),
      file('dataSource', { dataSourceGUID: G(821), name: 'Sizes', type: 2, value: [{ name: 'S' }], model: [{ key: 'name', type: 0 }] }),
    );
    const sizes = fake.data.dataSources.find((d: Any) => d.name === 'Sizes');
    const body = fake.writes().at(-1)!.body;
    assert.deepEqual(body.formSchema.map((f: Any) => f.templateOptions.dataSourceConfig.dataSourceGuid), [ID.psSource, sizes.dataSourceGUID, ID.nativeSource]);
    assert.ok(!('dynamicFormGUID' in body) && !('formOriginalGUID' in body) && !('dataSourceGUID' in fake.writes()[0]!.body));
    assert.match(applied.overview, /new dynamic form: ID/);
    await (async () => {
      const planned = await plan('dynamicForm', file('dynamicForm', { name: 'Other', formSchema: schema(G(830)) }));
      assert.match(planned.overview, /refers to a dataSource with ID/);
      assert.equal(planned.planId, null);
    })();
  });

  it('native data sources are never made or changed', async () => {
    await skip('dataSource', file('dataSource', { dataSourceGUID: ID.nativeSource, name: 'Renamed' }), /built in/);
    await skip('dataSource', file('dataSource', { name: 'Own native', type: 1 }), /built in/);
    await skip('dataSource', file('dataSource', { dataSourceGUID: ID.psSource, type: 2 }), /"type" of a data source cannot be changed/);
    await skip('dataSource', file('dataSource', { name: 'X', type: 2, model: [] }), /needs model/);
  });

  it('a data source is sent in full, with masked values as they are', async () => {
    const source = await get('dataSource', { name: 'People' });
    source.dataSource.script = 'Write-Output 2';
    await done('dataSource', source);
    assert.deepEqual(fake.writes()[0]!.body, { ...fake.data.dataSources[1], script: 'Write-Output 2', input: [{ key: 'apiKey', type: 0, options: 1, inputFieldType: 2, predefinedValue: 'clear-input-value' }] });
  });

  it('masked rows are matched by name; a row without one is refused', async () => {
    const source = await get('dataSource', { name: 'Colours' });
    source.dataSource.value.unshift({ name: 'blue', password: 'shown' });
    const { planned } = await done('dataSource', source);
    assert.doesNotMatch(planned.overview, /shown/);
    assert.deepEqual(fake.writes()[0]!.body.value, [{ name: 'blue', password: 'shown' }, { name: 'red', password: 'clear-row-value' }]);
    const other = await plan('dataSource', file('dataSource', { name: 'Colours', value: [{ password: '***' }] }));
    assert.match(other.overview, /the list "value" is of an entry that can't be found here/);
    fake.data.dataSources[0].value = [];
    const empty = await plan('dataSource', file('dataSource', { name: 'Colours', value: [{ name: 'red', password: '***' }] }));
    assert.match(empty.overview, /importing it would empty the secret/, 'an empty list in HelloID');
    assert.equal(empty.planId, null);
  });
});

describe('products and categories', () => {
  it('a product category is sent in full', async () => {
    await done('productCategory', file('productCategory', { name: 'Software', isEnabled: false }));
    assert.deepEqual(fake.writes()[0]!.body, { selfServiceCategoryGUID: ID.productCategory, name: 'Software', isEnabled: false, useFaIcon: true, faIcon: 'fa-book', icon: null });
  });

  it('a product: the on* lists are always sent, groups never, the code as it is', async () => {
    await done('product', file('product', { productId: ID.product, description: 'new' }));
    const [sent, ...more] = fake.writes();
    assert.deepEqual(more, []);
    for (const state of ['onRequest', 'onApprove', 'onDeny', 'onReturn', 'onWithdrawn']) assert.ok(Array.isArray(sent!.body[state]), state);
    assert.deepEqual(sent!.body.onApprove, [{ id: ID.action, name: 'Grant', script: 'Write-Information "grant"', includedVariableNames: [], agentPoolId: ID.pool, runInCloud: false }]);
    assert.ok(!('accessGroups' in sent!.body));
    assert.equal(sent!.body.code, 'OFFICE1');
    assert.deepEqual([sent!.body.categories, sent!.body.approvalWorkflow, sent!.body.dynamicForm, sent!.body.resourceOwnerGroup], [[{ id: ID.productCategory }], { id: ID.workflow }, { id: ID.dynamicVersion }, { id: ID.admins }]);
    assert.equal(sent!.body.actions[0].variables[0].realValue, 'clear-action-value', 'the legacy actions as they are');
    const product = fake.data.products[0];
    assert.deepEqual([product.onApprove.length, product.accessGroups.length, product.actions.length], [1, 1, 1]);
  });

  it('refuses another code or legacy actions', async () => {
    await skip('product', file('product', { productId: ID.product, code: 'OTHER' }), /"code" of a product cannot be changed/);
    await skip('product', file('product', { productId: ID.product, actions: [] }), /"actions" of a product cannot be changed/);
    await skip('product', file('product', { name: 'X', code: 'has-hyphen' }), /letters and digits/);
    await skip('product', file('product', { name: 'X', code: 'X1' }), /at least one category/);
  });

  it('approval workflow: one that a product uses, or a GUID of this environment (HelloID checks it)', async () => {
    // A GUID that no product uses: sent, and HelloID refuses it
    const unknown = await plan('product', file('product', { productId: ID.product, approvalWorkflow: { id: G(840) } }));
    assert.match(unknown.overview, /used by no other product here: HelloID checks its ID/);
    const failed = await apply(unknown.planId);
    assert.equal(failed.failed, 1);
    assert.match(failed.overview, /answered 400 for POST \/products/);
    // One that HelloID has
    fake.sent.length = 0;
    await done('product', file('product', { productId: ID.product, approvalWorkflow: { id: ID.otherWorkflow, name: 'Manager' } }));
    assert.deepEqual(fake.writes()[0]!.body.approvalWorkflow, { id: ID.otherWorkflow });
    assert.equal(fake.data.products[0].approvalWorkflow.name, 'Manager');
    // A new product of a file of this environment: its GUID is sent
    fake.sent.length = 0;
    const item = { productId: G(841), name: 'Pen', code: 'PEN1', categories: [{ id: ID.productCategory }], approvalWorkflow: { id: ID.otherWorkflow, name: 'Manager' } };
    const here = await done('product', { ...file('product', item), exportedFrom: PORTAL });
    assert.doesNotMatch(here.planned.overview, /default approval workflow/);
    assert.deepEqual(fake.writes()[0]!.body.approvalWorkflow, { id: ID.otherWorkflow });
  });

  it('approval workflow of another environment: by the name of one that a product here uses', async () => {
    const item = { productId: G(842), name: 'Desk', code: 'DESK1', categories: [{ id: ID.productCategory }], approvalWorkflow: { id: G(843), name: 'default' } };
    const { planned } = await done('product', { ...file('product', item), exportedFrom: 'https://other.example.test' });
    assert.doesNotMatch(planned.overview, /approval workflow/);
    assert.deepEqual(fake.writes()[0]!.body.approvalWorkflow, { id: ID.workflow });
    // A workflow that is not found, and nothing else changed: same, with the note
    const unknown = await plan('product', { ...file('product', { ...item, approvalWorkflow: { id: G(844), name: 'Nowhere' } }), exportedFrom: 'https://other.example.test' });
    assert.equal(unknown.entries[0].status, 'same');
    assert.match(unknown.overview, /keeps its own approval workflow: "Nowhere" is not found here/);
  });

  it('groups are linked and unlinked one by one, without a post of the product', async () => {
    const content = file('product', { productId: ID.product, accessGroups: [{ id: ID.admins, name: 'Admins' }] });
    const { planned } = await done('product', content);
    assert.deepEqual(planned.entries[0].details, [
      `group to ADD: Local/Admins (${ID.admins})`,
      `group stays (not in the file; removeGroups removes it): Users (${ID.users})`,
    ]);
    const link = { selfServiceProductGUID: ID.product };
    assert.deepEqual(fake.writes().map((w) => [w.method, w.path, w.body]), [['POST', `/api/v1/groups/${ID.admins}/selfserviceproducts`, link]], 'by default only added');
    fake.sent.length = 0;
    const removing = await planRemoving('product', content);
    assert.deepEqual(removing.entries[0].details, [`group to REMOVE: Users (${ID.users})`]);
    await apply(removing.planId);
    assert.deepEqual(fake.writes().map((w) => [w.method, w.path, w.body]), [['DELETE', `/api/v1/groups/${ID.users}/selfserviceproducts/${ID.product}`, undefined]]);
    assert.deepEqual(fake.data.products[0].accessGroups.map((g: Any) => g.id), [ID.admins]);
  });

  it('actions: matched by ID or name, new ones without an ID, removed ones are reported', async () => {
    const item = { productId: ID.product, onApprove: [{ id: G(850), name: 'Grant', script: 'Write-Output 1' }], onDeny: [{ id: G(851), name: 'Denied', script: 'Write-Output 2', runInCloud: true }] };
    await done('product', file('product', item));
    const { body } = fake.writes()[0]!;
    assert.deepEqual(body.onApprove, [{ id: ID.action, name: 'Grant', script: 'Write-Output 1', includedVariableNames: [], agentPoolId: ID.pool, runInCloud: false }]);
    assert.deepEqual(body.onDeny, [{ name: 'Denied', script: 'Write-Output 2', runInCloud: true }]);
    const gone = await plan('product', file('product', { productId: ID.product, onApprove: [] }));
    assert.match(gone.overview, /1 action\(s\) of onApprove will be removed/);
  });

  it('a product of another environment: matched by code; a new one is made Disabled, mapped by name', async () => {
    const references = [
      { type: 'productCategory', id: G(860), name: 'Hardware' },
      { type: 'group', id: G(861), name: 'Users' },
      { type: 'dynamicForm', id: G(862), name: 'User form', dynamicFormGUID: G(863) },
    ];
    const item = {
      productId: G(864), name: 'Laptop', code: 'Laptop1', visibility: 'All', categories: [{ id: G(860), name: 'Hardware' }], accessGroups: [{ id: G(861), name: 'Users' }],
      dynamicForm: { id: G(863), name: 'User form' }, approvalWorkflow: { id: G(865), name: 'Manager' }, actions: [], agentPool: null, resourceOwnerGroup: null,
      onRequest: [], onApprove: [{ id: G(866), name: 'A', script: 'Write-Output 1', runInCloud: true }], onDeny: [], onReturn: [], onWithdrawn: [],
    };
    const { planned } = await done('product', file('product', item, references));
    assert.match(planned.overview, /visibility Disabled/);
    assert.match(planned.overview, /default approval workflow/);
    const [sent, link] = fake.writes();
    assert.deepEqual([sent!.body.visibility, sent!.body.categories, sent!.body.dynamicForm], ['Disabled', [{ id: ID.otherCategory }], { id: ID.dynamicVersion }]);
    assert.ok(!('productId' in sent!.body) && !('approvalWorkflow' in sent!.body) && !('id' in sent!.body.onApprove[0]));
    assert.equal(link!.path, `/api/v1/groups/${ID.users}/selfserviceproducts`);
    // Again: matched by code, keeps its own workflow
    fake.sent.length = 0;
    assert.equal((await plan('product', file('product', { code: 'lapTOP1', name: 'Laptop' }))).entries[0].status, 'same', 'the code is compared case-insensitively');
    const again = await plan('product', file('product', { productId: G(864), code: 'laptop1', name: 'Laptop 2', approvalWorkflow: { id: G(865) } }));
    assert.match(again.overview, /keeps its own approval workflow: with ID '[^']+' is not found here/);
    await apply(again.planId);
    assert.equal(fake.writes()[0]!.body.code, 'LAPTOP1');
    assert.deepEqual(fake.writes()[0]!.body.approvalWorkflow, { id: ID.workflow });
  });

  it('the groups of a new product fail: the product is reported as it is', async () => {
    const planned = await plan('product', file('product', { name: 'Mouse', code: 'MOUSE1', categories: [{ id: ID.otherCategory }], accessGroups: [ID.users] }));
    fake.before = (sent) => (sent.path.includes('/selfserviceproducts') ? Response.json({ message: 'no link' }, { status: 400 }) : undefined);
    const applied = await apply(planned.planId);
    assert.deepEqual([applied.done, applied.failed], [0, 1]);
    assert.equal(auditLines(dir).at(-1)!.changes[0].after.code, 'MOUSE1', 'what was done is in the audit');
  });
});

describe('files', () => {
  it('skips what is not of the area, not imported or not of the public API', async () => {
    const planned = await ok('helloid_plan_service_automation', {
      area: 'Automation',
      files: [
        { name: 'a', content: file('product', { name: 'x' }) },
        { name: 'b', content: file('group', { name: 'x' }) },
        { name: 'c', content: file('agentPool', { name: 'x' }) },
        { name: 'd', content: { contents: 'variable', variable: { name: 'x' } } },
        { name: 'e', content: '{ not json' },
        { name: 'f', content: { contents: 'variable', source: 'publicApi' } },
        { name: 'g', content: { contents: 'backups', files: [file('variable', { name: 'BaseUrl', value: 'q' })] } },
      ],
    });
    assert.deepEqual(planned.skipped.map((s: string) => s[0]), ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.equal(planned.entries.length, 1);
    const twice = await plan('variable', file('variable', { name: 'BaseUrl', value: 'q' }), file('variable', { name: 'baseurl', value: 'r' }));
    assert.match(twice.overview, /it is the same item as/);
  });

  it('the files of Export-HelloID.ps1 can be imported: everything it masks is restored', async () => {
    // (as that script writes them: more values masked than here, references with type, id and name)
    const item = structuredClone(fake.data.dataSources[0]);
    const content = {
      exportedAt: '2026-11-30T00:00:00.000Z', exportedFrom: PORTAL, exportedBy: 'HelloID Export script', contents: 'dataSource', secretsIncluded: false, source: 'publicApi', id: ID.staticSource, name: 'Colours',
      dataSource: { ...item, name: 'Colours 2', value: '***' }, references: [], secrets: [{ key: 'value', hasValue: true }], notes: ['x'],
    };
    await done('dataSource', content);
    assert.deepEqual(fake.writes()[0]!.body, { ...item, name: 'Colours 2' });
  });

  it('the audit of a plan has the kinds and names only', async () => {
    await plan('variable', { ...file('variable', { name: 'BaseUrl', value: 'clear-audit-value' }), name: 'BaseUrl' });
    answers.length = 0; // (a plain variable is shown in the plan)
    assert.deepEqual(auditLines(dir).at(-1)!.arguments.files, [{ name: null, items: [{ kind: 'variable', name: 'BaseUrl' }] }]);
  });
});

describe('unmasked secrets, when asked for and allowed', () => {
  /** A get with unmaskSecrets; its answer is not checked for secrets by afterEach. */
  const show = (kind: string, args: Record<string, unknown>) => callTool(client, `helloid_get_${TOOLS[kind]![1]}`, env({ ...args, unmaskSecrets: true }));

  it('is refused without allowUnmaskedSecrets, and names the setting', async () => {
    for (const kind of KINDS) {
      const result = await show(kind, { name: kind === 'delegatedFormCategory' ? 'Users' : 'nothing' });
      answers.push(JSON.stringify(result));
      assert.equal(result.isError, true);
      assert.match(resultText(result), kind === 'delegatedFormCategory' ? /environments\.training\.allowUnmaskedSecrets/ : /There is no|allowUnmaskedSecrets/);
    }
    const result = await show('variable', { name: 'Hidden' });
    answers.push(JSON.stringify(result));
    assert.match(resultText(result), /Refused: unmaskSecrets needs environments\.training\.allowUnmaskedSecrets in config\.json/);
    assert.equal(auditLines(dir).at(-1)!.result, 'refused');
  });

  it('shows every secret of that one item and call, after one audit line without a value', async () => {
    await restart({ allowUnmaskedSecrets: true });
    const before = auditLines(dir).length;
    const result = await show('automationTask', { name: 'Sync' });
    assert.notEqual(result.isError, true, resultText(result));
    const { file } = result.structuredContent as Any;
    assert.equal(file.secretsIncluded, true);
    assert.match(file.automationTask.variables[0].value, /\$password = "clear-literal-value"/);
    assert.equal(file.automationTask.variables[2].value, 'clear-task-value', 'a secret variable too');
    assert.match(resultText(result), /UNMASKED, as asked for \(unmaskSecrets\): 2 secret value\(s\)/);
    for (const [kind, name, pattern] of [
      ['variable', 'Hidden', /clear-variable-value/],
      ['variable', 'ApiToken', /clear-named-value/],
      ['dataSource', 'Colours', /clear-row-value/],
      ['dataSource', 'People', /clear-input-value/],
      ['dynamicForm', 'User form', /clear-default-value/],
      ['product', 'Office', /clear-action-value/],
    ] as const) {
      const shown = await show(kind, { name });
      assert.match(JSON.stringify(shown.structuredContent), pattern, kind);
    }
    const lines = auditLines(dir).slice(before);
    assert.equal(lines.length, 7, 'one line per use');
    assert.equal(lines[0]!.arguments.unmasked, true);
    assert.match(lines[0]!.summary, new RegExp(`task "Sync" \\(${ID.task}\\).*UNMASKED.*2 secret value`));
    assert.doesNotMatch(auditText(dir), /clear-/);
    // Not remembered, and nowhere else
    assert.match((await get('automationTask', { name: 'Sync' })).automationTask.variables[0].value, /\$password = "\*\*\*"/);
    const listed = await ok('helloid_list_variables', { unmaskSecrets: true });
    assert.equal(listed.items.find((v: Any) => v.name === 'Hidden').values.value, '***');
    const exported = await ok('helloid_export_service_automation', { area: 'Automation', unmaskSecrets: true });
    answers.push(((await client.readResource({ uri: exported.uri })).contents[0] as Any).text);
  });

  it('never shows the server\'s own credentials', async () => {
    await restart({ allowUnmaskedSecrets: true });
    const session = server.running.context.sessions.get('training', PORTAL);
    const sessionToken = `eyJ${'s'.repeat(20)}.${'t'.repeat(20)}.u`;
    session.setToken(sessionToken);
    session.jar.replace([{ name: 'hid', value: 'session-cookie-value', domain: 'sa.example.test', path: '/' }], 'sa.example.test');
    const encoded = Buffer.from(`${KEY}:${SECRET}`).toString('base64');
    for (const credential of [KEY, SECRET, encoded, TOKEN, sessionToken, 'session-cookie-value']) {
      fake.data.variables[1].value = `tenant-secret ${credential} more`;
      const result = await show('variable', { name: 'Hidden' });
      assert.equal(result.isError, true, credential);
      assert.match(resultText(result), new RegExp(`Refused: variable "Hidden" \\(${ID.secret}\\) contains a credential of this server`));
      assert.doesNotMatch(JSON.stringify(result), /tenant-secret/);
      const line = auditLines(dir).at(-1)!;
      assert.deepEqual([line.result, line.arguments.unmasked], ['refused', true]);
      assert.ok(!auditText(dir).includes(credential));
    }
    fake.data.tasks[0].variables[0].value = `$k = "${KEY}"`; // (in a script, as a literal)
    assert.equal((await show('automationTask', { name: 'Sync' })).isError, true);
    fake.data.variables[1].value = 'tenant-secret';
    assert.match(JSON.stringify((await show('variable', { name: 'Hidden' })).structuredContent), /tenant-secret/, 'without one, it is shown');
  });

  it('is not given when its audit line cannot be written; other calls are', async () => {
    const failing: AuditWriter = { write: async (_entry, options) => { if (options?.strict) throw new Error('disk full'); } };
    await server.close();
    await start({ allowUnmaskedSecrets: true }, {}, failing);
    const result = await show('variable', { name: 'Hidden' });
    assert.equal(result.isError, true);
    assert.match(resultText(result), /Refused: the audit log could not be written/);
    assert.doesNotMatch(JSON.stringify(result), /clear-/);
    await ok('helloid_list_variables');
  });

  it('a file that was shown can be planned: the plan masks again, and HelloID keeps what was masked', async () => {
    await restart({ allowUnmaskedSecrets: true });
    fake.data.tasks[0].variables.pop(); // (a task with a secret variable is refused)
    const { file: shown } = (await show('automationTask', { id: ID.task })).structuredContent as Any;
    shown.automationTask.variables[0].value += '# more';
    const planned = await plan('automationTask', shown);
    assert.ok(planned.planId, planned.overview);
    assert.match(planned.overview, /# more/);
    await apply(planned.planId);
    assert.match(fake.writes()[0]!.body.powerShellScript, /clear-literal-value/);
    // A variable: the shown value is a value like any other; the plan does not show it
    const { file: variable } = (await show('variable', { name: 'Hidden' })).structuredContent as Any;
    variable.variable.value = 'clear-changed-value';
    const second = await plan('variable', variable);
    assert.deepEqual(second.entries[0].details, ['value: "***" -> "***"']);
    await apply(second.planId);
    assert.equal(fake.data.variables[1].value, 'clear-changed-value');
    // A file with some values masked and some shown
    const { file: source } = (await show('dataSource', { name: 'Colours' })).structuredContent as Any;
    source.dataSource.value.push({ name: 'green', password: '***' });
    const refusedPlan = await plan('dataSource', source);
    assert.match(refusedPlan.overview, /can't be found here/, 'a masked secret of a new row in an existing item');
  });

  it('is on every get tool, and only there', async () => {
    const tools = (await client.listTools()).tools;
    const having = tools.filter((t) => 'unmaskSecrets' in ((t.inputSchema.properties ?? {}) as object)).map((t) => t.name).sort();
    assert.deepEqual(having, Object.values(TOOLS).map(([, one]) => `helloid_get_${one}`).sort());
    for (const tool of tools.filter((t) => having.includes(t.name))) assert.match(JSON.stringify(tool.inputSchema), /ONLY when the user explicitly asked/);
  });
});

describe('secrets in scripts', () => {
  const masked: Array<[string, string]> = [
    ['$password = "p@ss"', '$password = "***"'],
    ["$script:apiKey='k1'", "$script:apiKey='***'"],
    ['$h = @{ ClientSecret = "s" }', '$h = @{ ClientSecret = "***" }'],
    ['Connect -Token "abc" -Name "n"', 'Connect -Token "***" -Name "n"'],
    ['$x = ConvertTo-SecureString "plain" -AsPlainText -Force', '$x = ConvertTo-SecureString "***" -AsPlainText -Force'],
    ['"Authorization" = "Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ=="', '"Authorization" = "Basic ***"'],
    ['{ "password": "x1" }', '{ "password": "***" }'],
  ];
  it('masks literals given to secret names', () => {
    for (const [script, expected] of masked) {
      assert.equal(maskScript(script), expected);
      assert.equal(restoreScript(expected, script), script);
      assert.equal(restoreScript(`${expected}\n# more`, script), `${script}\n# more`);
    }
    for (const script of ['$password = $actionContext.Secret', '$password = "$secretVariable"', '$password = ""', 'Write-Host "hello"', '$name = "n"']) {
      assert.equal(maskScript(script), script, script);
    }
  });

  it('a name never takes a text on the next line', () => {
    const script = '$headers = @{\n  Authorization = "Bearer $AccessToken"\n  "Content-Type" = "application/json"\n}';
    assert.equal(maskScript(script), script);
    assert.equal(maskScript('$token =\n"next line"'), '$token =\n"next line"');
    assert.equal(maskScript('$token\t= "same line"'), '$token\t= "***"');
  });

  it('a URL without credentials is no secret', () => {
    for (const script of [
      '$tokenUri = "https://login.microsoftonline.com/$tenantId/oauth2/v2.0/token"',
      "$TokenEndpoint = 'https://example.com/oauth/token?grant_type=client_credentials'",
    ]) {
      assert.equal(maskScript(script), script, script);
    }
    assert.equal(maskScript('$tokenUrl = "https://user:pa55@example.com/x"'), '$tokenUrl = "***"');
    assert.equal(maskScript('$apiKeyUrl = "https://example.com/x?api_key=abc123"'), '$apiKeyUrl = "***"');
    assert.equal(maskScript('$secretUrl = "https://example.com/x?sig=abc"'), '$secretUrl = "***"');
  });

  it('several literals of one name cannot be told apart, unless nothing changed', () => {
    const script = '$password = "a"\n$password = "b"';
    assert.equal(restoreScript(maskScript(script), script), script);
    assert.throws(() => restoreScript(`${maskScript(script)}\n#`, script), /masked literal/);
  });

  it('a masked secret of an existing item that HelloID does not have is refused', () => {
    assert.throws(() => restoreItem({ secret: true, value: '***' }, { secret: true, value: null }), /does not have/);
    assert.deepEqual(restoreItem({ secret: true, value: '***' }, undefined), { item: { secret: true, value: '' }, emptied: true });
    assert.equal(hasSecret(maskItem({ name: 'ApiKey', value: 'x' })), false);
    assert.equal(hasSecret({ name: 'ApiKey', value: 'x' }), true);
  });
});

describe('deletes', () => {
  const planDelete = (kind: string, id: string) => ok('helloid_plan_service_automation_delete', { kind, id });
  const applyDelete = (planId: string, confirmName: string) => ok('helloid_apply_service_automation_delete', { planId, confirmName });

  it('needs mode write, allowDelete and the write flag of the area', async () => {
    await refused('helloid_plan_service_automation_delete', { kind: 'product', id: ID.product }, /allowDelete is false/);
    await restart({ allowDelete: true, allowWriteSelfService: false });
    await refused('helloid_plan_service_automation_delete', { kind: 'product', id: ID.product }, /allowWriteSelfService is false/);
    await restart({ allowDelete: true, mode: 'plan' });
    await refused('helloid_plan_service_automation_delete', { kind: 'product', id: ID.product }, /needs mode "write"/);
    await restart({ allowDelete: true }, { safety: { readOnly: true } });
    await refused('helloid_apply_service_automation_delete', { planId: 'x', confirmName: 'x' }, /safety\.readOnly is true/);
    assert.deepEqual(fake.writes(), []);
  });

  it('a product: planned with warnings, confirmName exactly, deleted and read back, in the audit masked', async () => {
    await restart({ allowDelete: true });
    const planned = await planDelete('product', ID.product);
    assert.equal(planned.name, 'Office');
    assert.equal(planned.deleteRequest, `DELETE /api/v1/products/${ID.product}`);
    assert.ok(planned.warnings.some((w: string) => /1 group\(s\): "Users"/.test(w)));
    assert.deepEqual(fake.writes(), [], 'planning deletes nothing');
    await refused('helloid_apply_service_automation_delete', { planId: planned.planId, confirmName: 'office' }, /not exactly the current name/);
    const again = await planDelete('product', ID.product);
    const done = await applyDelete(again.planId, 'Office');
    assert.equal(done.deleted, true);
    assert.deepEqual(fake.writes().map((w) => [w.method, w.path]), [['DELETE', `/api/v1/products/${ID.product}`]]);
    assert.equal(fake.data.products.length, 0);
    const line = auditLines(dir).findLast((l) => l.tool === 'helloid_apply_service_automation_delete' && l.result === 'ok');
    assert.equal(line?.changes?.[0]?.after, null);
    await refused('helloid_apply_service_automation_delete', { planId: again.planId, confirmName: 'Office' }, /./);
  });

  it('a variable by its name; scripts that mention it are listed', async () => {
    await restart({ allowDelete: true });
    const planned = await planDelete('variable', ID.secret);
    assert.deepEqual(planned.usedBy.delegated_forms, [`"Create user" (${ID.form})`]);
    await applyDelete(planned.planId, 'Hidden');
    assert.deepEqual(fake.writes().map((w) => w.path), ['/api/v1/automation/variable/Hidden']);
  });

  it('refuses what would break something', async () => {
    await restart({ allowDelete: true });
    await refused('helloid_plan_service_automation_delete', { kind: 'dynamicForm', id: ID.dynamic }, /"Create user".*"Office".* use this dynamic form/);
    await refused('helloid_plan_service_automation_delete', { kind: 'dataSource', id: ID.psSource }, /"User form".* use this data source/);
    await refused('helloid_plan_service_automation_delete', { kind: 'dataSource', id: ID.nativeSource }, /native data source/);
    await refused('helloid_plan_service_automation_delete', { kind: 'productCategory', id: ID.productCategory }, /only category of product\(s\) "Office"/);
    const other = await planDelete('productCategory', ID.otherCategory);
    assert.deepEqual(other.usedBy, {});
    assert.deepEqual(fake.writes(), []);
  });

  it('refuses when the item or what uses it changed since the plan', async () => {
    await restart({ allowDelete: true });
    const planned = await planDelete('delegatedFormCategory', ID.category);
    assert.deepEqual(planned.usedBy.delegated_forms, [`"Create user" (${ID.form})`]);
    fake.data.delegatedForms[0].categoryGuids = [];
    await refused('helloid_apply_service_automation_delete', { planId: planned.planId, confirmName: 'Users' }, /plan again/i);
    assert.deepEqual(fake.writes(), []);
  });

  it('areas it may not read are not checked, and say so', async () => {
    await restart({ allowDelete: true, allowReadDelegatedForms: false, allowWriteDelegatedForms: false });
    const planned = await planDelete('dynamicForm', ID.dynamic).catch(() => null);
    assert.equal(planned, null, 'the product still uses it');
    fake.data.products[0].dynamicForm = null;
    const now = await planDelete('dynamicForm', ID.dynamic);
    assert.ok(now.warnings.some((w: string) => /not checked \(no allowRead flag\): DelegatedForms/.test(w)));
  });
});

describe('console', () => {
  const lines: string[] = [];
  const logger = { info: (m: string) => lines.push(`INFO ${m}`), warn: (m: string) => lines.push(`WARN ${m}`), error: (m: string) => lines.push(`ERROR ${m}`) };
  async function withLogger(console: Record<string, boolean> = {}, environment: Record<string, unknown> = {}): Promise<void> {
    await server.close();
    lines.length = 0;
    const config = makeConfig(undefined, dir, { training: { baseUrl: PORTAL, mode: 'write', api: { key: KEY, secret: SECRET }, ...ALL_FLAGS, ...environment } }, { console: { sessions: false, ...console } });
    server = await startTestServer(config, { fetch: fake.fetch, apiRetryMs: 1, logger });
    client = await server.connect();
  }

  it('by default: changes with their items, refusals and failures; not reads', async () => {
    await withLogger();
    await ok('helloid_list_variables');
    await done('variable', file('variable', { name: 'BaseUrl', value: 'new' }));
    await refused('helloid_plan_service_automation_delete', { kind: 'product', id: ID.product }, /allowDelete/);
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0]!, /^INFO CHANGED helloid_apply_service_automation \(training\) \d+\.\ds: 1 item\(s\) of Automation done\. Items: variable "BaseUrl"/);
    assert.match(lines[1]!, /^WARN REFUSED helloid_plan_service_automation_delete \(training\) [\d.]+s: environments\.training\.allowDelete is false/);
    // A delete names its item once; a plan is PLAN
    await withLogger({ reads: true }, { allowDelete: true });
    const planned = await ok('helloid_plan_service_automation_delete', { kind: 'variable', id: ID.plain });
    await ok('helloid_apply_service_automation_delete', { planId: planned.planId, confirmName: 'BaseUrl' });
    assert.match(lines[0]!, /^INFO PLAN helloid_plan_service_automation_delete /);
    assert.match(lines[1]!, /^INFO CHANGED helloid_apply_service_automation_delete .*Deleted the variable "BaseUrl"/);
    assert.doesNotMatch(lines[1]!, /Items:/);
  });

  it('reads when asked; nothing when everything is off; never a secret', async () => {
    await withLogger({ reads: true }, { allowUnmaskedSecrets: true });
    await ok('helloid_list_variables');
    // (not in answers: this answer has the secret)
    assert.notEqual((await callTool(client, 'helloid_get_variable', env({ id: ID.secret, unmaskSecrets: true }))).isError, true);
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^INFO read helloid_list_variables/);
    assert.match(lines[1]!, /UNMASKED/);
    assert.doesNotMatch(lines.join('\n'), /clear-/);
    // An environment's own settings over the general ones
    await withLogger({ reads: true }, { console: { reads: false, changes: false } });
    await ok('helloid_list_variables');
    fake.sent.length = 0;
    await done('variable', file('variable', { name: 'BaseUrl', value: 'third' }));
    assert.deepEqual(lines, []);
    await withLogger({ changes: false, refusals: false, errors: false, reads: false });
    fake.sent.length = 0;
    await done('variable', file('variable', { name: 'BaseUrl', value: 'other' }));
    await refused('helloid_plan_service_automation_delete', { kind: 'product', id: ID.product }, /allowDelete/);
    assert.deepEqual(lines, []);
  });
});
