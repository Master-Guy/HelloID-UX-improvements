// Masking of secrets as the userscript's export does it (exportSecrets: false).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { restoreValues } from '../src/planners/common.ts';
import {
  isSecretEntry,
  listTargetSecrets,
  maskFormValues,
  maskNotificationSystem,
  maskListItem,
  maskSourceSystem,
  maskTargetConfiguration,
  maskedPath,
  refuseMasked,
  restoreMasked,
  SECRET_MASK,
  SecretMatchError,
  secretsNote,
} from '../src/safety.ts';

describe('maskTargetConfiguration and listTargetSecrets', () => {
  const configuration = {
    displayName: 'Example',
    apiToken: 'top-level-token',
    nullPassword: null,
    tokenCount: 3,
    scriptConfiguration: { url: 'https://x.example.test', userPassword: 'pw', plain: 'shown', formHidden: 'hidden', blankSecret: '' },
    scriptConfigurationForm: { fields: [{ key: 'formHidden', templateOptions: { type: 'password' } }, { key: 'plain', templateOptions: {} }] },
    exchangeConfiguration: { privateKey: 'pk', server: 'mail' },
    mappingConfiguration: { fields: [{ name: 'password', value: 'not a setting' }] },
  };

  it('masks filled secrets of the configuration, its groups and its script configuration', () => {
    const masked = maskTargetConfiguration(configuration);
    assert.equal(masked.apiToken, SECRET_MASK);
    assert.equal(masked.nullPassword, null);
    assert.equal(masked.tokenCount, 3, 'numbers are not secrets');
    assert.deepEqual(masked.scriptConfiguration, {
      url: 'https://x.example.test',
      userPassword: SECRET_MASK,
      plain: 'shown',
      formHidden: SECRET_MASK,
      blankSecret: '',
    });
    assert.deepEqual(masked.exchangeConfiguration, { privateKey: SECRET_MASK, server: 'mail' });
    assert.deepEqual(masked.mappingConfiguration, configuration.mappingConfiguration, 'lists are left alone');
    assert.equal(configuration.scriptConfiguration.userPassword, 'pw', 'the original is not changed');
  });

  it('lists the secrets and whether HelloID returned a value', () => {
    assert.deepEqual(listTargetSecrets(configuration), [
      { key: 'apiToken', hasValue: true },
      { key: 'nullPassword', hasValue: false },
      { key: 'exchangeConfiguration.privateKey', hasValue: true },
      { key: 'userPassword', hasValue: true },
      { key: 'formHidden', hasValue: true },
      { key: 'blankSecret', hasValue: false },
    ]);
  });
});

describe('maskFormValues', () => {
  it('masks secret names at any depth and password fields by their dotted key', () => {
    const values = { text: { required: 'a', secretPart: 'b' }, nested: { login: { pass: 'c' } }, other: 'd' };
    const fields = [{ key: 'nested.login.pass', templateOptions: { type: 'password' } }, { key: 'missing.key', templateOptions: { type: 'password' } }];
    assert.deepEqual(maskFormValues(values, fields), {
      text: { required: 'a', secretPart: SECRET_MASK },
      nested: { login: { pass: SECRET_MASK } },
      other: 'd',
    });
    assert.equal(values.nested.login.pass, 'c');
    assert.equal(maskFormValues(null, fields), null);
  });
});

describe('maskNotificationSystem and maskSourceSystem', () => {
  it('masks the data of a notification system\'s configuration', () => {
    const system = { displayName: 'N', systemConfiguration: { fields: [{ key: 'hidden', templateOptions: { type: 'password' } }], data: { hidden: 'x', shown: 'y' } } };
    assert.deepEqual(maskNotificationSystem(system).systemConfiguration.data, { hidden: SECRET_MASK, shown: 'y' });
    assert.deepEqual(maskNotificationSystem({ displayName: 'no configuration' }), { displayName: 'no configuration' });
  });

  it('masks the JSON text of a source system\'s configuration with its form', () => {
    const system = {
      displayName: 'S',
      scriptConfiguration: JSON.stringify({ clientSecret: 'cs', hiddenOne: 'h', url: 'u' }),
      scriptConfigurationForm: JSON.stringify([{ key: 'hiddenOne', templateOptions: { type: 'password' } }]),
    };
    assert.deepEqual(JSON.parse(maskSourceSystem(system).scriptConfiguration), { clientSecret: SECRET_MASK, hiddenOne: SECRET_MASK, url: 'u' });
    const notJson = { scriptConfiguration: 'not json' };
    assert.equal(maskSourceSystem(notJson), notJson);
  });
});

const GUID_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const GUID_B = 'aaaaaaaa-0000-4000-8000-000000000002';
const GUID_C = 'aaaaaaaa-0000-4000-8000-000000000003';

describe('secret entries', () => {
  it('are objects with secret true, or bit 1 of options beside a value', () => {
    assert.ok(isSecretEntry({ name: 'a', value: 'x', secret: true }));
    assert.ok(isSecretEntry({ Name: 'a', Value: 'x', SECRET: true }));
    assert.ok(isSecretEntry({ value: 'x', options: 1 }));
    assert.ok(isSecretEntry({ realValue: 'x', Options: 3 }));
    assert.ok(!isSecretEntry({ value: 'x', secret: false }));
    assert.ok(!isSecretEntry({ value: 'x', options: 2 }));
    assert.ok(!isSecretEntry({ name: 'x', options: 1 }), 'no value beside it');
    assert.ok(!isSecretEntry({ value: 'x', options: [1] }));
    assert.ok(!isSecretEntry([{ secret: true }]));
  });

  it('have their values masked at any depth, also in lists and whatever the type', () => {
    const data = {
      variables: [
        { name: 'url', value: 'https://x.example.test', secret: false },
        { name: 'key', value: 'clear', realValue: 'blob', resolvesTo: 'clear', secret: true },
        { name: 'bit', value: 'clear', realValue: null, options: 1 },
        { name: 'number', Value: 42, Secret: true },
        { name: 'empty', value: '', secret: true },
      ],
      nested: { list: [[{ value: 'deep', secret: true }]] },
    };
    const before = structuredClone(data);
    const masked = maskListItem(data);
    assert.deepEqual(masked, {
      variables: [
        data.variables[0],
        { name: 'key', value: SECRET_MASK, realValue: SECRET_MASK, resolvesTo: SECRET_MASK, secret: true },
        { name: 'bit', value: SECRET_MASK, realValue: null, options: 1 },
        { name: 'number', Value: SECRET_MASK, Secret: true },
        { name: 'empty', value: '', secret: true },
      ],
      nested: { list: [[{ value: SECRET_MASK, secret: true }]] },
    });
    assert.deepEqual(data, before, 'the original is not changed');
    assert.deepEqual(maskFormValues(data, []), masked);
    assert.deepEqual(maskTargetConfiguration(data), masked);
    const plain = { list: [{ name: 'a' }] };
    assert.equal(maskListItem(plain), plain);
  });

  it('are masked in the configuration of systems', () => {
    const entry = { name: 'v', value: 'clear', secret: true };
    const texts = [
      maskTargetConfiguration({ scriptConfiguration: { list: [entry], token: 't' } }),
      maskNotificationSystem({ systemConfiguration: { data: { list: [entry] }, fields: [] } }),
      maskSourceSystem({ scriptConfiguration: JSON.stringify({ list: [entry] }) }),
    ].map((value) => JSON.stringify(value));
    for (const text of texts) assert.doesNotMatch(text, /clear/);
    assert.doesNotMatch(texts[0]!, /"t"/);
  });

  it('secret names count in lists, for values only', () => {
    const values = { list: [{ name: 'n', password: 'p', plain: 'x', deep: { apiKey: 'k' } }], tokens: ['a', 'b'] };
    const masked = { list: [{ name: 'n', password: SECRET_MASK, plain: 'x', deep: { apiKey: SECRET_MASK } }], tokens: [SECRET_MASK, SECRET_MASK] };
    assert.deepEqual(maskFormValues(values, []), masked);
    assert.deepEqual(maskTargetConfiguration(values), masked, 'a target system too');
    assert.deepEqual(restoreValues(masked, values), values);
    assert.deepEqual(restoreMasked(masked, values), values);
    assert.throws(() => restoreValues({ tokens: ['***', 'new'] }, values), SecretMatchError);
    const definitions = {
      scripts: [{ password: 'a' }],
      scriptConfigurationForm: { fields: [{ key: 'apiToken', password: 'a', templateOptions: { label: 'Token' } }] },
      list: [{ passwordScript: 'Set-It', tokenLabel: 'Token', credentialTitle: 't', scripts: { token: 'x' }, templateOptions: { token: 'x' } }],
      fields: [{ name: 'password', value: 'v' }],
      passwordDescription: ['one'],
    };
    assert.deepEqual(maskTargetConfiguration(definitions), definitions, 'scripts, form definitions and labels');
  });
});

describe('every "***" of every tool', () => {
  const current = {
    settings: { plain: 'x', deep: { apiKey: 'one', more: { password: 'two' } } },
    mappingConfiguration: { fields: [{ name: 'a', deep: { token: 'three' } }] },
    odd: { nothingSecret: 'four' },
    scripts: { accountCreate: 'five' },
    scriptConfiguration: { group: { clientSecret: 'six' }, list: ['seven', 'eight'] },
  };

  it('target systems: secret names are masked deep in the groups with values', () => {
    const masked = maskTargetConfiguration(current);
    assert.deepEqual(masked.settings, { plain: 'x', deep: { apiKey: SECRET_MASK, more: { password: SECRET_MASK } } });
    assert.deepEqual(masked.scriptConfiguration, { group: { clientSecret: SECRET_MASK }, list: ['seven', 'eight'] });
    assert.deepEqual(masked.mappingConfiguration, current.mappingConfiguration, 'a mapping only describes');
    const marked = {
      mappingConfiguration: { fields: [{ name: 'f', value: 'x', secret: true }] },
      permissions: [{ name: 'p', password: 'stays', value: 'y', options: 1 }],
      resources: [{ token: 'stays' }],
      tokens: ['t'],
      others: [{ name: 'o', token: 't' }],
    };
    assert.deepEqual(maskTargetConfiguration(marked), {
      mappingConfiguration: { fields: [{ name: 'f', value: SECRET_MASK, secret: true }] },
      permissions: [{ name: 'p', password: 'stays', value: SECRET_MASK, options: 1 }],
      resources: [{ token: 'stays' }],
      tokens: [SECRET_MASK],
      others: [{ name: 'o', token: SECRET_MASK }],
    }, 'what describes something: only what is marked');
    assert.deepEqual(restoreMasked(masked, current), current);
  });

  it('is restored wherever it is', () => {
    const file = {
      settings: { plain: '***', deep: '***' },
      mappingConfiguration: { fields: [{ name: 'a', deep: { token: '***' } }] },
      odd: { nothingSecret: '***' },
      scripts: { accountCreate: '***' },
      scriptConfiguration: { group: { clientSecret: '***' }, list: ['***', '***'] },
    };
    assert.deepEqual(restoreMasked(file, current), current);
  });

  it('is refused as the last check, with its path', () => {
    assert.equal(maskedPath({ a: [{ b: 'x' }, { c: '***' }] }), 'a[1].c');
    assert.equal(maskedPath({ config: JSON.stringify({ deep: { key: '***' } }) }), 'config.deep.key', 'JSON in a text');
    assert.equal(maskedPath({ list: ['***'] }), 'list[0]');
    assert.equal(maskedPath({ a: 'text with *** in it', label: '***', field: { templateOptions: { placeholder: '***' } }, script: 'Write-Host "***"' }), null);
    assert.throws(() => refuseMasked({ value: '***' }, 'PUT /x'), /Refused: PUT \/x would write "\*\*\*" \(a masked secret\) as the value of value/);
    refuseMasked(undefined, 'GET /x');
  });
});

describe('restoring secret entries', () => {
  const entry = (guid: string | number | null, name: string | null, value: string) => ({
    ...(guid === null ? {} : { id: guid }),
    ...(name === null ? {} : { name }),
    value,
    secret: true,
  });
  /** Both ways to restore, on the same list. */
  const restore = (file: unknown[], current: unknown[] | undefined) => {
    const one = restoreValues({ list: file }, current && { list: current }) as any;
    const isNew = current === undefined;
    assert.deepEqual(one, restoreMasked({ list: file }, { list: current }, { isNew }));
    return one.list.map((e: any) => e.value);
  };

  it('matches by GUID, not by position', () => {
    const current = [entry(GUID_A, 'a', 'secret-a'), entry(GUID_B, 'b', 'secret-b')];
    assert.deepEqual(restore([entry(GUID_B, 'b', '***'), entry(GUID_A, 'a', '***')], current), ['secret-b', 'secret-a']);
    assert.deepEqual(restore([entry(GUID_B.toUpperCase(), 'renamed', '***')], current), ['secret-b']);
    assert.deepEqual(restore([entry(GUID_A, 'a', 'changed')], current), ['changed'], 'a value in the file is kept');
    assert.deepEqual(restore([entry(GUID_B, 'a', '***'), entry(GUID_A, 'b', '***')], current), ['secret-b', 'secret-a'], 'swapped names');
  });

  it('matches by name in another environment, and leaves new entries empty', () => {
    const current = [entry(GUID_A, 'a', 'secret-a'), entry(GUID_B, 'b', 'secret-b')];
    assert.deepEqual(restore([entry(GUID_C, 'b', '***'), entry(null, 'a', '***')], current), ['secret-b', 'secret-a']);
    assert.throws(() => restore([entry(GUID_A, 'b', '***'), entry(GUID_C, 'a', '***')], current), SecretMatchError, 'an entry matched by GUID is not used again');
  });

  it('never empties a secret in a list of something that is in HelloID', () => {
    const file = { list: [entry(null, 'a', '***')] };
    for (const current of [{ list: [] }, { list: null }, {}, { list: [entry(null, 'b', 'x')] }]) {
      assert.throws(() => restoreValues(file, current), /the list "list" is of an entry that can't be found here by its ID or a unique name; importing it would empty the secret/);
      assert.throws(() => restoreMasked(file, current, { empty: null }), SecretMatchError);
    }
    assert.throws(() => restoreValues({ deep: { tokens: ['***'] } }, { deep: {} }), /the list "deep.tokens" is not here/);
    assert.throws(() => restoreValues([[entry(null, 'a', '***')]], [[]]), SecretMatchError);
    assert.deepEqual(restoreValues({ list: [{ name: 'new', plain: 'x' }] }, { list: [] }), { list: [{ name: 'new', plain: 'x' }] }, 'a new item without a secret is fine');
  });

  it('empties the secrets of what is made new, and says which', () => {
    const file = { token: '***', list: [entry(null, 'a', '***'), entry(null, null, '***')], tokens: ['***'] };
    const emptied: string[] = [];
    assert.deepEqual(restoreValues(file, null, { emptied }), { token: '', list: [entry(null, 'a', ''), entry(null, null, '')], tokens: [] });
    assert.deepEqual(emptied, ['token', 'list.value', 'list.value', 'tokens']);
    assert.equal(secretsNote([file]), 'empty, as the file has no secrets: token, list.value, tokens');
    assert.equal(secretsNote([{ plain: 'x' }]), '');
    // (a target system that was just made has its default lists)
    assert.deepEqual(restoreMasked({ list: [entry(null, 'a', '***')] }, { list: [entry(null, 'default', 'x')] }, { isNew: true, empty: null }), { list: [{ ...entry(null, 'a', ''), value: null }] });
    assert.throws(() => restoreValues({ tokens: ['***', 'new'] }, null), SecretMatchError);
  });

  it('does not take a number as the identity, except to tell the same names apart', () => {
    const current = [entry(1, 'a', 'secret-1'), entry(2, 'b', 'secret-2'), entry(3, 'b', 'secret-3')];
    assert.deepEqual(restore([entry(2, 'a', '***')], current), ['secret-1']);
    assert.deepEqual(restore([entry(3, 'b', '***'), entry(2, 'b', '***')], current), ['secret-3', 'secret-2']);
  });

  it('refuses when it cannot be told', () => {
    const current = [entry(GUID_A, 'a', 'x'), entry(GUID_B, 'a', 'y')];
    assert.throws(() => restoreValues({ list: [entry(null, 'a', '***')] }, { list: current }), SecretMatchError);
    assert.throws(() => restoreValues({ list: [entry(null, null, '***')] }, { list: current }), SecretMatchError);
    assert.throws(() => restoreMasked([entry(null, 'a', '***'), entry(null, 'a', '***')], [entry(null, 'a', 'x')]), SecretMatchError);
    assert.throws(() => restoreValues({ list: [{ plain: 'x' }, '***'] }, { list: [{ plain: 'y' }] }), SecretMatchError);
    const unmasked = { list: [{ plain: 'x' }] };
    assert.deepEqual(restoreValues(unmasked, { list: [{ plain: 'y' }] }), unmasked, 'lists without secrets are left alone');
  });

  it('keeps the other semantics of "***"', () => {
    const file = { token: '***', group: { password: '***', missing: '***' }, entry: entry(null, null, '***') };
    const current = { token: 't', group: { password: 'p' }, entry: entry(null, null, 'e') };
    assert.deepEqual(restoreValues(file, current), { token: 't', group: { password: 'p', missing: '' }, entry: entry(null, null, 'e') });
    assert.equal((restoreMasked({ a: entry(null, 'n', '***') }, {}, { empty: null }) as any).a.value, null);
  });
});
