import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, access, readFile, mkdir, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Listener } from '../extensions/filament/listener.ts';
import { agentHome, homeFor, otherWatcher, ownListenerId, MARKER } from '../extensions/filament/watcher.ts';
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

// A Pi on an agent home's own .pi-agent, sharing the fixture's sign-in and fake server.
async function homePi(f: any, startWatcher: (home: string) => Promise<{ok: boolean; message: string}>) {
  const home = join(f.dir, 'home'), agentDir = join(home, '.pi-agent');
  await mkdir(agentDir, {recursive: true});
  await writeFile(join(home, 'filament-agent.md'), '---\nid: abcd1234\nengine: pi\n---\n# Tester\n');
  for (const file of ['mcp-auth.json', 'mcp.json']) await copyFile(join(f.dir, file), join(agentDir, file));
  const pi = new Listener(f.pi, {...f.options, agentDir: () => agentDir, env: {}, startWatcher});
  return {home, agentDir, pi};
}
test('W9 watcher: an agent home\'s own Pi starts filament-watch instead of listening', async t => {
  const f = await fixture(t, {env: {}}); const polls = f.server.count('poll_work');
  const calls: string[] = [];
  const {home, agentDir, pi} = await homePi(f, async h => { calls.push(h); await marker(agentDir); return {ok: true, message: 'started'}; });
  t.after(() => pi.stop());
  await pi.start(f.ctx);
  assert.deepEqual(calls, [home]);
  assert.equal(pi.status, `run by filament-watch (pid ${process.pid})`);
  assert.equal(pi.current, undefined);
  assert.equal(await exists(join(agentDir, 'filament', 'listener.lock')), false);
  assert.equal(f.server.count('poll_work'), polls);
  // Asked to start again, it starts the watcher again (a no-op there) and still doesn't listen.
  await pi.command('start', f.ctx);
  assert.equal(pi.current, undefined);
});
test('W10 watcher: when filament-watch won\'t start, an agent home\'s Pi still doesn\'t listen and says why', async t => {
  const f = await fixture(t, {env: {}}); const polls = f.server.count('poll_work');
  const {pi} = await homePi(f, async () => ({ok: false, message: 'MISSING_TOOLS: filament-watch needs jq'}));
  t.after(() => pi.stop());
  await pi.start(f.ctx);
  assert.equal(pi.status, "filament-watch didn't start");
  assert.equal(pi.current, undefined);
  assert.equal(f.server.count('poll_work'), polls);
  assert.ok(f.notices.some(n => n.includes('MISSING_TOOLS')), JSON.stringify(f.notices));
});
test('W11 watcher: only a .pi-agent beside a filament-agent.md is an agent home', async t => {
  const f = await fixture(t, {env: {}});
  const {home, agentDir} = await homePi(f, async () => ({ok: true, message: ''}));
  assert.equal(await agentHome(agentDir), home);
  assert.equal(await agentHome(f.dir), undefined);
  assert.equal(await agentHome(join(home, 'elsewhere')), undefined);
});

// A Pi started in a folder, on its everyday agent directory (the fixture's).
async function folderPi(f: any, cwd: string, agentsDir: string, startWatcher: (home: string) => Promise<{ok: boolean; message: string}>) {
  const pi = new Listener(f.pi, {...f.options, env: {}, agentsDir, startWatcher});
  return {pi, ctx: {...f.ctx, cwd}};
}
const agentFile = (home: string, engine: string, dir = home) =>
  writeFile(join(home, 'filament-agent.md'), `---\nid: abcd1234\nengine: ${engine}\ndir: ${dir}\n---\n# Tester\n`);
test('W12 watcher: a Pi started in a Pi agent\'s home hands over to filament-watch', async t => {
  const f = await fixture(t, {env: {}}); await f.listener.stop(); const polls = f.server.count('poll_work');
  const agents = join(f.dir, 'agents'), home = join(agents, 'abcd1234');
  await mkdir(home, {recursive: true}); await agentFile(home, 'pi');
  const calls: string[] = [];
  const {pi, ctx} = await folderPi(f, home, agents, async h => { calls.push(h); return {ok: true, message: 'started'}; });
  t.after(() => pi.stop());
  await pi.start(ctx);
  assert.deepEqual(calls, [home]);
  assert.equal(pi.current, undefined);
  assert.equal(pi.status, 'filament-watch starting');
  assert.equal(f.server.count('poll_work'), polls);
});
test('W13 watcher: a Pi started in the folder a Pi agent works in hands over to its home', async t => {
  const f = await fixture(t, {env: {}}); await f.listener.stop();
  const agents = join(f.dir, 'agents'), home = join(agents, 'abcd1234'), folder = join(f.dir, 'project');
  await mkdir(home, {recursive: true}); await mkdir(folder); await agentFile(home, 'pi', folder);
  assert.equal(await homeFor(folder, agents), home);
  const calls: string[] = [];
  const {pi, ctx} = await folderPi(f, folder, agents, async h => { calls.push(h); return {ok: true, message: ''}; });
  t.after(() => pi.stop());
  await pi.start(ctx);
  assert.deepEqual(calls, [home]);
  assert.equal(pi.current, undefined);
});
test('W14 watcher: another engine\'s agent folder, or any other folder, is not handed over', async t => {
  const f = await fixture(t, {env: {}}); await f.listener.stop();
  const agents = join(f.dir, 'agents'), home = join(agents, 'abcd1234');
  await mkdir(home, {recursive: true}); await agentFile(home, 'claude');
  assert.equal(await homeFor(home, agents), undefined);
  assert.equal(await homeFor(f.dir, agents), undefined);
  const calls: string[] = [];
  const {pi, ctx} = await folderPi(f, home, agents, async h => { calls.push(h); return {ok: true, message: ''}; });
  t.after(() => pi.stop());
  await pi.start(ctx); await pi.pollOnce(false);
  assert.deepEqual(calls, []);
  assert.equal(pi.status, 'listening');
});
