import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, access, readFile, mkdir, copyFile, readlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Listener } from '../extensions/filament/listener.ts';
import { agentHome, homeFor, otherWatcher, ownListenerId, MARKER } from '../extensions/filament/watcher.ts';
import { mover, MOVED } from '../extensions/filament/move.ts';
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

// An everyday Pi that an older guide made the agent: the fixture's, once it has said hello.
async function everydayAgent(t: any, start: (home: string) => Promise<{ok: boolean; message: string}>, fetched?: string) {
  const f = await fixture(t, {env: {}}); await f.poll(); await f.listener.stop();
  await writeFile(join(f.dir, 'settings.json'), JSON.stringify({defaultModel: 'm', defaultProvider: 'p', theme: 'dark',
    packages: ['npm:other-package', 'git:github.com/filament-dm/filament-pi']}));
  await writeFile(join(f.dir, 'auth.json'), '{}');
  const agents = join(f.dir, 'agents'), watch = join(f.dir, 'bin', 'filament-watch');
  if (fetched === undefined) { await mkdir(join(f.dir, 'bin')); await writeFile(watch, '#!/usr/bin/env bash\nWATCH_VERSION="x"\npi_project_files\n'); }
  const get = (async () => fetched ? new Response(fetched) : new Response('', {status: 404})) as typeof fetch;
  const calls: string[] = [];
  const pi = new Listener(f.pi, {...f.options, env: {}, move: mover({agentsDir: agents, watch, fetch: get,
    start: async home => { calls.push(home); return start(home); }})});
  t.after(() => pi.stop());
  return {f, pi, agents, watch, calls};
}
test('W15 move: an everyday Pi that is the agent moves it into a home under filament-watch, sign-in and state too', async t => {
  const {f, pi, agents, calls} = await everydayAgent(t, async () => ({ok: true, message: 'started'}));
  const polls = f.server.count('poll_work');
  await pi.start(f.ctx);
  const [id] = await readdir(agents), home = join(agents, id), agentDir = join(home, '.pi-agent');
  assert.match(id, /^[a-z0-9]{8}$/);
  assert.deepEqual(calls, [home]);
  assert.equal(pi.status, `moved to filament-watch (${home})`);
  assert.equal(pi.current, undefined);
  assert.equal(f.server.count('poll_work'), polls);
  assert.equal(await readFile(join(home, 'filament-agent.md'), 'utf8'),
    `---\nid: ${id}\nserver: filament\nengine: pi\ndir: ${home}\nuser_id: @agent:fake.test\n---\n# Test Agent\n`);
  assert.equal(await readFile(join(home, 'filament-watch.conf'), 'utf8'), `engine=pi\nagent=${id}\nserver=filament\ndir=${home}\n`);
  // The same server and sign-in, the owner's models by link, and only Filament's package.
  assert.deepEqual(JSON.parse(await readFile(join(agentDir, 'mcp.json'), 'utf8')), {mcpServers: {filament: {url: f.server.endpoint}}});
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(agentDir, 'mcp-auth.json'), 'utf8'))), [`mcp__filament|${f.server.endpoint}`]);
  assert.equal(await readlink(join(agentDir, 'auth.json')), join(f.dir, 'auth.json'));
  assert.deepEqual(JSON.parse(await readFile(join(agentDir, 'settings.json'), 'utf8')),
    {defaultProvider: 'p', defaultModel: 'm', packages: ['git:github.com/filament-dm/filament-pi']});
  // Its state went with it (so its Pi there says no second hello); this Pi keeps a pause.
  assert.equal(JSON.parse(await readFile(join(agentDir, 'filament', 'hello.json'), 'utf8')).agent_user_id, '@agent:fake.test');
  assert.equal(await exists(join(agentDir, 'filament', 'listener.lock')), false);
  const paused = JSON.parse(await readFile(join(f.dir, 'filament', 'paused.json'), 'utf8'));
  assert.equal(paused.reason, MOVED); assert.equal(paused.home, home);
  assert.ok(f.notices.some(n => n.includes('moved into a home of its own')), JSON.stringify(f.notices));
  // Never this Pi's to listen for again, even when asked.
  await pi.command('start', f.ctx);
  assert.equal(pi.current, undefined); assert.equal(pi.status, `moved to filament-watch (${home})`);
  assert.equal(f.server.count('poll_work'), polls);
  assert.deepEqual(calls, [home]);
});
test('W16 move: when filament-watch won\'t start there, it all comes back and this Pi listens', async t => {
  const {f, pi, agents} = await everydayAgent(t, async () => ({ok: false, message: 'MISSING_TOOLS: needs pi'}));
  await pi.start(f.ctx); await pi.pollOnce(false);
  assert.equal(pi.status, 'listening');
  assert.deepEqual(await readdir(agents), []);
  assert.equal(await exists(join(f.dir, 'filament', 'paused.json')), false);
  assert.equal(JSON.parse(await readFile(join(f.dir, 'filament', 'hello.json'), 'utf8')).agent_user_id, '@agent:fake.test');
  assert.ok(f.notices.some(n => n.includes('stays the Filament agent for now') && n.includes('MISSING_TOOLS')), JSON.stringify(f.notices));
});
test('W17 move: without a filament-watch that runs Pi homes, here or published, the agent stays and listens', async t => {
  const {f, pi, agents, watch, calls} = await everydayAgent(t, async () => ({ok: true, message: ''}), '');
  await pi.start(f.ctx); await pi.pollOnce(false);
  assert.equal(pi.status, 'listening');
  assert.deepEqual(calls, []);
  assert.equal(await exists(agents), false);
  assert.equal(await exists(watch), false);
});
test('W18 move: a published filament-watch that runs Pi homes is fetched to where the canonical copy goes', async t => {
  const text = '#!/usr/bin/env bash\nWATCH_VERSION="2026-12-01.6"\npi_project_files\n';
  const {f, pi, watch} = await everydayAgent(t, async () => ({ok: true, message: ''}), text);
  await pi.start(f.ctx);
  assert.match(pi.status, /^moved to filament-watch/);
  assert.equal(await readFile(watch, 'utf8'), text);
});
test('W19 move: a Pi that has never been the agent, or runs on a .pi-agent, moves nothing', async t => {
  const f = await fixture(t, {env: {}}); await f.listener.stop();
  const agents = join(f.dir, 'agents');
  let moved = 0;
  const pi = new Listener(f.pi, {...f.options, env: {}, move: async () => { moved++; return {stay: 'x', quiet: true}; }});
  t.after(() => pi.stop());
  await pi.start(f.ctx); await pi.pollOnce(false);
  assert.equal(pi.status, 'listening'); assert.equal(moved, 1);
  // The mover itself finds no hello in a fresh agent directory.
  const fresh = join(f.dir, 'fresh'); await mkdir(fresh);
  assert.deepEqual(await mover({agentsDir: agents})(fresh, async () => {}), {stay: 'not an agent yet', quiet: true});
  await pi.stop();
  const {agentDir} = await homePi(f, async () => ({ok: true, message: ''}));
  const other = new Listener(f.pi, {...f.options, agentDir: () => agentDir, env: {}, agentsDir: agents,
    startWatcher: async () => ({ok: true, message: ''}), move: async () => { moved++; return {stay: 'x'}; }});
  t.after(() => other.stop());
  await other.start(f.ctx);
  assert.equal(moved, 1);
});
test('W20 move: "move": false in filament.json keeps the agent in this Pi', async t => {
  const {f, pi, agents, calls} = await everydayAgent(t, async () => ({ok: true, message: ''}));
  await writeFile(join(f.dir, 'filament.json'), JSON.stringify({move: false}));
  await pi.start(f.ctx); await pi.pollOnce(false);
  assert.equal(pi.status, 'listening');
  assert.deepEqual(calls, []);
  assert.equal(await exists(agents), false);
});
