import test from 'node:test';
import assert from 'node:assert/strict';
import { healthOf, reasonOf } from '../extensions/filament/health.ts';
import { register } from '../extensions/filament/index.ts';
import { fixture, until } from './helpers.ts';
import { flush } from './fake-filament.ts';

const RATE = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."},"request_id":"req_1"}';
const OVERLOADED = 'Codex error: Our servers are currently overloaded. Please try again later.';
const failed = (errorMessage = RATE) => ({role: 'assistant', content: [], provider: 'anthropic', stopReason: 'error', errorMessage});
const good = {role: 'assistant', content: [{type: 'text', text: 'hi'}], provider: 'anthropic', stopReason: 'stop'};
async function settle(f: any) { await f.listener.healthMutex.run(async () => {}); await flush(); }
// A run whose model calls ended this way, once Pi has stopped retrying.
async function run(f: any, ...messages: any[]) { for (const m of messages) f.listener.modelResult(m); f.listener.settled(); await settle(f); }
const reports = (f: any) => f.server.requests.filter((r: any) => r.name === 'report_health').map((r: any) => r.args);
const notes = (f: any) => f.server.posts.filter((p: any) => p.name === 'message_principal' && /can't answer/.test(p.args.markdown_body)).map((p: any) => p.args.markdown_body);

test('H1 healthOf: provider errors map to the statuses filament-watch reports', () => {
  assert.equal(healthOf(RATE), 'usage_limit');
  assert.equal(healthOf('400 {"error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'), 'out_of_credits');
  assert.equal(healthOf('insufficient_quota: You exceeded your current quota'), 'out_of_credits');
  assert.equal(healthOf('401 {"error":{"type":"authentication_error","message":"invalid x-api-key"}}'), 'signed_out');
  assert.equal(healthOf('529 {"error":{"type":"overloaded_error"}}'), 'session_failing');
  assert.equal(healthOf(''), 'session_failing');
});
test('H1 reasonOf: the provider message, at most 300 characters', () => {
  assert.equal(reasonOf(RATE), "This request would exceed your account's rate limit. Please try again later.");
  assert.equal(reasonOf('x'.repeat(400)).length, 300);
});
test('H2 a failed model call reports health and tells the principal once', async t => {
  const f = await fixture(t); await f.poll();
  await run(f, failed());
  await run(f, failed());
  const reports = f.server.requests.filter(r => r.name === 'report_health');
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].args, {status: 'usage_limit', reason: "This request would exceed your account's rate limit. Please try again later.", provider: 'anthropic'});
  const told = f.server.posts.filter((p: any) => p.name === 'message_principal' && /out of model usage/.test(p.args.markdown_body));
  assert.equal(told.length, 1);
});
test('H3 the same status is reported again after 10 minutes, told again after an hour', async t => {
  const f = await fixture(t); await f.poll();
  await run(f, failed());
  await f.clock.tick(11 * 60_000); await run(f, failed());
  assert.equal(f.server.count('report_health'), 2);
  assert.equal(f.server.posts.filter((p: any) => /out of model usage/.test(p.args.markdown_body ?? '')).length, 1);
  await f.clock.tick(60 * 60_000); await run(f, failed());
  assert.equal(f.server.posts.filter((p: any) => /out of model usage/.test(p.args.markdown_body ?? '')).length, 2);
});
test('H4 the next good model call reports ok once; good calls without a problem report nothing', async t => {
  const f = await fixture(t); await f.poll();
  await run(f, good);
  assert.equal(f.server.count('report_health'), 0);
  await run(f, failed());
  await run(f, good);
  await run(f, good);
  const statuses = f.server.requests.filter(r => r.name === 'report_health').map(r => r.args.status);
  assert.deepEqual(statuses, ['usage_limit', 'ok']);
});
test('H5 aborted turns and non-assistant messages are ignored', async t => {
  const f = await fixture(t); await f.poll();
  await run(f, {...failed(), stopReason: 'aborted'}, {role: 'user', content: 'hi'});
  assert.equal(f.server.count('report_health'), 0);
});
test('H6 a server without report_health still tells the principal and keeps listening', async t => {
  const f = await fixture(t); await f.poll();
  f.server.script('report_health', {result: {isError: true, content: [{type: 'text', text: 'Unknown tool'}]}});
  await run(f, failed());
  await until(() => f.server.posts.some((p: any) => /out of model usage/.test(p.args.markdown_body ?? '')));
  assert.equal(f.listener.status, 'listening');
});
test('H7 an error that a retry gets past is neither reported nor told', async t => {
  const f = await fixture(t); await f.poll();
  f.listener.modelResult(failed(OVERLOADED)); await settle(f);
  f.listener.modelResult(failed(OVERLOADED)); await settle(f);
  await run(f, good);
  assert.deepEqual(reports(f), []); assert.deepEqual(notes(f), []);
});
test('H8 retries that all fail give one report and one note, with the last error', async t => {
  const f = await fixture(t); await f.poll();
  await run(f, failed(OVERLOADED), failed(OVERLOADED), failed());
  assert.deepEqual(reports(f).map((r: any) => r.status), ['usage_limit']);
  assert.equal(notes(f).length, 1); assert.match(notes(f)[0], /out of model usage/);
  f.listener.settled(); await settle(f);
  assert.equal(reports(f).length, 1);
});
test('H9 interrupting the retries drops the error, during a call or between two', async t => {
  const f = await fixture(t); await f.poll();
  await run(f, failed(), {...good, stopReason: 'aborted'});
  f.listener.modelResult(failed()); f.listener.settled(true); await settle(f);
  await run(f);
  assert.deepEqual(reports(f), []); assert.deepEqual(notes(f), []);
});
test('H10 an error does not outlive its listener or session', async t => {
  const f = await fixture(t); await f.poll();
  f.listener.modelResult(failed()); await f.listener.stop(); await run(f);
  await f.listener.start(f.ctx, true); await run(f);
  f.listener.modelResult(failed()); await f.listener.start(f.ctx, true); await run(f);
  f.listener.modelResult(failed()); f.listener.clear(); await run(f);
  // Settled, but still queued when the listener restarts.
  let release!: () => void; void f.listener.healthMutex.run(() => new Promise<void>(resolve => { release = resolve; }));
  f.listener.modelResult(failed()); f.listener.settled(); await f.listener.start(f.ctx, true); release(); await settle(f);
  assert.equal(f.listener.status, 'listening');
  assert.deepEqual(reports(f), []); assert.deepEqual(notes(f), []);
});
test('H11 unanswered work nudged after a failed run fails again without a second note', async t => {
  const f = await fixture(t); f.server.enqueue('A'); await f.poll();
  for (let i = 0; i < 2; i++) { await f.clock.tick(1); f.listener.agentStart(); await f.clock.tick(1); await run(f, failed()); }
  assert.equal(f.work().length, 2); assert.equal(f.listener.batches.size, 0);
  assert.equal(reports(f).length, 1); assert.equal(notes(f).length, 1);
});
test('H12 through the Pi events: message_end waits for agent_settled', async t => {
  const f = await fixture(t); await f.listener.stop();
  const handlers = new Map<string, any>();
  const Type: any = {Object: (v: any) => v, String: () => ({}), Boolean: () => ({}), Array: () => ({}), Optional: (v: any) => v};
  const pi: any = {...f.pi, registerTool() {}, registerCommand() {}, on: (name: string, handler: any) => handlers.set(name, handler)};
  const listener = register(pi, Type, f.options); t.after(() => listener.stop());
  await handlers.get('session_start')({reason: 'startup'}, f.ctx); await listener.pollOnce(false);
  const emit = async (name: string, event: object) => { handlers.get(name)({type: name, ...event}); await settle({listener}); };
  await emit('message_end', {message: failed()}); await emit('message_end', {message: good}); await emit('agent_settled', {aborted: false});
  await emit('message_end', {message: failed()}); await emit('agent_settled', {aborted: true});
  await emit('message_end', {message: failed()}); assert.deepEqual(reports(f), []);
  await emit('agent_settled', {aborted: false});
  assert.equal(reports(f).length, 1); assert.equal(notes(f).length, 1);
});
