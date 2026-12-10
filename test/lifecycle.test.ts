import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, unlink, appendFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Listener } from '../extensions/filament/listener.ts';
import { Store } from '../extensions/filament/state.ts';
import { render } from '../extensions/filament/render.ts';
import { register, blockPosting, guidelines } from '../extensions/filament/index.ts';
import { settings } from '../extensions/filament/credential.ts';
import { ADMISSION } from '../extensions/filament/lock.ts';
import { fixture, until } from './helpers.ts';
import { gate, flush } from './fake-filament.ts';
import { PACKAGE_VERSION } from '../extensions/filament/protocol.ts';

for (const event of ['resume', 'session_tree', 'resync']) test(`L13 generation: ${event} clears open batch, drops late enrichment, next poll redelivers`, async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); const oldKey = f.key();
  f.server.enqueue('B'); const wait = gate(); f.server.script('get_recent_messages', {gate: wait.promise, ignoreAbort: true});
  const pending = f.poll(); await until(() => f.server.count('get_recent_messages') === 2);
  if (event === 'resume') await f.listener.start(f.ctx); else if (event === 'resync') await f.listener.command('resync', f.ctx); else f.listener.clear();
  wait.resolve(); await pending; assert.equal(f.listener.batches.size, 0); assert.equal(f.work().length, 1);
  await f.poll(); assert.equal(f.work().length, 2); assert.notEqual(f.key(), oldKey); assert.deepEqual(f.work()[1].details.eventIds, ['A', 'B']);
});
test('L26 endpoint: the registered filament server is used and its credential found', async t => {
  const f = await fixture(t, {endpoint: undefined}); await f.poll();
  assert.equal(f.listener.status, 'listening'); assert.ok(f.server.count('poll_work') >= 1);
});
test('L27 runtime: each connection reports the package version as harness pi', async t => {
  const f = await fixture(t); await f.poll();
  const [report, ...more] = f.server.requests.filter(r => r.name === 'report_runtime');
  assert.equal(more.length, 0);
  const {machine, ...rest} = report.args;
  assert.deepEqual(rest, {harness: 'pi', version: PACKAGE_VERSION, server: 'filament'});
  assert.ok(machine === undefined || (typeof machine === 'string' && machine && !machine.includes('.')));
});
test('L27 runtime: a server that refuses the report still gets a listening agent', async t => {
  const f = await fixture(t); f.server.script('report_runtime', {result: {isError: true, content: [{type: 'text', text: 'Unknown tool'}]}});
  await f.poll();
  assert.equal(f.listener.status, 'listening'); assert.ok(f.server.count('poll_work') >= 1);
});
test('L27 runtime: PACKAGE_VERSION is the version in package.json', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(PACKAGE_VERSION, pkg.version);
});
test('L13 binding: new credential start ignores old poll 401 and remains listening', async t => {
  const f = await fixture(t); const wait = gate(); f.server.script('poll_work', {gate: wait.promise, ignoreAbort: true, status: 401});
  const oldRun = f.listener.current; const pending = f.poll().catch(() => {}); await until(() => f.server.count('poll_work') === 1);
  await writeFile(join(f.dir, 'mcp-auth.json'), JSON.stringify({[`mcp__filament|${f.server.endpoint}`]: {tokens: {access_token: 'fake-new-credential'}}}));
  await f.listener.start(f.ctx, true); wait.resolve(); await pending; await flush();
  assert.notEqual(f.listener.current, oldRun); assert.equal(f.listener.status, 'listening'); assert.equal(f.listener.current!.lock.ownsLock, true);
});
test('L13 binding: send after five-second shutdown writes nothing; next owner restores suppression', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); const wait = gate(); f.server.script('post_message', {gate: wait.promise, ignoreAbort: true});
  const sending = f.listener.reply({reply_key: f.key(), markdown_body: 'Late result'}); await until(() => f.server.count('post_message') === 1);
  const journal = await readFile(join(f.dir, 'filament', 'attempts.jsonl'), 'utf8');
  const stopping = f.listener.stop(); await flush(); await f.clock.tick(5000); await stopping;
  wait.resolve(); await sending; await flush(); assert.equal(await readFile(join(f.dir, 'filament', 'attempts.jsonl'), 'utf8'), journal);
  const next = new Listener(f.pi, f.options); t.after(() => next.stop()); await next.start(f.ctx);
  assert.equal([...next.store!.attempts.values()][0].state, 'unknown'); assert.equal(next.store!.replied.get('A')?.s, 'uncertain');
});
test('L13 binding: send within shutdown grace records posted outcome', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); const wait = gate(); f.server.script('post_message', {gate: wait.promise});
  const sending = f.listener.reply({reply_key: f.key(), markdown_body: 'Within grace'}); await until(() => f.server.count('post_message') === 1);
  const stopping = f.listener.stop(); await flush(); wait.resolve(); assert.equal(await sending, 'Posted.'); await stopping;
  assert.equal(f.listener.store!.attempts.size, 0); assert.match(await readFile(join(f.dir, 'filament', 'attempts.jsonl'), 'utf8'), /"state":"posted"/);
});
test('L13 recovery: interrupted resending becomes unknown; interrupted reconciliation is repeatable', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); f.server.script('post_message', {result: {}}); await f.listener.reply({reply_key: f.key(), markdown_body: 'Recovery'});
  const attempt = [...f.listener.store!.attempts.values()][0]; await f.listener.store!.attempt({...attempt, state: 'resending'});
  let fail = true; f.listener.store!.beforeWrite = async file => { if (file === 'attempts.jsonl' && fail) { fail = false; throw new Error('reconciliation interrupted'); } };
  await assert.rejects(f.listener.store!.mutex.run(() => f.listener.store!.reconcile(f.clock.now())), /interrupted/);
  assert.equal(f.listener.store!.replied.get('A')?.s, 'uncertain'); assert.equal(f.listener.store!.attempts.get(attempt.id)?.state, 'resending');
  await f.listener.store!.mutex.run(() => f.listener.store!.reconcile(f.clock.now())); assert.equal(f.listener.store!.attempts.get(attempt.id)?.state, 'unknown');
});
test('L14 stranded: one nudge, then unanswered across five settles; new input recombines, resync releases', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll();
  const settle = async () => { await f.clock.tick(1); f.listener.agentStart(); await f.clock.tick(1); f.listener.settled(); };
  await settle(); assert.equal(f.work().length, 2); assert.match(f.work()[1].content, /handed this Filament message earlier/);
  await settle(); assert.equal(f.listener.batches.size, 0); assert.ok(f.listener.unanswered.get('!private:fake.test')?.has('A'));
  for (let i = 0; i < 5; i++) { await settle(); await f.poll(); } assert.equal(f.work().length, 2);
  f.server.enqueue('B'); await f.poll(); assert.equal(f.work().length, 3); assert.deepEqual(f.work()[2].details.eventIds, ['A', 'B']);
  await settle(); await settle(); f.listener.clear(); await f.poll(); assert.equal(f.work().length, 5);
});
test('L14 stranded: delivery during running turn evaluated only after following run', async t => {
  const f = await fixture(t); f.listener.agentStart(); await f.clock.tick(1); f.server.enqueue('A'); await f.poll(); f.listener.settled(); assert.equal(f.work().length, 1);
  await f.clock.tick(1); f.listener.agentStart(); f.listener.settled(); assert.equal(f.work().length, 2);
});
test('L15 enrichment: slow context text-only within deadline, next poll proceeds', async t => {
  const f = await fixture(t); f.server.enqueue('A', '!room:fake.test', {backchannel: false}); f.server.script('get_recent_messages', {delay: 60_000});
  const poll = f.poll(); await until(() => f.server.count('get_recent_messages') === 1); await f.clock.tick(8000); await poll;
  assert.match(f.work()[0].content, /context unavailable/); assert.ok(f.clock.now() - f.listener.lastPoll! <= 20_000); await f.poll(); assert.equal(f.server.count('poll_work'), 2);
});
test('L15 enrichment: ten slow items all delivered by batch-wide 20-second deadline, concurrency three', async t => {
  const f = await fixture(t); for (let i = 0; i < 10; i++) { f.server.enqueue(`A${i}`, `!room${i}:fake.test`, {backchannel: false}); f.server.script('get_recent_messages', {delay: 60_000}); }
  const poll = f.poll(); await until(() => f.server.count('get_recent_messages') === 3); assert.equal(f.server.count('get_recent_messages'), 3);
  await f.clock.tick(20_000); await poll; assert.equal(f.work().length, 10); assert.ok(f.work().every(w => w.content.includes('context unavailable')));
});
test('L15 enrichment: media 403 is unavailable, >20 MB cut off, successful file removed on reply', async t => {
  const f = await fixture(t); f.server.mediaStatus = 403; f.server.enqueue('A', undefined, {media: [{mxc_url: 'mxc://fake/1', filename: 'image.png', mimetype: 'image/png'}]}); await f.poll();
  assert.match(f.work()[0].content, /attachment unavailable/); assert.equal(f.listener.status, 'listening');
  await f.listener.reply({reply_key: f.key(), ack: true}); f.server.mediaStatus = 200; f.server.mediaBytes = 21 * 1024 * 1024;
  f.server.enqueue('B', undefined, {media: [{mxc_url: 'mxc://fake/2', filename: 'huge.png', mimetype: 'image/png'}]}); await f.poll(); assert.match(f.work().at(-1).content, /attachment unavailable/);
  await f.listener.reply({reply_key: f.key(), ack: true}); f.server.mediaBytes = 12;
  f.server.enqueue('C', undefined, {media: [{mxc_url: 'mxc://fake/3', filename: 'good.png', mimetype: 'image/png'}]}); await f.poll();
  const batch = f.listener.batches.get(f.key())!; assert.equal((await readFile(batch.media[0].path)).length, 12);
  await f.listener.reply({reply_key: f.key(), markdown_body: 'Image seen'}); await assert.rejects(readFile(batch.media[0].path), {code: 'ENOENT'});
});
test('L15 enrichment: independent heartbeat fires during slow enrichment', async t => {
  const f = await fixture(t); await f.clock.tick(24_000); f.server.enqueue('A'); f.server.script('get_recent_messages', {delay: 60_000});
  const polling = f.poll(); await until(() => f.server.count('get_recent_messages') === 1); await f.clock.tick(1000); assert.equal(f.server.count('heartbeat'), 1);
  await f.clock.tick(7000); await polling;
});
test('L16 render: preserve member links and code; show token, prior key and nudge', async t => {
  const f = await fixture(t);
  const body = 'Ask [Alice](member:@u_alice:fake.test), or quote `[Bob](member:@u_bob:fake.test)`.';
  f.server.enqueue('A', '!room:fake.test', {backchannel: false, thread: '$root', body}); await f.poll();
  assert.ok(f.work()[0].content.includes(body));
  const text = render(f.listener.batches.get(f.key())!, f.listener.identity!, f.listener.names, ['earlier#1'], true);
  assert.ok(text.includes(f.key())); assert.ok(text.includes('earlier#1')); assert.match(text, /handed this Filament message earlier/); assert.ok(text.includes(body)); assert.match(text, /Recent context/); assert.match(text, /Thread so far/);
});
test('L16 render: event ids for requested_in; a scheduled wake names where its result goes', async t => {
  const f = await fixture(t); const item = f.server.enqueue('$wake', '!private:fake.test', {msgtype: 'dm.filament.scheduled_wake'});
  item.reply_with = {tool: 'post_message', args: {channel: '!news:fake.test'}}; await f.poll();
  const content = f.work()[0].content;
  assert.match(content, /for tools that ask for one \(such as schedule_wake's requested_in\): \$wake\./);
  assert.match(content, /wake you scheduled with schedule_wake\. filament_reply posts your result in channel !news:fake\.test/);
});
test('L16 render: an ordinary message names no wake', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll();
  assert.doesNotMatch(f.work()[0].content, /schedule_wake\. filament_reply/);
});
test('L16 render: sender by profile displayname (asked by mxid) and time from the server timestamp', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll();
  assert.equal(f.server.requests.find(r => r.name === 'get_user_profile')?.args.mxid, '@sender:fake.test');
  const content = f.work()[0].content, at = new Date(f.clock.now());
  assert.ok(content.includes(`Sender (${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}): Message A`));
  assert.doesNotMatch(content, /unknown time|sender \(/);
});
test('L17 admission: lost lock refuses reply, ack and hello with no requests', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); await unlink(join(f.dir, 'filament', 'listener.lock')); const count = f.server.requests.length;
  for (const action of [() => f.listener.reply({reply_key: f.key(), markdown_body: 'No'}), () => f.listener.reply({reply_key: f.key(), ack: true}), () => f.listener.hello()]) await assert.rejects(action(), new RegExp(ADMISSION));
  assert.equal(f.server.requests.length, count);
});
test('L18 bypass: posting that answers delivered work is blocked, every other post and tool allowed', async t => {
  const f = await fixture(t); f.server.enqueue('A', '!room:fake.test', {backchannel: false}); f.server.enqueue('B', '!other:fake.test', {backchannel: false, thread: '$root'}); await f.poll();
  const batches = () => f.listener.batches.values(), blocked = {block: true, reason: 'this answers a delivered Filament message: reply through filament_reply with its reply_key'};
  assert.deepEqual(blockPosting('mcp__filament__post_message', {channel: '!room:fake.test', markdown_body: 'x'}, batches()), blocked);
  assert.deepEqual(blockPosting('mcp__filament__post_message', {channel: '!elsewhere:fake.test', in_reply_to: 'A'}, batches()), blocked);
  assert.deepEqual(blockPosting('mcp__filament__reply_in_thread', {message_id: '$root'}, batches()), blocked);
  assert.deepEqual(blockPosting('mcp__filament__reply_in_thread', {message_id: 'B'}, batches()), blocked);
  assert.equal(blockPosting('mcp__filament__post_message', {channel: '!elsewhere:fake.test', markdown_body: 'x'}, batches()), undefined);
  assert.equal(blockPosting('mcp__filament__reply_in_thread', {message_id: '$unrelated'}, batches()), undefined);
  for (const tool of ['message_principal', 'get_thread', 'react', 'post_rechat', 'create_channel']) assert.equal(blockPosting(`mcp__filament__${tool}`, {channel: '!room:fake.test'}, batches()), undefined);
  await f.listener.reply({reply_key: [...f.listener.batches.keys()][0], ack: true});
  assert.equal(blockPosting('mcp__filament__post_message', {channel: '!room:fake.test'}, batches()), undefined);
  assert.equal(guidelines.length, 12);
});
test('L19 settings: missing defaults, wait clamp, unknown warning', async t => {
  const f = await fixture(t); assert.deepEqual(await settings(f.dir), {wait: 30, autoStart: true, move: true, contextMessages: 25, toolsRefreshMinutes: 60, warnings: []});
  await writeFile(join(f.dir, 'filament.json'), JSON.stringify({wait: 90, unexpected: 1})); const config = await settings(f.dir); assert.equal(config.wait, 60); assert.deepEqual(config.warnings, ['Unknown setting: unexpected']);
});
test('L20 rpc output: exactly one status message, structured details, no stdout', async t => {
  const f = await fixture(t), count = f.messages.length; let writes = 0; const original = process.stdout.write;
  process.stdout.write = (() => { writes++; return true; }) as any;
  try { await f.listener.command('status', f.ctx); } finally { process.stdout.write = original; }
  assert.equal(writes, 0); assert.equal(f.messages.length, count + 1); const msg = f.messages.at(-1); assert.equal(msg.customType, 'filament-status'); assert.equal(msg.details.status, 'listening'); assert.equal(msg.options.triggerTurn, false); assert.equal(JSON.parse(msg.content).status, 'listening');
});
test('L21 reply-key uniqueness: next incarnation rejects transcript key; same-process stop/start preserves identity', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); const old = f.key(), incarnation = f.listener.incarnation, nonce = f.listener.nonce;
  await f.listener.stop(); await f.listener.start(f.ctx, true); assert.equal(f.listener.incarnation, incarnation); assert.equal(f.listener.nonce, nonce); await f.poll(); assert.notEqual(f.key(), old);
  await f.listener.stop(); const next = new Listener(f.pi, f.options); t.after(() => next.stop()); f.ctx.sessionManager.getBranch = () => [{message: {content: `reply_key ${old}`}}]; await next.start(f.ctx); await next.pollOnce(false);
  assert.equal(next.incarnation, incarnation! + 1); assert.notEqual([...next.batches.keys()][0], old); await assert.rejects(next.reply({reply_key: old, markdown_body: 'Old instruction'}), /unknown or already used/); assert.equal(f.server.count('post_message'), 0);
});
test('L21 forced collision: identical incarnation, nonce and counter resolves old instruction to current batch (accepted residual)', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); const old = f.key(); f.listener.clear(); f.listener.counter = 0; await f.poll(); assert.equal(f.key(), old);
  assert.equal(await f.listener.reply({reply_key: old, markdown_body: 'Collision accepted by contract'}), 'Posted.'); assert.equal(f.server.count('post_message'), 1);
});
test('L22 horizon: id older than 1,500 retained, corruption notice then delivery; 150 unresolved attempts retained', async t => {
  const f = await fixture(t); const store = f.listener.store!;
  const lines = Array.from({length: 1501}, (_, n) => JSON.stringify({id: `A${n}`, s: 'replied', t: n, a: 'agent', endpoint: f.server.endpoint})).join('\n') + '\n';
  await appendFile(join(f.dir, 'filament', 'replied.jsonl'), lines); await store.load(); f.server.enqueue('A0'); await f.poll(); assert.equal(f.work().length, 0);
  const attempt = {state: 'unknown', endpoint: f.server.endpoint, agent_user_id: f.listener.identity!.user_id, tokens: [], channel_id: '!room', ids: ['A0'], reply_with: {tool: 'post_message', args: {}}, body: 'Saved', at: 1};
  await appendFile(join(f.dir, 'filament', 'attempts.jsonl'), Array.from({length: 150}, (_, n) => JSON.stringify({...attempt, id: `attempt-${n}`})).join('\n') + '\n'); await store.load(); assert.equal(store.attempts.size, 150);
  await writeFile(join(f.dir, 'filament', 'replied.jsonl'), 'corrupt'); await f.listener.stop(); await f.listener.start(f.ctx, true); await f.poll(); assert.equal(f.work().length, 1); assert.ok(f.notices.some(s => s.includes('duplicate protection reset'))); assert.equal(f.listener.store!.attempts.size, 150);
});
test('L23 startup: handshake 5xx twice retries, get_self timeout retries, explicit start overrides autoStart false', async t => {
  const f = await fixture(t); await f.listener.stop(); f.listener.options.autoLoop = true;
  await writeFile(join(f.dir, 'filament.json'), JSON.stringify({autoStart: false})); await f.listener.start(f.ctx); assert.equal(f.listener.status, 'stopped');
  f.server.script('initialize', {status: 500}, {status: 503}); f.server.script('get_self', {delay: 60_000});
  await f.listener.start(f.ctx, true); await until(() => f.listener.current!.failures === 1); await f.clock.tick(2000);
  await until(() => f.listener.current!.failures === 2); await f.clock.tick(4000); await until(() => f.server.count('get_self') === 2);
  await f.clock.tick(15_000); await until(() => f.listener.current!.failures === 3); await f.clock.tick(8000);
  await until(() => f.listener.status === 'listening'); assert.equal(f.listener.current!.failures, 0);
});
test('L23 unclassified outcome: HTTP 418 HTML is unknown, never retried', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); f.server.script('post_message', {status: 418, raw: '<html>teapot</html>'});
  assert.match(await f.listener.reply({reply_key: f.key(), markdown_body: 'Try once'}), /outcome unknown/); assert.equal([...f.listener.store!.attempts.values()][0].state, 'unknown'); assert.equal(f.server.count('post_message'), 1);
});
test('L23 persistence: EACCES stops, releases lock, refuses writes; start probes and recovers', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); f.listener.store!.beforeWrite = async () => { throw Object.assign(new Error('denied'), {code: 'EACCES'}); };
  await assert.rejects(f.listener.reply({reply_key: f.key(), markdown_body: 'Cannot record'}), /denied/); assert.equal(f.listener.status, 'storage error (EACCES)'); assert.equal(f.listener.current!.lock.ownsLock, false);
  await assert.rejects(f.listener.reply({reply_key: f.key(), markdown_body: 'Do not send'}), new RegExp(ADMISSION)); assert.equal(f.server.count('post_message'), 0);
  await f.listener.start(f.ctx, true); assert.equal(f.listener.status, 'listening');
});
test('L24 admission race: pre-send inode replacement refuses reply without request', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll(); const lock = f.listener.current!.lock; let checks = 0;
  lock.hooks.beforeAdmission = async () => { if (++checks === 3) { await unlink(lock.path); await writeFile(lock.path, 'foreign'); } };
  await assert.rejects(f.listener.reply({reply_key: f.key(), markdown_body: 'Race'}), new RegExp(ADMISSION)); assert.equal(f.server.count('post_message'), 0); assert.equal(await readFile(lock.path, 'utf8'), 'foreign');
});

test('L25 adoption: orphan image downloaded, rendered in order, replied once in either history order', async t => {
  for (const reverse of [false, true]) {
    const f = await fixture(t);
    const item = f.server.enqueue('text');
    const image = {event_id: 'image', sender: '@principal:fake.test', body: '', ts: null, is_from_self: false,
      is_from_principal: true, media: [{mxc_url: 'mxc://fake/orphan', filename: 'orphan.png', mimetype: 'image/png'}]};
    const history = [{...image, event_id: 'too-old'}, {event_id: 'own', sender: f.server.identity.user_id, body: 'Earlier reply', ts: null}, image, ...item.messages];
    const recent = () => ({result: {messages: reverse ? [...history].reverse() : history}});
    f.server.script('get_recent_messages', recent()); await f.poll();
    const batch = f.listener.batches.get(f.key())!;
    assert.deepEqual(batch.eventIds, ['text', 'image']); assert.ok(f.listener.inFlight.has('image'));
    assert.equal(batch.media.length, 1); assert.equal((await readFile(batch.media[0].path)).length, f.server.mediaBytes);
    const content = f.work()[0].content;
    assert.equal(content.match(/\[attachment:/g)?.length, 1);
    assert.ok(content.indexOf('[attachment:') < content.indexOf('Message text'));
    assert.match(content, /\(An image-only message above was attached to this batch because Filament delivers it without text\.\)/);
    assert.equal(await f.listener.reply({reply_key: f.key(), markdown_body: 'Image received'}), 'Posted.');
    for (const id of ['text', 'image']) assert.equal(f.listener.store!.replied.get(id)?.s, 'replied');
    assert.deepEqual(f.entries.at(-1).data.ids, ['text', 'image']);
    f.server.enqueue('next'); history.push(item.messages.at(-1)!);
    f.server.script('get_recent_messages', recent()); await f.poll();
    assert.deepEqual(f.work().at(-1).details.eventIds, ['next']); assert.equal(f.server.count('media'), 1);
  }
});

test('L25b adoption: no own message, suppression, shared download cap and concurrent reservations', async t => {
  for (const reverse of [false, true]) {
    const f = await fixture(t);
    const media = (id: string) => ({event_id: id, sender: '@principal:fake.test', body: '  ', ts: null,
      media: [{mxc_url: `mxc://fake/${id}`, filename: `${id}.png`, mimetype: 'image/png'}]});
    await f.listener.store!.suppress(['replied'], 'replied', f.server.identity.user_id, f.server.endpoint, f.clock.now());
    f.listener.inFlight.add('busy'); f.listener.unanswered.set('!private:fake.test', new Set(['parked']));
    const item = f.server.enqueue('text', undefined, {media: media('text').media});
    f.server.enqueue('text-end');
    const second = {...item, messages: [{...item.messages[0], event_id: 'second'}, {...item.messages[1], event_id: 'second-end'}]};
    const history = [media('replied'), media('busy'), media('parked'), media('one'), media('two'), media('three'), ...item.messages, ...second.messages, media('future')];
    f.server.script('poll_work', {result: {work: [item, second]}});
    f.server.script('get_recent_messages', ...[0, 1].map(() => ({result: {messages: reverse ? [...history].reverse() : history}})));
    await f.poll();
    const batches = [...f.listener.batches.values()];
    const adopted = batches.flatMap(b => b.eventIds).filter(id => ['one', 'two', 'three'].includes(id));
    assert.deepEqual([...adopted].sort(), ['one', 'three', 'two']);
    assert.ok(batches.every(b => b.media.length <= 3));
    assert.equal(f.server.count('media'), 4); // Three for the adopting batch, one for the other text item.
    assert.ok(f.listener.unanswered.get(item.channel_id)?.has('parked'));
    assert.ok(batches.every(b => !b.eventIds.some(id => ['replied', 'busy', 'parked', 'future'].includes(id))));
    for (const batch of batches) {
      f.server.script('poll_work', {result: {work: []}});
      await f.listener.reply({reply_key: batch.token, ack: true});
      for (const id of batch.eventIds) assert.equal(f.listener.store!.replied.get(id)?.s, 'acked');
      assert.deepEqual(f.server.requests.filter(r => r.name === 'poll_work').at(-1)!.args.ack, batch.eventIds);
    }
    const next = f.server.enqueue('next');
    const selfHistory = [{...media('self-sender'), sender: f.server.identity.user_id}, {...media('self-flag'), is_from_self: true}, media('after-self'), next.messages.at(-1)!];
    f.server.script('get_recent_messages', {result: {messages: reverse ? selfHistory.reverse() : selfHistory}});
    await f.poll(); assert.deepEqual(f.work().at(-1).details.eventIds, ['next', 'after-self']);
  }
});
