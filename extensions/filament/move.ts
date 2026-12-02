import { access, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { startWatcher } from './watcher.ts';
import type { StartWatcher } from './watcher.ts';

// An older Pi guide made the owner's everyday Pi the agent: the `filament` server, its sign-in and
// the package's state all in ~/.pi/agent. On its next start that agent moves into a home of its
// own, ~/.filament/agents/<id>/, under filament-watch, as the guide's "Moving an older setup"
// does by hand: same server, same sign-in and same state, so it stays the same agent. This Pi keeps
// the `filament` server and its tools, and a pause in its state says where the agent went.
export const MOVED = 'moved to filament-watch';
const PACKAGE = 'git:github.com/filament-dm/filament-pi';
const WATCH_URL = 'https://filament.dm/agents/filament-watch';
const KEPT_SETTINGS = ['defaultProvider', 'defaultModel', 'defaultThinkingLevel'];

// home: moved, and its watcher started. stay: it stays this Pi's, quietly when there is nothing to
// move. released: the listener lock was given up for the move, which was then taken back.
export type MoveResult = {home: string} | {stay: string; quiet?: boolean; released?: boolean};
export type Mover = (agentDir: string, release: () => Promise<void>) => Promise<MoveResult>;
export type MoverOptions = {agentsDir?: string; watch?: string; fetch?: typeof fetch; start?: StartWatcher};

const json = (file: string) => readFile(file, 'utf8').then(JSON.parse, () => undefined);
const exists = (file: string) => access(file).then(() => true, () => false);

// A watcher that runs a Pi agent from its home: the canonical copy, else the published one,
// fetched to where the canonical copy goes (as the Claude Code hook does).
async function ensureWatcher(watch: string, get: typeof fetch): Promise<boolean> {
  const runsPiHomes = (text: string) => text.startsWith('#!/usr/bin/env bash\n') && /^WATCH_VERSION="/m.test(text) &&
    text.includes('pi_project_files');
  if (runsPiHomes(await readFile(watch, 'utf8').catch(() => ''))) return true;
  try {
    const response = await get(WATCH_URL, {signal: AbortSignal.timeout(30_000)});
    const text = response.ok ? await response.text() : '';
    if (!runsPiHomes(text)) return false;
    await mkdir(dirname(watch), {recursive: true});
    const temp = `${watch}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temp, text, {mode: 0o755}); await rename(temp, watch);
    return true;
  } catch { return false; }
}

// A new home under agentsDir, named by an id of 8 letters and digits no agent uses yet.
async function newHome(agentsDir: string): Promise<{id: string; home: string}> {
  await mkdir(agentsDir, {recursive: true});
  for (let tries = 0; tries < 20; tries++) {
    const id = [...randomBytes(8)].map(b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
    if (await exists(join(agentsDir, `${id}.md`))) continue;
    try { await mkdir(join(agentsDir, id)); return {id, home: join(agentsDir, id)}; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  }
  throw new Error('no free agent id');
}

export function mover({agentsDir = join(homedir(), '.filament', 'agents'), watch = join(homedir(), '.filament', 'bin', 'filament-watch'),
  fetch: get = fetch, start = startWatcher(watch)}: MoverOptions = {}): Mover {
  return async (agentDir, release) => {
    const state = join(agentDir, 'filament');
    // An agent once it has said hello; a Pi only signed in has nothing to move yet.
    const hello = await json(join(state, 'hello.json'));
    if (typeof hello?.agent_user_id !== 'string') return {stay: 'not an agent yet', quiet: true};
    const server = (await json(join(agentDir, 'mcp.json')))?.mcpServers?.filament;
    if (typeof server?.url !== 'string') return {stay: 'no filament server', quiet: true};
    const auth: Record<string, unknown> = (await json(join(agentDir, 'mcp-auth.json'))) ?? {};
    const signIn = Object.fromEntries(Object.entries(auth).filter(([key]) => key.startsWith('mcp__filament|') || key === server.url));
    if (!Object.keys(signIn).length && !server.headers?.Authorization) return {stay: 'not signed in', quiet: true};
    if (!await ensureWatcher(watch, get)) return {stay: `no filament-watch that runs a Pi agent from its home at ${watch}`};
    const {id, home} = await newHome(agentsDir);
    const pi = join(home, '.pi-agent');
    try {
      await mkdir(pi, {mode: 0o700});
      await writeFile(join(pi, '.gitignore'), '*\n');
      // The owner's model sign-in and model list, shared by link, never copied.
      for (const file of ['auth.json', 'models.json']) if (await exists(join(agentDir, file))) await symlink(join(agentDir, file), join(pi, file));
      const owner = (await json(join(agentDir, 'settings.json'))) ?? {};
      const settings: Record<string, unknown> = Object.fromEntries(KEPT_SETTINGS.filter(k => k in owner).map(k => [k, owner[k]]));
      const ours = (Array.isArray(owner.packages) ? owner.packages : []).filter((p: unknown) => JSON.stringify(p).includes('filament-pi'));
      settings.packages = ours.length ? ours : [PACKAGE];
      await writeFile(join(pi, 'settings.json'), JSON.stringify(settings, null, 2));
      await writeFile(join(pi, 'mcp.json'), JSON.stringify({mcpServers: {filament: server}}, null, 2), {mode: 0o600});
      if (Object.keys(signIn).length) await writeFile(join(pi, 'mcp-auth.json'), JSON.stringify(signIn, null, 2), {mode: 0o600});
      const name = (typeof hello.display_name === 'string' && hello.display_name.replace(/\s+/g, ' ').trim()) || 'Pi agent';
      await writeFile(join(home, 'filament-watch.conf'), `engine=pi\nagent=${id}\nserver=filament\ndir=${home}\n`);
      await writeFile(join(home, 'filament-agent.md'),
        `---\nid: ${id}\nserver: filament\nengine: pi\ndir: ${home}\nuser_id: ${hello.agent_user_id}\n---\n# ${name}\n`);
    } catch (e) {
      await rm(home, {recursive: true, force: true});
      return {stay: `couldn't make its home (${(e as Error).message})`};
    }
    // Its state (replies sent, its hello) goes with it, and this Pi keeps a pause saying where.
    await release();
    try { await rename(state, join(pi, 'filament')); }
    catch (e) {
      await rm(home, {recursive: true, force: true});
      return {stay: `couldn't move its state (${(e as Error).message})`, released: true};
    }
    await mkdir(state, {mode: 0o700});
    await writeFile(join(state, 'paused.json'), JSON.stringify({reason: MOVED, at: Date.now(), home}), {mode: 0o600});
    const started = await start(home);
    if (started.ok) return {home};
    // Nothing would answer it there: it all comes back, and this Pi goes on listening.
    await rm(state, {recursive: true, force: true});
    await rename(join(pi, 'filament'), state);
    await rm(home, {recursive: true, force: true});
    return {stay: `filament-watch didn't start (${started.message})`, released: true};
  };
}
