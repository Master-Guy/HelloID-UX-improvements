// The kept lists: age limit, live reads, shared reads, the background refresh of the oldest list and the idle warm-up timer.

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { type CacheSettings, clearListCache, dropLists, listOf, refreshOldest, startBackgroundRefresh } from '../src/tools/list-cache.ts';

const MIN = 60_000;
const logger = { info() {}, warn() {}, error() {} };

describe('list cache', () => {
  let config: CacheSettings;
  const settings = () => config;
  let time = 0;
  const now = () => time;
  const owner = {};
  let reads = 0;
  const read = async () => [++reads];

  beforeEach(() => {
    clearListCache();
    config = { enabled: true, maxAgeMinutes: 30, background: true, idleWarmup: true, idleSeconds: 60, autoLogin: false };
    time = 1_000_000;
    reads = 0;
  });

  it('serves a list until it is 30 minutes old, then reads again', async () => {
    assert.equal((await listOf(settings, 'a', owner, now, false, read)).source, 'live');
    time += 29 * MIN;
    const hit = await listOf(settings, 'a', owner, now, false, read);
    assert.equal(hit.source, 'cache');
    assert.equal(reads, 1);
    time += 2 * MIN;
    const stale = await listOf(settings, 'a', owner, now, false, read);
    assert.equal(stale.source, 'live');
    assert.deepEqual(stale.rows, [2]);
  });

  it('drops the lists whose key ends with the suffix, and only those', async () => {
    await listOf(settings, 'a|rules', owner, now, false, read);
    await listOf(settings, 'a|entitlements', owner, now, false, read);
    dropLists('|rules');
    assert.equal((await listOf(settings, 'a|rules', owner, now, false, read)).source, 'live');
    assert.equal((await listOf(settings, 'a|entitlements', owner, now, false, read)).source, 'cache');
  });

  it('uses the maximum age of the environment', async () => {
    config.maxAgeMinutes = 5;
    await listOf(settings, 'a', owner, now, false, read);
    time += 6 * MIN;
    assert.equal((await listOf(settings, 'a', owner, now, false, read)).source, 'live');
  });

  it('live reads again at once; a client other than the one that read the list does not use it', async () => {
    await listOf(settings, 'a', owner, now, false, read);
    assert.equal((await listOf(settings, 'a', owner, now, true, read)).source, 'live');
    assert.equal(reads, 2);
    assert.equal((await listOf(settings, 'a', {}, now, false, read)).source, 'live');
  });

  it('does not keep anything when cache.enabled is false, nor a failed read', async () => {
    config.enabled = false;
    await listOf(settings, 'a', owner, now, false, read);
    await listOf(settings, 'a', owner, now, false, read);
    assert.equal(reads, 2);
    config.enabled = true;
    await assert.rejects(listOf(settings, 'b', owner, now, false, async () => { throw new Error('boom'); }), /boom/);
    assert.equal((await listOf(settings, 'b', owner, now, false, read)).source, 'live');
  });

  it('shares a read that is already running', async () => {
    let release!: () => void;
    const slow = () => new Promise<number[]>((resolve) => { release = () => resolve([++reads]); });
    const first = listOf(settings, 'a', owner, now, false, slow);
    await Promise.resolve();
    const second = listOf(settings, 'a', owner, now, true, read);
    await Promise.resolve();
    release();
    assert.deepEqual((await first).rows, [1]);
    assert.deepEqual((await second).rows, [1]);
    assert.equal(reads, 1);
  });

  it('refreshes the oldest list once it is older than half the maximum age', async () => {
    await listOf(settings, 'a', owner, now, false, read);
    time += 5 * MIN;
    await listOf(settings, 'b', owner, now, false, read);
    time += 11 * MIN; // a: 16 minutes, b: 11
    assert.equal(await refreshOldest(now), 'a');
    assert.equal(reads, 3);
    assert.equal(await refreshOldest(now), null, 'b is younger than 15 minutes and a was just read');
    const hit = await listOf(settings, 'a', owner, now, false, read);
    assert.deepEqual([hit.source, hit.rows], ['cache', [3]]);
  });

  it('does not refresh a list whose environment has cache.background off', async () => {
    config.background = false;
    await listOf(settings, 'a', owner, now, false, read);
    time += 20 * MIN;
    assert.equal(await refreshOldest(now), null);
    assert.equal(reads, 1);
  });

  it('keeps the list, logs it and waits 5 minutes when the refresh fails', async () => {
    const warnings: string[] = [];
    let down = false;
    await listOf(settings, 'c', owner, now, false, async () => {
      if (down) throw new Error('down');
      return [7];
    });
    down = true;
    time += 20 * MIN;
    const log = { ...logger, warn: (m: string) => void warnings.push(m) };
    assert.equal(await refreshOldest(now, log), null);
    assert.equal(warnings.length, 1);
    time += 4 * MIN;
    assert.equal(await refreshOldest(now, log), null, 'not tried again at once');
    assert.equal(warnings.length, 1);
    const hit = await listOf(settings, 'c', owner, now, false, read);
    assert.deepEqual([hit.source, hit.rows], ['cache', [7]]);
  });

  it('does not read when prepare says there is no session, and tries again after a minute', async () => {
    let session = true;
    const prepare = async () => session;
    await listOf(settings, 'a', owner, now, false, read, undefined, prepare);
    session = false;
    time += 20 * MIN;
    assert.equal(await refreshOldest(now), null);
    assert.equal(reads, 1);
    session = true;
    assert.equal(await refreshOldest(now), null, 'waits a minute');
    time += 61_000;
    assert.equal(await refreshOldest(now), 'a');
  });
});

describe('background timer', () => {
  it('calls warm() on every tick until it has nothing left, one at a time', async () => {
    const warmed: number[] = [];
    const warm = async () => (warmed.push(1), warmed.length < 3 ? `env${warmed.length}` : null);
    const stop = startBackgroundRefresh(() => 0, logger, warm, 5);
    await new Promise((resolve) => setTimeout(resolve, 60));
    stop();
    assert.ok(warmed.length >= 3);
  });
});
