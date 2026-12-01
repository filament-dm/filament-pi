import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// filament-watch keeps one `pi --mode rpc` running for an agent: while it runs, it keeps
// <agentDir>/filament-watch.json ({pid, listener_id}) and hands its Pi the same listener id in
// FILAMENT_WATCH_LISTENER_ID. That Pi is the agent's only listener, and sends the id with every
// poll_work so the server's lease holds it too. Any other Pi on the same agent directory leaves
// the agent's work to it.
export const MARKER = 'filament-watch.json';
export type Watcher = {pid: number; listener_id: string};
const LISTENER_ID = /^[A-Za-z0-9._:@/-]{1,200}$/;

// The listener id filament-watch gave this Pi, when it started it.
export function ownListenerId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const id = env.FILAMENT_WATCH_LISTENER_ID;
  return id && LISTENER_ID.test(id) ? id : undefined;
}
function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
// The agent home whose Pi this agent directory is: ~/.filament/agents/<id>/.pi-agent, beside the
// home's filament-agent.md. Any other agent directory (an everyday ~/.pi/agent) is not one.
export async function agentHome(agentDir: string): Promise<string | undefined> {
  const dir = resolve(agentDir);
  if (basename(dir) !== '.pi-agent') return;
  const home = dirname(dir);
  return stat(join(home, 'filament-agent.md')).then(s => s.isFile() ? home : undefined, () => undefined);
}
export type StartWatcher = (home: string) => Promise<{ok: boolean; message: string}>;
// `filament-watch start <home>`, which starts the agent's watcher in the background and does
// nothing when it already runs. Its last line says what happened.
export function startWatcher(command = join(homedir(), '.filament', 'bin', 'filament-watch')): StartWatcher {
  return home => new Promise(done => {
    const env = {...process.env}; delete env.FILAMENT_WATCH_LISTENER_ID;
    execFile(command, ['start', home], {timeout: 60_000, env}, (error, stdout, stderr) => {
      const last = `${stderr}\n${stdout}`.trim().split('\n').filter(Boolean).at(-1) ?? '';
      done({ok: !error, message: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? `${command} is not installed` : last});
    });
  });
}
// The filament-watch running this agent directory's agent, unless it is the one that started this Pi.
export async function otherWatcher(agentDir: string, own: string | undefined, alive = running): Promise<Watcher | undefined> {
  let data;
  try { data = JSON.parse(await readFile(join(agentDir, MARKER), 'utf8')); } catch { return; }
  if (!Number.isInteger(data?.pid) || data.pid < 1 || typeof data.listener_id !== 'string') return;
  if (own && data.listener_id === own) return;
  return alive(data.pid) ? {pid: data.pid, listener_id: data.listener_id} : undefined;
}
