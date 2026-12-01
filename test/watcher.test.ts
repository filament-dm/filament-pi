import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Listener } from '../extensions/filament/listener.ts';
import { otherWatcher, ownListenerId, MARKER } from '../extensions/filament/watcher.ts';
import { fixture, until } from './helpers.ts';
import { flush } from './fake-filament.ts';

const ID = 'fw:host:abcd1234';
const watched = {env: {FILAMENT_WATCH_LISTENER_ID: ID}};
const marker = (dir: string, pid = process.pid, listener_id = ID) => writeFile(join(dir, MARKER), JSON.stringify({pid, listener_id}));
const exists = (path: string) => access(path).then(() => true, () => false);

test('W1 watcher: a Pi filament-watch did not start never listens while it runs the agent, even when asked', async t => {
  const f = await fixture(t, {env: {}}); await marker(f.dir);
  const polls = f.server.count('poll_work');
  await f.listener.start(f.ctx);
  assert.equal(f.listener.status, `run by filament-watch (pid ${process.pid})`);
  await f.listener.command('start', f.ctx);
  assert.equal(f.listener.status, `run by filament-watch (pid ${process.pid})`);
  assert.equal(f.listener.current, undefined);
  assert.equal(f.server.count('poll_work'), polls);
  assert.equal(await exists(join(f.dir, 'filament', 'listener.lock')), false);
  assert.match(f.listener.statusObject().instruction!, /filament-watch answers this agent/);
});
test('W2 watcher: a marker whose watcher is gone holds nothing back', async t => {
  const f = await fixture(t, {env: {}, alive: () => false}); await marker(f.dir);
  await f.listener.start(f.ctx); await f.poll();
  assert.equal(f.listener.status, 'listening');
});
test('W3 watcher: a listening Pi stops once filament-watch runs the agent', async t => {
  const f = await fixture(t, {env: {}}); f.server.enqueue('A'); await f.poll();
  assert.equal(f.listener.status, 'listening'); const polls = f.server.count('poll_work');
  await marker(f.dir); await f.poll();
  assert.equal(f.listener.status, `run by filament-watch (pid ${process.pid})`);
  assert.equal(f.server.count('poll_work'), polls);
  assert.equal(f.listener.current!.abort.signal.aborted, true);
  assert.equal(await exists(join(f.dir, 'filament', 'listener.lock')), false);
});
test('W4 watcher: the Pi filament-watch started listens with its listener id, acks with it and gives the lease back', async t => {
  const f = await fixture(t, watched); await marker(f.dir);
  await f.listener.start(f.ctx); f.server.enqueue('A'); await f.poll();
  assert.equal(f.listener.status, 'listening');
  const hello = JSON.parse(await readFile(join(f.dir, 'filament', 'hello.json'), 'utf8'));
  assert.equal(hello.agent_user_id, '@agent:fake.test'); assert.equal(hello.display_name, 'Test Agent');
  assert.ok(f.server.polls.length >= 1); assert.ok(f.server.polls.every(p => p.listener_id === ID), JSON.stringify(f.server.polls));
  await f.listener.reply({reply_key: f.key(), ack: true});
  const ack = f.server.polls.find(p => p.ack); assert.equal(ack.listener_id, ID);
  await f.listener.stop();
  const release = f.server.polls.at(-1); assert.deepEqual(release, {release_listener: true, wait_seconds: 0, max_items: 0, listener_id: ID});
});
test('W5 watcher: no listener id, no lease to give back', async t => {
  const f = await fixture(t, {env: {}}); await f.poll(); await f.listener.stop();
  assert.ok(f.server.polls.every(p => !('listener_id' in p) && !p.release_listener), JSON.stringify(f.server.polls));
});
test('W6 lease: listening elsewhere takes no work, keeps pending acks and looks again within 30 seconds', async t => {
  const f = await fixture(t, watched); await f.poll();
  f.listener.current!.ackIds = ['X'];
  f.server.script('poll_work', {result: {work: [], cursor: 'c', next_poll_ms: 90_000,
    listening_elsewhere: {listener_id: 'fw:laptop:abcd1234', since: 'a', expires_at: 'b'}}});
  const sleeps = f.clock.sleeps.length; const polling = f.listener.pollOnce(); await flush();
  assert.equal(f.listener.status, 'listening elsewhere (fw:laptop:abcd1234)');
  assert.deepEqual(f.listener.current!.ackIds, ['X']);
  assert.ok(f.clock.sleeps.slice(sleeps).includes(30_000), JSON.stringify(f.clock.sleeps.slice(sleeps)));
  await f.clock.tick(30_000); await polling;
  await f.poll(); assert.equal(f.listener.status, 'listening'); assert.deepEqual(f.server.polls.at(-1).ack, ['X']);
});
test('W7 lock: the Pi filament-watch started waits for another Pi on its folder to let go, then listens', async t => {
  const f = await fixture(t, {env: {}}); await f.poll(); assert.equal(f.listener.status, 'listening');
  const watcherPi = new Listener(f.pi, {...f.options, env: watched.env}); t.after(() => watcherPi.stop());
  await watcherPi.start(f.ctx);
  assert.match(watcherPi.status, /^listening elsewhere/); assert.notEqual(watcherPi.standby, undefined);
  await f.listener.stop(); await f.clock.tick(30_000);
  await until(() => watcherPi.current?.lock.ownsLock === true && watcherPi.status === 'listening', 'the lock');
  await watcherPi.pollOnce(false); assert.equal(watcherPi.status, 'listening');
  assert.equal(f.server.polls.at(-1).listener_id, ID);
});
test('W8 watcher: only a well-formed listener id and a live watcher count', async () => {
  assert.equal(ownListenerId({FILAMENT_WATCH_LISTENER_ID: 'fw:h:x'}), 'fw:h:x');
  assert.equal(ownListenerId({FILAMENT_WATCH_LISTENER_ID: 'bad id'}), undefined);
  assert.equal(ownListenerId({}), undefined);
  assert.equal(await otherWatcher('/nonexistent', undefined), undefined);
});
