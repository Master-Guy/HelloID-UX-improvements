// Shared machinery for every tool: environment lookup, mode checks, an audit line for every call,
// errors as tool results (isError) and structured output. A tool is a ToolDefinition; register()
// turns it into an MCP tool.

import { callEnded, callStarted, dropLists } from './list-cache.ts';
import { clearSearchCache } from './search-cache.ts';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ServerNotification, ServerRequest, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { z } from 'zod';
import type { AuditChange, AuditResult } from '../audit.ts';
import type { Area, EnvironmentConfig } from '../config.ts';
import { type HelloIdClient, redactTokens, type RequestTrace } from '../helloid/client.ts';
import { Exporter, GatewayReader } from '../helloid/exports.ts';
import type { EnvironmentSession } from '../helloid/session.ts';
import { errorMessage } from '../log.ts';
import { type Access, RefusedError, requireAccess, requireArea } from '../safety.ts';
import type { AppContext } from './context.ts';

/** The environment a call is for, resolved from its `environment` argument. */
export interface ResolvedEnvironment {
  name: string;
  config: EnvironmentConfig;
  session: EnvironmentSession;
  client: HelloIdClient;
}

export interface ToolCall<Args, WithEnvironment extends boolean> {
  args: Args;
  environment: WithEnvironment extends true ? ResolvedEnvironment : undefined;
  /** The caller's MCP session. */
  sessionId: string | undefined;
  /** Aborted when the caller cancels the request. */
  signal: AbortSignal;
  /** Sends a progress notification when the caller asked for them (keeps long calls alive). */
  progress(progress: number, message?: string): Promise<void>;
  /** Adds before/after pairs to this call's audit line (apply and delete tools). */
  recordChanges(changes: AuditChange[]): void;
}

export interface ToolOutcome<Out> {
  /** A short text for `content`. */
  summary: string;
  /** For tools with an output schema: the structured result. */
  structured?: Out;
  /** More content after the summary (e.g. a resource link). */
  content?: CallToolResult['content'];
  /** The answer is only given when its audit line is written (unmasked secrets); otherwise the call is refused. */
  strictAudit?: boolean;
}

type Shape = z.ZodRawShape;
type Infer<S extends Shape> = z.infer<z.ZodObject<S>>;

export interface ToolDefinition<In extends Shape = Shape, Out extends Shape = Shape, WithEnvironment extends boolean = boolean> {
  /** helloid_<verb>_<thing> */
  name: string;
  title: string;
  /** What the tool does, what it changes, and which setting allows it. */
  description: string;
  /** What the environment's settings must allow (see safety.ts). */
  access: Access;
  /**
   * A Service Automation tool (it needs no login and no gateway): its area, whose read flag is
   * checked; "argument": the area is the argument `area`; "plan": the tool checks the area of its plan.
   */
  area?: Area | 'argument' | 'plan';
  /** Whether the tool takes `environment` (added to the input schema by register()). */
  environment: WithEnvironment;
  input: In;
  output?: Out;
  annotations: Required<Pick<ToolAnnotations, 'readOnlyHint' | 'destructiveHint' | 'idempotentHint' | 'openWorldHint'>>;
  /** The arguments as the audit line has them, when not as given (e.g. file contents replaced by their size and hash). */
  auditArguments?(args: Record<string, unknown>): unknown;
  handler(call: ToolCall<Infer<In>, WithEnvironment>, context: AppContext): Promise<ToolOutcome<Infer<Out>>>;
}

/** Keeps the types of a tool definition (use it for every tool). */
export function defineTool<In extends Shape, Out extends Shape, WithEnvironment extends boolean>(
  definition: ToolDefinition<In, Out, WithEnvironment>,
): ToolDefinition<In, Out, WithEnvironment> {
  return definition;
}

/** A group of tools of one area (src/tools/<area>.ts exports one). */
export type ToolGroup = ReadonlyArray<ToolDefinition<any, any, any>>;

export const environmentArgument = z
  .string()
  .min(1)
  .describe('The name of the HelloID environment, as in config.json (helloid_list_environments lists them).');

// ---------------------------------------------------------------------------------------------
// Short answers: lists come in pages (offset, limit, default 100) with a total

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1000;

export const pagingInput = {
  offset: z.number().int().min(0).default(0).describe('The first row to return (0-based). Default 0.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .default(DEFAULT_LIMIT)
    .describe(`The number of rows to return. Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}.`),
};

/** The output fields of a page of rows. */
export function pageOutput<Item extends z.ZodType>(item: Item, describe: string) {
  return {
    total: z.number().describe('The number of rows in all'),
    offset: z.number(),
    limit: z.number(),
    items: z.array(item).describe(describe),
  };
}

export interface Page<T> {
  total: number;
  offset: number;
  limit: number;
  items: T[];
}

/** One page of rows. */
export function page<T>(rows: readonly T[], offset: number, limit: number): Page<T> {
  return { total: rows.length, offset, limit, items: rows.slice(offset, offset + limit) };
}

/** "rows 1-100 of 250" for a summary. */
export function pageText(result: { total: number; offset: number; items: unknown[] }, noun: string): string {
  if (result.total === 0) return `No ${noun}.`;
  if (result.items.length === 0) return `${result.total} ${noun}; none from offset ${result.offset}.`;
  const first = result.offset + 1;
  const last = result.offset + result.items.length;
  return first === 1 && last === result.total
    ? `${result.total} ${noun}.`
    : `${result.total} ${noun}; showing ${first}-${last} (use offset for more).`;
}

/** Annotations of the read tools: they change nothing in HelloID. */
export const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

/**
 * The collectors (the userscript's exports, ported) for a call's environment. memo: read each list
 * once during the call (for calls that read many items).
 */
export function exporterFor(call: ToolCall<unknown, true>, context: AppContext, memo = false): Exporter {
  return exporterForEnvironment(call.environment, context, call.signal, memo);
}

/** The collectors for any environment (tools that work on several environments). */
export function exporterForEnvironment(environment: ResolvedEnvironment, context: AppContext, signal: AbortSignal | undefined, memo = false, trace?: RequestTrace): Exporter {
  const { client, config } = environment;
  return new Exporter(new GatewayReader(client, { signal, memo, ...(trace ? { trace } : {}) }), {
    exportedFrom: config.baseUrl,
    exportedBy: context.exportedBy,
    now: context.now,
  });
}

/**
 * An environment for a tool that takes several (no `environment` argument): resolved, and checked
 * against what the tool needs there.
 */
export function environmentWithAccess(context: AppContext, name: string, access: Access): ResolvedEnvironment {
  const environment = resolveEnvironment(context, name);
  requireAccess(context.config, environment.name, environment.config, access);
  return environment;
}

/** The environments the server is logged in to, in the order of config.json. */
export function loggedInEnvironments(context: AppContext): string[] {
  return Object.keys(context.config.environments).filter((name) => context.sessions.peek(name)?.state === 'logged-in');
}

// Values of HelloID's answers in the types of the output schemas
export const str = (value: unknown): string | null =>
  value === null || value === undefined ? null : typeof value === 'string' ? value : String(value);
export const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
export const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);

/** An error result Claude can act on. */
export function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Resolves an environment name; throws with the known names when it is unknown. */
export function resolveEnvironment(context: AppContext, name: string): ResolvedEnvironment {
  const config = context.config.environments[name];
  if (!config) {
    const known = Object.keys(context.config.environments).join(', ');
    throw new UnknownEnvironmentError(`Unknown environment '${name}'. Known environments: ${known}.`);
  }
  const client = context.clientFor(name);
  return { name, config, session: client.session, client };
}

export class UnknownEnvironmentError extends Error {
  override name = 'UnknownEnvironmentError';
}

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** The console line of a tool call, as config.json console asks (its summary is that of the audit: never a secret). */
function logCall(context: AppContext, tool: ToolDefinition<any, any, any>, environment: string | null, result: AuditResult, summary: string, changes: AuditChange[], ms: number, size: number): void {
  // (an environment's own settings over the general ones)
  const own = environment !== null ? context.config.environments[environment]?.console : undefined;
  const wanted = { ...context.config.console, ...own };
  const writes = tool.annotations?.readOnlyHint === false;
  const show = result === 'refused' ? wanted.refusals : result === 'error' ? wanted.errors : writes ? wanted.changes : wanted.reads;
  if (!show) return;
  const short = (text: string, max: number) => {
    const line = redactTokens(text).replace(/\s+/g, ' ').trim();
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
  };
  const what = result === 'refused' ? 'REFUSED' : result === 'error' ? 'FAILED' : writes ? 'CHANGED' : tool.name.startsWith('helloid_plan_') ? 'PLAN' : 'read';
  // (the summary without a "Refused:" of its own; items that the summary does not name yet)
  const text = result === 'refused' ? summary.replace(/^Refused:\s*/, '') : summary;
  const unnamed = changes.map((c) => c.item).filter((item) => !text.includes(item));
  const items = unnamed.length ? ` ${short(`Items: ${unnamed.join('; ')}`, 500)}` : '';
  const line = `${what} ${tool.name}${environment ? ` (${environment})` : ''} ${(ms / 1000).toFixed(1)}s: ${short(text, 300)}${items} [${(size / 1000).toFixed(1)}k chars]`;
  if (result === 'ok') context.logger.info(line);
  else context.logger.warn(line);
}

/** While a HelloID request is open, a progress message this often (the caller's idle timeout counts from the last message). */
export const REQUEST_HEARTBEAT_MS = 10_000;

/**
 * The timing of the HelloID requests of one tool call: a console line per request (config console.requests,
 * also per environment) and progress messages to the caller, at the start and end of each request and
 * every REQUEST_HEARTBEAT_MS while one is open, so a slow HelloID answer does not look like silence.
 * `say` sends a progress message of its own (the apply tool: which item it runs). Never a secret: paths only.
 */
export function callTrace(
  context: AppContext,
  call: { progress(progress: number, message?: string): Promise<void>; environment?: { name: string } | undefined },
  tool: string,
  options: { heartbeatMs?: number; label?: string } = {},
): { trace: RequestTrace; say: (message: string) => void } {
  const environment = call.environment?.name ?? null;
  // (a tool of several environments names them itself in the console line)
  const shown = options.label ?? environment;
  const own = environment !== null ? context.config.environments[environment]?.console : undefined;
  const log = ({ ...context.config.console, ...own }).requests;
  const heartbeatMs = options.heartbeatMs ?? REQUEST_HEARTBEAT_MS;
  let counter = 0;
  const say = (message: string) => {
    counter += 1;
    void call.progress(counter, message).catch(() => {});
  };
  const trace: RequestTrace = (method, rawPath) => {
    const path = redactTokens(rawPath);
    const started = Date.now();
    say(`${method} ${path}`);
    const timer = setInterval(() => say(`still waiting for HelloID (${Math.round((Date.now() - started) / 1000)} s): ${method} ${path}`), heartbeatMs);
    timer.unref();
    return (outcome, prepareMs) => {
      clearInterval(timer);
      const ms = Date.now() - started;
      // (the session and token check before the request, when it took a noticeable time)
      const prepare = prepareMs >= 50 ? ` (${prepareMs} ms of it for the session and token)` : '';
      say(`${method} ${path}: ${outcome} in ${ms} ms${prepare}`);
      if (log) context.logger.info(`REQUEST ${tool}${shown ? ` (${shown})` : ''} ${method} ${path} -> ${outcome} ${ms} ms${prepare}`);
    };
  };
  return { trace, say };
}

/** Registers one tool on an MCP server, wrapped with the environment lookup, mode check and audit. */
export function register(server: McpServer, context: AppContext, tool: ToolDefinition<any, any, any>): void {
  const inputShape: Shape = tool.environment ? { environment: environmentArgument, ...tool.input } : tool.input;

  const run = async (args: Record<string, unknown>, extra: Extra): Promise<CallToolResult> => {
    const sessionId = extra.sessionId;
    const environmentName = tool.environment ? String(args.environment) : null;
    const changes: AuditChange[] = [];
    let result: AuditResult = 'ok';
    let summary: string;
    let response: CallToolResult;
    let strict = false;
    const started = Date.now();

    try {
      let environment: ResolvedEnvironment | undefined;
      if (tool.environment && environmentName !== null) {
        environment = resolveEnvironment(context, environmentName);
        requireAccess(context.config, environment.name, environment.config, tool.access);
        // With login.password: logged in by itself, when the session is missing or expired
        if (tool.access !== 'none') await environment.client.ensureSession();
        // The session and browser tools (access none) need no gateway; the others are Provisioning
        // tools. Not logged in: the tool itself says so, when it needs the session.
        if (tool.area) {
          const area = tool.area === 'argument' ? (args.area as Area) : tool.area;
          if (area !== 'plan') requireArea(environment.name, environment.config, area, 'read');
        } else if (tool.access !== 'none' && environment.session.loggedIn) await environment.client.ensureGateway();
      }
      const progressToken = extra._meta?.progressToken;
      const call: ToolCall<Record<string, unknown>, boolean> = {
        args,
        environment,
        sessionId,
        signal: extra.signal,
        progress: async (progress, message) => {
          if (progressToken === undefined) return;
          await extra
            .sendNotification({
              method: 'notifications/progress',
              params: { progressToken, progress, ...(message ? { message } : {}) },
            })
            .catch(() => {});
        },
        recordChanges: (more) => {
          changes.push(...more);
        },
      };
      // (also before a change that then fails halfway)
      const drop = () => {
        clearSearchCache();
        // (the kept list of the business rules is no longer right after a change; the entitlements stay)
        dropLists('|rules');
      };
      if (tool.annotations?.readOnlyHint === false) drop();
      const outcome = await tool.handler(call as never, context).finally(() => {
        if (tool.annotations?.readOnlyHint === false) drop();
      });
      summary = outcome.summary;
      strict = outcome.strictAudit === true;
      response = { content: [{ type: 'text', text: outcome.summary }, ...(outcome.content ?? [])] };
      if (tool.output) response.structuredContent = (outcome.structured ?? {}) as Record<string, unknown>;
    } catch (error) {
      summary = errorMessage(error);
      result = error instanceof RefusedError ? 'refused' : 'error';
      response = errorResult(summary);
    }

    logCall(context, tool, environmentName, result, summary, changes, Date.now() - started, JSON.stringify(response).length);
    const entry = {
      sessionId: sessionId ?? null,
      environment: environmentName,
      tool: tool.name,
      arguments: tool.auditArguments ? tool.auditArguments(args) : args,
      result,
      summary,
      ...(changes.length > 0 ? { changes } : {}),
    };
    try {
      await context.audit.write(entry, { strict });
    } catch (error) {
      // Fail closed: what may only be shown when it is in the audit log is not shown
      context.logger.error(`${tool.name}: the audit line could not be written: ${errorMessage(error)}`);
      return errorResult('Refused: the audit log could not be written, so this answer (it has unmasked secrets) is not given. Check audit.dir in config.json.');
    }
    return response;
  };
  // (the cache's idle warm-up waits for the calls to end)
  const callback = async (args: Record<string, unknown>, extra: Extra): Promise<CallToolResult> => {
    callStarted(context.now());
    try {
      return await run(args, extra);
    } finally {
      callEnded(context.now());
    }
  };

  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: inputShape,
      ...(tool.output ? { outputSchema: tool.output } : {}),
      annotations: { title: tool.title, ...tool.annotations },
    },
    callback as never,
  );
}

/** Whether an edit path matches one of the patterns (* matches anything); every path without patterns. */
export function pathMatcher(patterns: string[] | undefined): (path: string) => boolean {
  const filters = patterns?.map((f) => new RegExp(`^${f.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i'));
  return (path) => !filters || filters.some((f) => f.test(path));
}
