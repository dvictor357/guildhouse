// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import {
  ChatgptDirectAdapter,
  chatgptAuth,
  chatgptCredentialsPath,
  CHATGPT_ISSUER,
  CHATGPT_USAGE_URL,
  CodexAppServerAdapter,
  credentialStore,
  liveAllowed,
  LEGACY_LIVE_ENV,
  LocalModelAdapter,
  localOptionsFromEnv,
  MockAdapter,
  type AccountStatus,
  type ChatgptAuth,
  type CodexAdapterOptions,
} from "@covenant-hq/adapters";
import { Broker } from "@covenant-hq/approvals";
import { openDb, Store, systemClock, type Clock } from "@covenant-hq/db";
import { answerBudgetModeFromEnv, compactionConfigFromEnv, effortModeFromEnv, resolveOutputPlan, resolveTierModels, tierRoutingWarning, type AnswerBudgetMode, type EffortMode, type OutputPlan } from "@covenant-hq/router";
import type { ModelTier } from "@covenant-hq/core";
import { join } from "node:path";
import { createApp, type LiveControl, type OutputModes } from "./app.js";
import { Orchestrator, type OrchestratorOptions } from "./orchestrator.js";
import { randomBytes } from "node:crypto";
import { defaultAllowedHosts } from "./security.js";
import { resolveDataDir } from "./workspace.js";

export const TRANSPORTS = ["chatgpt-direct", "codex", "local"] as const;
export type Transport = (typeof TRANSPORTS)[number];

/** Adapter id of each transport (what runs, usage and overhead are recorded under). */
export const TRANSPORT_ADAPTER: Record<Transport, string> = { "chatgpt-direct": "chatgpt-direct", codex: "codex-app-server", local: "local" };

/**
 * The model per tier a live adapter will run, as live mode and `live:check` both see it. A pinned local model runs every
 * tier. An unpinned local adapter has no default model, so a catalog it cannot read, or a tier left without a model,
 * is an error instead of a switch-on that fails on the first run. Other transports keep their default on a null tier.
 */
export async function liveTierModels(a: { modelCatalog(): Promise<Array<{ id: string; displayName?: string; isDefault?: boolean; hidden?: boolean }>>; tierModels: Record<ModelTier, string | null> }, env: Record<string, string | undefined>): Promise<Record<ModelTier, string | null>> {
  if (!(a instanceof LocalModelAdapter)) return resolveTierModels(env, await a.modelCatalog().catch(() => []));
  if (a.pinnedModel) return { light: a.pinnedModel, standard: a.pinnedModel, strong: a.pinnedModel };
  let catalog;
  try {
    catalog = await a.modelCatalog();
  } catch {
    throw new Error("the local model server's model list could not be read, so no model can be chosen. Check the server, or pin one with GUILDHOUSE_LOCAL_MODEL");
  }
  // Before the overrides: COVENANT_HQ_TIER_* can name a model for every tier, but not one the server actually serves.
  if (!catalog.length) throw new Error("the local model server lists no models, so none can be chosen. Serve one, or pin one with GUILDHOUSE_LOCAL_MODEL");
  const tiers = resolveTierModels(env, catalog);
  const missing = (["light", "standard", "strong"] as const).filter((t) => !tiers[t]);
  if (missing.length) throw new Error(`no local model for tier ${missing.join(", ")}: serve a model or pin one with GUILDHOUSE_LOCAL_MODEL`);
  return tiers;
}

/** COVENANT_HQ_TRANSPORT=codex|chatgpt-direct|local (default chatgpt-direct). */
export function transportFromEnv(env: Record<string, string | undefined> = process.env): Transport {
  const v = (env.COVENANT_HQ_TRANSPORT ?? "").trim();
  if (!v) return "chatgpt-direct";
  if (!(TRANSPORTS as readonly string[]).includes(v)) throw new Error(`Unknown COVENANT_HQ_TRANSPORT "${v}". Use one of: ${TRANSPORTS.join(", ")}.`);
  return v as Transport;
}

export interface RuntimeOptions {
  dataDir?: string;
  /** ":memory:" for tests; default $DATA_DIR/covenant-hq.sqlite */
  dbFile?: string;
  clock?: Clock;
  mockStepMs?: number;
  seed?: number;
  /** Local UI token. main.ts generates one per start and stores it (0600); default: random, in memory only. */
  uiToken?: string;
  /** Allowed Host header values; default 127.0.0.1/localhost on COVENANT_HQ_PORT and COVENANT_HQ_WEB_PORT. */
  allowedHosts?: string[];
  orchestrator?: Partial<Omit<OrchestratorOptions, "store" | "adapter" | "dataDir">>;
  env?: Record<string, string | undefined>;
  /** Server startup never dispatches mock work. Local is automatic; cloud still needs owner activation. */
  requireLive?: boolean;
  /** Live transport; default from COVENANT_HQ_TRANSPORT (chatgpt-direct). */
  transport?: Transport;
  /** Options for the live Codex adapter (tests inject the fake app-server `spawn`). */
  codex?: Omit<CodexAdapterOptions, "env">;
  /** chatgpt-direct: tests and `--fake` inject the in-process fake (fetch + issuer + API base). */
  chatgpt?: { fetch?: typeof fetch; issuer?: string; apiBase?: string; turnTimeoutMs?: number; promptCacheKey?: boolean };
  /** local: tests inject the in-process fake server's fetch. Base URL and model still come from the environment. */
  local?: { fetch?: typeof fetch };
  /** Fetch for GitHub persona pack downloads; tests inject a fake. */
  catalogFetch?: typeof fetch;
  /** Fetch for the webhook executor; tests inject a fake or a spy. */
  webhookFetch?: typeof fetch;
  /** Diagnostics (header names, prompt_cache_key fallback). Never receives tokens. */
  log?: (line: string) => void;
}

/**
 * Wires store, adapters, orchestrator, and HTTP app. Embedded runtimes can run mock work; the normal server
 * leaves quests queued until its selected model is ready. Cloud still requires explicit owner activation.
 */
export function createRuntime(opts: RuntimeOptions = {}) {
  const env = opts.env ?? process.env;
  const dataDir = opts.dataDir ?? resolveDataDir(env);
  const transport = opts.transport ?? transportFromEnv(env);
  const db = openDb(opts.dbFile ?? join(dataDir, "covenant-hq.sqlite"));
  const clock = opts.clock ?? systemClock;
  const store = new Store(db, clock);
  const log = opts.log ?? ((l: string) => console.log(`[covenant-hq] ${l}`));
  const adapter = new MockAdapter({ seed: opts.seed ?? 1, stepDelayMs: opts.mockStepMs ?? 0, now: () => clock.now(), initial: store.latestLimitSnapshots("mock").map((s) => ({ window: s.window, usedPct: s.usedPct, resetsAt: s.resetsAt, source: "estimated" as const })) });
  // Batching is on for mock, off for live (PLAN M2 B.3).
  const broker = new Broker({ dataDir, env, ...(opts.webhookFetch ? { fetch: opts.webhookFetch } : {}) });

  const injected = transport === "codex" ? Boolean(opts.codex?.spawn) : transport === "local" ? Boolean(opts.local?.fetch) : Boolean(opts.chatgpt?.fetch);
  const allowed = liveAllowed(env) || injected;
  const requireLive = opts.requireLive ?? false;
  const automaticLocal = requireLive && allowed && transport === "local";

  // Sign in with ChatGPT. Constructing it makes no request; sign-in itself is gated on `allowed`.
  const auth: ChatgptAuth = chatgptAuth({
    store: credentialStore(chatgptCredentialsPath(dataDir)),
    issuer: () => opts.chatgpt?.issuer ?? env.COVENANT_HQ_CHATGPT_AUTH_ISSUER ?? CHATGPT_ISSUER,
    ...(opts.chatgpt?.fetch ? { fetch: opts.chatgpt.fetch } : {}),
  });

  type LiveAdapter = CodexAppServerAdapter | ChatgptDirectAdapter | LocalModelAdapter;
  let live: LiveAdapter | null = null;
  const getLive = (): LiveAdapter => {
    if (!live) {
      const a: LiveAdapter =
        transport === "codex"
          ? new CodexAppServerAdapter({ ...opts.codex, env })
          : transport === "local"
            ? new LocalModelAdapter({ ...localOptionsFromEnv(env), ...(opts.local?.fetch ? { fetch: opts.local.fetch } : {}) })
            : new ChatgptDirectAdapter({
              auth,
              env,
              log,
              ...(opts.chatgpt?.fetch ? { fetch: opts.chatgpt.fetch } : {}),
              ...(opts.chatgpt?.apiBase ? { baseURL: () => opts.chatgpt!.apiBase! } : {}),
              ...(opts.chatgpt?.turnTimeoutMs ? { turnTimeoutMs: opts.chatgpt.turnTimeoutMs } : {}),
              ...(opts.chatgpt?.promptCacheKey !== undefined ? { promptCacheKey: opts.chatgpt.promptCacheKey } : {}),
            });
      a.onLimits = (snaps) => orchestrator.adapter === a && orchestrator.recordLimits(snaps);
      live = a;
    }
    return live;
  };
  const localAdapter = automaticLocal ? getLive() as LocalModelAdapter : null;
  const orchestrator: Orchestrator = new Orchestrator({
    store, adapter: localAdapter ?? adapter, dataDir, batching: !requireLive,
    compaction: compactionConfigFromEnv(env), log, broker, ...opts.orchestrator,
    ...(requireLive ? {
      dispatchReady: () => {
        if (!localAdapter) return orchestrator.adapter !== adapter;
        return !checkLocal() && localReady;
      },
    } : {}),
  });
  /** Effort + answer budget per tier for this transport. Modes default to COVENANT_HQ_EFFORT / _ANSWER_BUDGET. */
  const outputPlanFor = (models: Record<ModelTier, string | null>, modes: OutputModes = {}): OutputPlan => {
    const caps = getLive().capabilities();
    const effort: EffortMode = modes.effort ?? effortModeFromEnv(env);
    const answerBudget: AnswerBudgetMode = modes.answerBudget ?? answerBudgetModeFromEnv(env);
    return resolveOutputPlan(env, models, { effort, answerBudget, capabilities: { reasoningEffort: caps.reasoningEffort ?? false, maxOutputTokens: caps.maxOutputTokens ?? false }, rejected: store.effortRejections() });
  };
  const notSignedIn = transport === "codex" ? "Codex is not signed in. Run `codex login` in a terminal." : transport === "local" ? "The local model server is not ready." : "Not signed in with ChatGPT. Open Settings → Continue with ChatGPT.";
  const disabledReason = env[LEGACY_LIVE_ENV] === "1" ? `Server started without GUILDHOUSE_ALLOW_LIVE=1 (${LEGACY_LIVE_ENV} was renamed and no longer enables live)` : "Server started without GUILDHOUSE_ALLOW_LIVE=1";
  let tierWarning: string | null = null;
  let lastAccount: AccountStatus | null = null;
  let localReady = false;
  let localSetupError: string | null = null;
  let nextLocalProbe = -Infinity;
  let localProbe: Promise<void> | undefined;

  // The scheduler and /live share one probe, including when llama-server starts after Guildhouse.
  function checkLocal(): Promise<void> | undefined {
    const a = localAdapter;
    if (!a || localProbe || clock.now() < nextLocalProbe) return localProbe;
    localProbe = (async () => {
      const { account, catalog } = await a.modelStatus();
      lastAccount = account;
      localSetupError = null;
      localReady = false;
      if (!account.signedIn) return;
      try {
        const tiers = a.pinnedModel ? a.tierModels : resolveTierModels(env, catalog);
        if (Object.values(tiers).some((model) => !catalog.some((entry) => entry.id === model))) {
          throw new Error("A configured tier model is not served by llama-server. Check COVENANT_HQ_TIER_* and the model server.");
        }
        if (!orchestrator.outputPlan || tiers.light !== a.tierModels.light || tiers.standard !== a.tierModels.standard || tiers.strong !== a.tierModels.strong) {
          if (store.countInFlight()) {
            localSetupError = "Local model changed; waiting for running quests to finish.";
            return;
          }
          const outputPlan = outputPlanFor(tiers);
          a.tierModels = tiers;
          orchestrator.outputPlan = outputPlan;
          tierWarning = tierRoutingWarning(tiers);
          if (tierWarning) log(`warning: ${tierWarning}`);
        }
        localReady = true;
      } catch (err) {
        localSetupError = (err as Error).message;
      }
    })().finally(() => {
      nextLocalProbe = clock.now() + 5_000;
      localProbe = undefined;
    });
    return localProbe;
  }

  const control: LiveControl = {
    allowed,
    transport,
    isActive: () => automaticLocal ? localReady : live !== null && orchestrator.adapter === live,
    async status() {
      const base = { transport, requireLive, usageUrl: transport === "local" ? null : CHATGPT_USAGE_URL, usageLimitPause: orchestrator.usageLimitPause, overheadTokens: orchestrator.overheadFor(TRANSPORT_ADAPTER[transport]) };
      if (!allowed) return { ...base, allowed: false, active: false, adapter: orchestrator.adapter.id, account: null, reason: disabledReason };
      const a = getLive();
      if (automaticLocal) await checkLocal();
      const account = automaticLocal ? lastAccount! : await a.accountStatus();
      const reason = localSetupError ?? (!account.signedIn ? account.error ?? notSignedIn : null);
      return { ...base, allowed: true, active: control.isActive(), adapter: orchestrator.adapter.id, account, canEnable: !automaticLocal && account.signedIn, reason, tierModels: a.tierModels, tierWarning, outputPlan: orchestrator.outputPlan, dataEgress: a.capabilities().dataEgress, vision: a.capabilities().vision ?? false, effortSupported: a.capabilities().reasoningEffort ?? false };
    },
    async setEnabled(enabled, modes) {
      if (automaticLocal) {
        if (!enabled) throw Object.assign(new Error("The local model is selected at startup; stop Guildhouse to disable it."), { status: 409 });
        return control.status();
      }
      if (!enabled) {
        orchestrator.setAdapter(adapter, { batching: !requireLive });
        return control.status();
      }
      if (!allowed) throw Object.assign(new Error(disabledReason), { status: 403 });
      const a = getLive();
      const account = await a.accountStatus();
      if (!account.signedIn) throw Object.assign(new Error(account.error ?? notSignedIn), { status: 409 });
      try {
        a.tierModels = await liveTierModels(a, env);
      } catch (err) {
        throw Object.assign(new Error(`Live mode stays off: ${(err as Error).message}`), { status: 409 });
      }
      tierWarning = tierRoutingWarning(a.tierModels);
      if (tierWarning) log(`warning: ${tierWarning}`);
      const outputPlan = outputPlanFor(a.tierModels, modes);
      await a.refreshLimits();
      orchestrator.setAdapter(a, { batching: false, outputPlan });
      if (a.limits().length) orchestrator.recordLimits(a.limits());
      store.appendEvent(null, "live.status", "adapter", a.id, { enabled: true, transport, planType: account.planType, tierModels: a.tierModels, tierWarning, outputPlan });
      return control.status();
    },
    resume() {
      orchestrator.resumeAfterUsageLimit();
      void orchestrator.tick();
    },
    ...(requireLive && transport === "local" ? {} : {
      chatgpt: {
        status: () => auth.status(),
        async begin(redirectUri: string) {
          if (!allowed) throw Object.assign(new Error(`Sign in with ChatGPT is disabled: ${disabledReason}`), { status: 403 });
          return auth.begin(redirectUri);
        },
        finish: (params: URLSearchParams) => auth.finish(params),
        acknowledgeNotice: () => auth.acknowledgeNotice(),
        async logout() {
          // Leave live mode first if it runs on this plan (only possible while idle).
          if (live instanceof ChatgptDirectAdapter && orchestrator.adapter === live) {
            try {
              orchestrator.setAdapter(adapter, { batching: !requireLive });
            } catch {
              // tasks still running: they will fail with "not signed in" and block, which the owner sees
            }
          }
          return auth.logout();
        },
      },
    }),
  };

  const uiToken = opts.uiToken ?? randomBytes(32).toString("hex");
  const app = createApp({ store, orchestrator, dataDir, live: control, security: { token: uiToken, allowedHosts: opts.allowedHosts ?? defaultAllowedHosts(env) }, callbackPort: Number(env.COVENANT_HQ_PORT || 4317), ...(opts.catalogFetch ? { catalogFetch: opts.catalogFetch } : {}) });
  const close = async () => {
    await orchestrator.stop();
    await localProbe;
    await live?.close();
    db.close();
  };
  return { env, dataDir, db, store, adapter, orchestrator, app, uiToken, live: control, transport, auth, getLive: () => (allowed ? getLive() : null), outputPlanFor, getCodex: () => (allowed && transport === "codex" ? (getLive() as CodexAppServerAdapter) : null), close };
}
export type Runtime = ReturnType<typeof createRuntime>;
