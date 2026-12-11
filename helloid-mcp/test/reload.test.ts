// Reloading config.json while the server runs, and the console commands.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { applyConfig, listenToConsole, reloadConfig } from '../src/reload.ts';
import { auditLines, callOk, callTool, makeConfig, removeDir, resultText, startTestServer, tempDir, type TestServer } from './helpers.ts';

const PORTAL = 'https://training.example.test';
let dir: string;
let server: TestServer;
let client: Client;
const environments = (training: Record<string, unknown> = {}) => ({ training: { baseUrl: PORTAL, mode: 'write', ...training } });

beforeEach(async () => {
  dir = tempDir();
  server = await startTestServer(makeConfig(undefined, dir, environments()));
  client = await server.connect();
});
afterEach(async () => {
  await server.close();
  removeDir(dir);
});

describe('reload', () => {
  it('a new mode and flags take effect at once, for the MCP sessions that are open', async () => {
    const context = server.running.context;
    const lines = applyConfig(context, makeConfig(undefined, dir, environments({ mode: 'read', allowDelete: true })));
    assert.deepEqual(lines, ["environment 'training': mode, allowDelete changed."]);
    const result = await callTool(client, 'helloid_plan_service_automation', { environment: 'training', area: 'Automation', files: [{ content: {} }] });
    assert.equal(result.isError, true);
    assert.match(resultText(result), /needs mode "plan"/);
    const listed = await callOk(client, 'helloid_list_environments');
    assert.equal(listed.environments[0].mode, 'read');
  });

  it('a removed environment or another baseUrl forgets its login; added ones are named', async () => {
    const context = server.running.context;
    const session = context.sessions.get('training', PORTAL);
    assert.ok(context.sessions.peek('training'));
    const lines = applyConfig(context, makeConfig(undefined, dir, { training: { baseUrl: 'https://other.example.test', mode: 'write' }, extra: { baseUrl: PORTAL, mode: 'read' } }));
    assert.deepEqual(lines, ["environment 'training': baseUrl changed (its login is forgotten).", "environment 'extra' added."]);
    assert.equal(context.sessions.peek('training'), undefined);
    assert.equal(session.loggedIn, false);
    assert.equal(context.clientFor('training').session.host, 'other.example.test');
    assert.deepEqual(applyConfig(context, makeConfig(undefined, dir, { extra: { baseUrl: PORTAL, mode: 'read' } })), ["environment 'training' removed (its login is forgotten)."]);
  });

  it('the address and Chrome need a restart; audit folders change at once', async () => {
    const context = server.running.context;
    const lines = applyConfig(context, makeConfig(undefined, dir, environments({ audit: { dir: join(dir, 'training-audit') } }), { server: { host: '127.0.0.1', port: 4000 } }));
    assert.deepEqual(lines, ["environment 'training': audit changed.", 'not changed until a restart: server.']);
    assert.equal(context.config.server.port, 3917, 'the running address stays');
    await callOk(client, 'helloid_list_environments');
    await callOk(client, 'helloid_logout', { environment: 'training' });
    assert.deepEqual(auditLines(join(dir, 'training-audit')).map((l) => l.tool), ['helloid_logout']);
    assert.deepEqual(auditLines(dir).map((l) => l.tool), ['helloid_list_environments'], 'calls without an environment stay in audit.dir');
  });

  it('an invalid file changes nothing, and does not show its values', () => {
    const context = server.running.context;
    const file = join(dir, 'bad.json');
    writeFileSync(file, JSON.stringify({ auth: { bearerToken: 'short-secret-value' }, environments: {} }));
    const [line] = reloadConfig(context, file);
    assert.match(line!, /NOT reloaded, nothing changed/);
    assert.doesNotMatch(line!, /short-secret-value/);
    assert.equal(context.config.environments.training?.mode, 'write');
    assert.deepEqual(reloadConfig(context, join(dir, 'missing.json')).length, 1);
  });

  it('nothing changed says so', () => {
    assert.deepEqual(applyConfig(server.running.context, makeConfig(undefined, dir, environments())), ['nothing changed.']);
  });
});

describe('console commands', () => {
  it('status, help and unknown commands', async () => {
    const input = new PassThrough();
    const said: string[] = [];
    const logger = { info: (m: string) => said.push(m), warn: (m: string) => said.push(m), error: (m: string) => said.push(m) };
    const stop = listenToConsole(server.running.context, logger, () => 1, input);
    input.write('status\nhelp\n\nbogus\n');
    await new Promise((resolve) => setImmediate(resolve));
    stop();
    assert.deepEqual(said, [
      '1 MCP session(s) open; safety.readOnly false.',
      'training: mode write, not logged in.',
      'Commands: reload (read config.json again), status (environments and sessions), help.',
      "Unknown command 'bogus'. Commands: reload (read config.json again), status (environments and sessions), help.",
    ]);
  });
});
