import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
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
// A frontmatter value from an agent file, without surrounding quotes.
function field(text: string, key: string): string | undefined {
  const front = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  const line = front.split('\n').find(l => l.startsWith(`${key}:`));
  return line?.slice(key.length + 1).trim().replace(/^(["'])(.*)\1$/, '$2') || undefined;
}
const real = (path: string) => realpath(path).catch(() => resolve(path));
// The home of the Pi agent that works in this folder: the folder itself when it holds an agent
// file, else the home under agentsDir whose agent file's dir: is this folder. Only a Pi agent's
// (engine: pi): a Claude Code or Codex agent's folder is not this Pi's to hand over.
export async function homeFor(cwd: string, agentsDir = join(homedir(), '.filament', 'agents')): Promise<string | undefined> {
  const here = await real(cwd);
  const isPi = async (home: string) => {
    const text = await readFile(join(home, 'filament-agent.md'), 'utf8').catch(() => '');
    return field(text, 'engine') === 'pi' ? text : undefined;
  };
  if (await isPi(here)) return resolve(cwd);
  let ids: string[] = [];
  try { ids = await readdir(agentsDir); } catch { return; }
  for (const id of ids) {
    const home = join(agentsDir, id), text = await isPi(home);
    const dir = text && field(text, 'dir');
    if (dir && await real(dir) === here) return home;
  }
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
