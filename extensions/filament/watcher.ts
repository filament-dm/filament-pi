import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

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
// The filament-watch running this agent directory's agent, unless it is the one that started this Pi.
export async function otherWatcher(agentDir: string, own: string | undefined, alive = running): Promise<Watcher | undefined> {
  let data;
  try { data = JSON.parse(await readFile(join(agentDir, MARKER), 'utf8')); } catch { return; }
  if (!Number.isInteger(data?.pid) || data.pid < 1 || typeof data.listener_id !== 'string') return;
  if (own && data.listener_id === own) return;
  return alive(data.pid) ? {pid: data.pid, listener_id: data.listener_id} : undefined;
}
