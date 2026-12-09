import test from 'node:test';
import assert from 'node:assert/strict';
import { healthOf, reasonOf } from '../extensions/filament/health.ts';
import { fixture, until } from './helpers.ts';
import { flush } from './fake-filament.ts';

const RATE = '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."},"request_id":"req_1"}';
const failed = (errorMessage = RATE) => ({role: 'assistant', content: [], provider: 'anthropic', stopReason: 'error', errorMessage});
const good = {role: 'assistant', content: [{type: 'text', text: 'hi'}], provider: 'anthropic', stopReason: 'stop'};
async function settle(f: any) { await f.listener.healthMutex.run(async () => {}); await flush(); }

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
  f.listener.modelResult(failed()); await settle(f);
  f.listener.modelResult(failed()); await settle(f);
  const reports = f.server.requests.filter(r => r.name === 'report_health');
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].args, {status: 'usage_limit', reason: "This request would exceed your account's rate limit. Please try again later.", provider: 'anthropic'});
  const told = f.server.posts.filter((p: any) => p.name === 'message_principal' && /out of model usage/.test(p.args.markdown_body));
  assert.equal(told.length, 1);
});
test('H3 the same status is reported again after 10 minutes, told again after an hour', async t => {
  const f = await fixture(t); await f.poll();
  f.listener.modelResult(failed()); await settle(f);
  await f.clock.tick(11 * 60_000); f.listener.modelResult(failed()); await settle(f);
  assert.equal(f.server.count('report_health'), 2);
  assert.equal(f.server.posts.filter((p: any) => /out of model usage/.test(p.args.markdown_body ?? '')).length, 1);
  await f.clock.tick(60 * 60_000); f.listener.modelResult(failed()); await settle(f);
  assert.equal(f.server.posts.filter((p: any) => /out of model usage/.test(p.args.markdown_body ?? '')).length, 2);
});
test('H4 the next good model call reports ok once; good calls without a problem report nothing', async t => {
  const f = await fixture(t); await f.poll();
  f.listener.modelResult(good); await settle(f);
  assert.equal(f.server.count('report_health'), 0);
  f.listener.modelResult(failed()); await settle(f);
  f.listener.modelResult(good); await settle(f);
  f.listener.modelResult(good); await settle(f);
  const statuses = f.server.requests.filter(r => r.name === 'report_health').map(r => r.args.status);
  assert.deepEqual(statuses, ['usage_limit', 'ok']);
});
test('H5 aborted turns and non-assistant messages are ignored', async t => {
  const f = await fixture(t); await f.poll();
  f.listener.modelResult({...failed(), stopReason: 'aborted'});
  f.listener.modelResult({role: 'user', content: 'hi'}); await settle(f);
  assert.equal(f.server.count('report_health'), 0);
});
test('H6 a server without report_health still tells the principal and keeps listening', async t => {
  const f = await fixture(t); await f.poll();
  f.server.script('report_health', {result: {isError: true, content: [{type: 'text', text: 'Unknown tool'}]}});
  f.listener.modelResult(failed()); await settle(f);
  await until(() => f.server.posts.some((p: any) => /out of model usage/.test(p.args.markdown_body ?? '')));
  assert.equal(f.listener.status, 'listening');
});
