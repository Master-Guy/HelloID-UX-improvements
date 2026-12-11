// What every tool can use: the config, the sessions, the browser, the safety machinery and the
// audit log. One AppContext per server process; every MCP session shares it.

import type { AuditWriter } from '../audit.ts';
import type { Config } from '../config.ts';
import type { BrowserService } from '../helloid/browser.ts';
import { type FetchLike, HelloIdClient } from '../helloid/client.ts';
import type { ExportStore } from '../helloid/exports.ts';
import type { SessionStore } from '../helloid/session.ts';
import type { Logger } from '../log.ts';
import type { EnvironmentLocks, PlanStore } from '../safety.ts';
import type { ApiOptions } from '../serviceautomation/api.ts';

export interface AppContext {
  config: Config;
  sessions: SessionStore;
  browser: BrowserService;
  plans: PlanStore;
  locks: EnvironmentLocks;
  audit: AuditWriter;
  logger: Logger;
  /** Exports kept in memory for reading as an MCP resource (helloid_export_everything). */
  exports: ExportStore;
  /** Who made an export file ("helloid-mcp <version>"). */
  exportedBy: string;
  /** Time between polls while waiting for an evaluation run. */
  evaluationPollMs: number;
  now: () => number;
  /** How the public API is called (tests pass a fetch). */
  api: ApiOptions;
  /** The client of an environment (a known name), sharing its in-memory session. */
  clientFor(environment: string): HelloIdClient;
  /** The client of an environment is made again on its next use (after a reload of config.json). */
  forgetClient(environment: string): void;
}

/** A clientFor() for a config and session store. */
export function makeClientFactory(
  config: Config,
  sessions: SessionStore,
  options: { fetch?: FetchLike; now?: () => number; relogin?: (environment: string) => Promise<unknown> } = {},
): ClientFactory {
  // One client per environment, so concurrent calls share one token renewal
  const clients = new Map<string, HelloIdClient>();
  const factory = (environment: string) => {
    let client = clients.get(environment);
    if (!client) {
      const environmentConfig = config.environments[environment];
      if (!environmentConfig) throw new Error(`Unknown environment '${environment}'.`);
      const { relogin, ...rest } = options;
      client = new HelloIdClient(environment, environmentConfig, sessions.get(environment, environmentConfig.baseUrl), {
        ...rest,
        // (login.password: an expired or missing session is logged in again by itself)
        relogin: relogin && (() => relogin(environment)),
      });
      clients.set(environment, client);
    }
    return client;
  };
  return Object.assign(factory, { forget: (environment: string) => void clients.delete(environment) });
}

export type ClientFactory = ((environment: string) => HelloIdClient) & { forget(environment: string): void };
