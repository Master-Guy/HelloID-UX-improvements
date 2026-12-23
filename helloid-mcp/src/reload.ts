// Reloading config.json while the server runs (the console command "reload"), and the other console
// commands. The running config object is changed in place, so everything that holds it sees the new
// settings. What cannot change while running (the listening address, Chrome) is reported. Nothing
// here prints a value of config.json: only names of settings and environments.

import { createInterface } from 'node:readline';
import type { Config } from './config.ts';
import { ConfigError, configWarnings, loadConfig } from './config.ts';
import { errorMessage, type Logger } from './log.ts';
import { canonicalJson } from './safety.ts';
import type { AppContext } from './tools/context.ts';

const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/** Puts a validated new config in place of the running one; returns what changed, for the console. */
export function applyConfig(context: AppContext, fresh: Config): string[] {
  const old = context.config;
  const lines: string[] = [];
  const restart: string[] = [];
  if (!same(old.server, fresh.server)) restart.push('server');
  if (old.chrome.executablePath !== fresh.chrome.executablePath || old.chrome.profileDir !== fresh.chrome.profileDir) restart.push('chrome.executablePath / chrome.profileDir');
  if (old.auth.bearerToken !== fresh.auth.bearerToken) lines.push('auth.bearerToken changed: register the server again in Claude Code with the new token.');

  for (const name of Object.keys(old.environments)) {
    const before = old.environments[name]!;
    const after = fresh.environments[name];
    if (!after) {
      context.sessions.remove(name);
      context.forgetClient(name);
      lines.push(`environment '${name}' removed (its login is forgotten).`);
    } else if (before.baseUrl !== after.baseUrl) {
      context.sessions.remove(name);
      context.forgetClient(name);
      lines.push(`environment '${name}': baseUrl changed (its login is forgotten).`);
    } else if (!same(before, after)) {
      // (the session stays; the client is made again with the new settings)
      context.forgetClient(name);
      const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => !same((before as Record<string, unknown>)[key], (after as Record<string, unknown>)[key]));
      lines.push(`environment '${name}': ${keys.join(', ')} changed.`);
    }
  }
  for (const name of Object.keys(fresh.environments)) if (!old.environments[name]) lines.push(`environment '${name}' added.`);
  for (const key of ['audit', 'console', 'safety'] as const) if (!same(old[key], fresh[key])) lines.push(`${key} changed.`);

  // In place: what holds the config object sees the new one (the address and Chrome stay as they are)
  const { server: _server, ...rest } = fresh;
  const chrome = { ...fresh.chrome, executablePath: old.chrome.executablePath, profileDir: old.chrome.profileDir };
  Object.assign(old, rest, { chrome });
  context.audit.reconfigure?.(old);
  if (restart.length) lines.push(`not changed until a restart: ${restart.join(', ')}.`);
  return lines.length ? lines : ['nothing changed.'];
}

/** Reads config.json again: in place when valid; otherwise nothing changes. */
export function reloadConfig(context: AppContext, path?: string): string[] {
  let fresh: Config;
  try {
    fresh = loadConfig(path);
  } catch (error) {
    return [`config.json NOT reloaded, nothing changed: ${error instanceof ConfigError ? error.message : errorMessage(error)}`];
  }
  return [...applyConfig(context, fresh), ...configWarnings(fresh).map((line) => `WARNING ${line}`)].map((line) => `reload: ${line}`);
}

/** What the server has: per environment its mode and whether it is logged in. */
export function statusLines(context: AppContext, mcpSessions: number): string[] {
  const { config } = context;
  return [
    `${mcpSessions} MCP session(s) open; safety.readOnly ${config.safety.readOnly}.`,
    ...Object.entries(config.environments).map(([name, environment]) => {
      const session = context.sessions.peek(name);
      const login = session?.loggedIn ? 'logged in' : 'not logged in';
      return `${name}: mode ${environment.mode}, ${login}${environment.api ? ', public API key set' : ''}.`;
    }),
  ];
}

const HELP = ['Commands: reload (read config.json again), status (environments and sessions), help.'];

/** Reads commands typed in the server's console. */
export function listenToConsole(context: AppContext, logger: Logger, mcpSessions: () => number, input: NodeJS.ReadableStream = process.stdin): () => void {
  const lines = createInterface({ input, terminal: false });
  lines.on('line', (text) => {
    const command = text.trim().toLowerCase();
    if (!command) return;
    const answer = command === 'reload' ? reloadConfig(context) : command === 'status' ? statusLines(context, mcpSessions()) : command === 'help' ? HELP : [`Unknown command '${command}'. ${HELP[0]}`];
    for (const line of answer) logger.info(line);
  });
  return () => lines.close();
}
