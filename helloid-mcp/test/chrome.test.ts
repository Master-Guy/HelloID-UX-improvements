// The DevTools connection of the real Chrome driver, against a small WebSocket server standing in
// for Chrome's browser endpoint: commands by id, errors, and what happens when Chrome goes away.

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { WebSocketServer } from 'ws';
import { BROWSER_COMMANDS, BrowserConnection } from '../src/helloid/chrome.ts';

let server: WebSocketServer | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

/** A fake browser endpoint; answer() gives the reply to one command (undefined: no reply). */
async function fakeChrome(answer: (message: any) => object | undefined): Promise<{ url: string; received: any[]; drop: () => void }> {
  const received: any[] = [];
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      received.push(message);
      const reply = answer(message);
      if (reply) socket.send(JSON.stringify({ id: message.id, ...reply }));
    });
  });
  const { port } = server.address() as AddressInfo;
  return { url: `ws://127.0.0.1:${port}/devtools/browser/x`, received, drop: () => server!.clients.forEach((c) => c.terminate()) };
}

describe('BrowserConnection', () => {
  it('sends commands by id and gives their results or errors', async () => {
    const chrome = await fakeChrome((m) =>
      m.method === 'Target.getTargets' ? { result: { targetInfos: [{ targetId: 't1', type: 'page', url: 'about:blank' }] } } : { error: { message: 'No such target' } },
    );
    const connection = await BrowserConnection.open(chrome.url);
    const { targetInfos } = await connection.send<any>('Target.getTargets');
    assert.equal(targetInfos[0].targetId, 't1');
    await assert.rejects(connection.send('Target.activateTarget', { targetId: 'gone' }), /Chrome: No such target/);
    assert.deepEqual(chrome.received.map((m) => [m.id, m.method]), [[1, 'Target.getTargets'], [2, 'Target.activateTarget']]);
    assert.deepEqual(chrome.received[1].params, { targetId: 'gone' });
    connection.close();
  });

  it('never attaches: no auto-attach, discovery or session commands are in its list', () => {
    for (const method of BROWSER_COMMANDS) {
      assert.ok(!/attach|discover|Runtime\.|Page\.|Network\./i.test(method), method);
    }
  });

  it('when Chrome goes away, waiting commands fail and the listeners are told once', async () => {
    const chrome = await fakeChrome(() => undefined);
    const connection = await BrowserConnection.open(chrome.url);
    let told = 0;
    connection.onClosed(() => told++);
    const waiting = connection.send('Storage.getCookies');
    await new Promise((resolve) => setTimeout(resolve, 50));
    chrome.drop();
    await assert.rejects(waiting, /Chrome was closed/);
    assert.equal(connection.isOpen, false);
    assert.equal(told, 1);
    await assert.rejects(connection.send('Target.getTargets'), /Chrome is not open/);
  });

  it('a port that does not answer is an error', async () => {
    await assert.rejects(BrowserConnection.open('ws://127.0.0.1:1/devtools/browser/x', 2000), /DevTools port/);
  });
});
