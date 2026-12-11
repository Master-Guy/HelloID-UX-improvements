// The labels (categories) of business rules: list them, filter the rules by label, and change them
// in two steps against a fake rules API.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { changedLabels, collectLabels } from '../src/tools/rule-labels.ts';
import { type FakeHelloId, type FakeRequest, startFakeHelloId } from './fake-helloid.ts';
import { auditLines, callOk, callTool, logIn, makeConfig, removeDir, resultText, type TestServer, startTestServer, tempDir } from './helpers.ts';

type Rule = { ruleId: string; name: string; categories: string[]; changeId: string; published: boolean; hasDraft: boolean };

const rule = (n: number, name: string, categories: string[]): Rule => ({
  ruleId: `00000000-0000-4000-8000-00000000000${n}`,
  name,
  categories,
  changeId: `change-${n}-0`,
  published: true,
  hasDraft: false,
});

describe('collectLabels and changedLabels', () => {
  it('counts each label once per rule, sorted case-insensitively', () => {
    const labels = collectLabels([
      { name: 'a', categories: ['EM', 'BePoNO'] },
      { name: 'b', categories: ['em', 'EM', 'EM'] },
    ]);
    assert.deepEqual(labels.map((l) => [l.label, l.rules]), [['BePoNO', 1], ['em', 1], ['EM', 2]]);
  });

  it('renames, removes, then adds, keeping the order and no duplicates', () => {
    assert.deepEqual(changedLabels(['A', 'B', 'C'], { add: ['D', 'A'], remove: ['B'], rename: { from: 'C', to: 'X' } }), ['A', 'X', 'D']);
  });
});

describe('rule label tools', () => {
  let fake: FakeHelloId;
  let dir: string;
  let server: TestServer;
  let client: Client;
  let rules: Rule[];
  const puts: FakeRequest[] = [];

  before(async () => {
    fake = await startFakeHelloId();
    fake.route('POST', '/service/rules/api/rules/overview', () => ({ status: 200, body: { pageData: rules, totalRowCount: rules.length } }));
    fake.route('GET', /^\/service\/rules\/api\/rules\/[^/]+$/, (r) => {
      const found = rules.find((x) => r.path.endsWith(x.ruleId));
      return found ? { status: 200, body: { ...found, condition: { personConditions: [] }, entitlements: [] } } : { status: 404, body: '' };
    });
    fake.route('PUT', /^\/service\/rules\/api\/rules\/[^/]+\/general$/, (r) => {
      puts.push(r);
      const body = r.json as Rule;
      const found = rules.find((x) => x.ruleId === body.ruleId)!;
      found.categories = body.categories;
      found.changeId = `${found.changeId}+`;
      return { status: 200, body: '' };
    });
    dir = tempDir();
    server = await startTestServer(makeConfig(fake, dir));
    client = await server.connect();
    await logIn(server, client, fake);
  });
  after(async () => {
    await server.close();
    await fake.close();
    removeDir(dir);
  });
  beforeEach(() => {
    puts.length = 0;
    rules = [
      rule(1, '04 - Customer role - BePoNo - EM - EM - 0', ['Customer Rule', 'EM', 'BePoNO']),
      rule(2, '04 - Customer role - BePoNo - EM - IAM Coordinator - 0', ['Customer Rule', 'EM', 'BEPONO']),
      rule(3, 'Everyone', ['Business Everyone rule']),
    ];
  });

  it('lists the labels with their rules, and searches them', async () => {
    const all = await callOk(client, 'helloid_list_rule_labels', { environment: 'training' });
    assert.deepEqual(all.items.map((l: any) => l.label), ['BePoNO', 'BEPONO', 'Business Everyone rule', 'Customer Rule', 'EM']);
    const found = await callOk(client, 'helloid_list_rule_labels', { environment: 'training', search: 'pono' });
    assert.equal(found.total, 2);
  });

  it('lists the rules of a label, with their labels', async () => {
    const list = await callOk(client, 'helloid_list_business_rules', { environment: 'training', label: 'BEPONO' });
    assert.equal(list.total, 1);
    assert.deepEqual(list.items[0].categories, ['Customer Rule', 'EM', 'BEPONO']);
    const searched = await callOk(client, 'helloid_list_business_rules', { environment: 'training', search: 'iam coordinator' });
    assert.equal(searched.total, 1);
  });

  it('renames a label on the rules that have it, and saves only those', async () => {
    const plan = await callOk(client, 'helloid_plan_rule_labels', { environment: 'training', rename: { from: 'BEPONO', to: 'BePoNO' } });
    assert.equal(plan.changes.length, 1);
    assert.deepEqual(plan.changes[0].after, ['Customer Rule', 'EM', 'BePoNO']);
    assert.equal(puts.length, 0, 'the plan writes nothing');
    const applied = await callOk(client, 'helloid_apply_rule_labels', { environment: 'training', planId: plan.planId });
    assert.equal(applied.done, 1);
    assert.equal(applied.failed, 0);
    assert.equal(puts.length, 1);
    assert.equal((puts[0]!.json as any).condition !== undefined, true, 'the whole rule is sent');
    assert.deepEqual(rules[1]!.categories, ['Customer Rule', 'EM', 'BePoNO']);
    const audited = auditLines(dir).find((l) => l.tool === 'helloid_apply_rule_labels');
    assert.ok(audited);
  });

  it('warns about a new label that differs only in case from an existing one', async () => {
    const plan = await callOk(client, 'helloid_plan_rule_labels', { environment: 'training', names: ['Everyone'], add: ['bepono'] });
    assert.ok(plan.warnings.some((w: string) => w.includes('"bepono" is new') && w.includes('"BePoNO"')));
  });

  it('does not call the label it renames away a similar spelling', async () => {
    rules = [rule(1, 'Enexis rule', ['Customer Rule', 'ENEXIS'])];
    const plan = await callOk(client, 'helloid_plan_rule_labels', { environment: 'training', ruleIds: ['00000000-0000-4000-8000-000000000001'], rename: { from: 'ENEXIS', to: 'Enexis' } });
    assert.deepEqual(plan.warnings, ['the label "Enexis" is new (no rule has it yet)']);
  });

  it('warns when a chosen rule does not have the label to rename', async () => {
    const plan = await callOk(client, 'helloid_plan_rule_labels', { environment: 'training', names: ['Everyone'], rename: { from: 'Damen', to: 'DAMEN' } });
    assert.equal(plan.planId, null);
    assert.ok(plan.warnings.some((w: string) => w.includes('"Everyone" has no label "Damen" to rename')));
  });

  it('refuses the apply when a rule changed since the plan', async () => {
    const plan = await callOk(client, 'helloid_plan_rule_labels', { environment: 'training', label: 'EM', add: ['New'] });
    assert.equal(plan.changes.length, 2);
    rules[0]!.changeId = 'changed-elsewhere';
    const result = await callTool(client, 'helloid_apply_rule_labels', { environment: 'training', planId: plan.planId });
    assert.equal(result.isError, true);
    assert.match(resultText(result), /plan again|changed/i);
    assert.equal(puts.length, 0);
  });

  it('has nothing to plan when the rules are already as asked', async () => {
    const plan = await callOk(client, 'helloid_plan_rule_labels', { environment: 'training', label: 'EM', add: ['EM'] });
    assert.equal(plan.planId, null);
    assert.equal(plan.unchanged, 2);
  });
});
