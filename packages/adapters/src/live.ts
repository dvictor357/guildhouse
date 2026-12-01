// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Live-mode gate. Live adapters refuse to construct unless GUILDHOUSE_ALLOW_LIVE=1 (tests never set it).
// Guildhouse never reads, copies, or stores ChatGPT/Codex tokens or cookies: Codex owns its own login.

/** The one switch for any real model, cloud or local. */
export const LIVE_ENV = "GUILDHOUSE_ALLOW_LIVE";
/** The switch's old name. It no longer turns anything on; it is only named in errors so a stale setup is explained. */
export const LEGACY_LIVE_ENV = "COVENANT_HQ_ALLOW_LIVE";

type Env = Record<string, string | undefined>;

/** Why live is off, naming the rename when the old switch is the one that was set. */
export function liveDisabledHint(env: Env = process.env): string {
  return env[LEGACY_LIVE_ENV] === "1" && env[LIVE_ENV] !== "1" ? `Set ${LIVE_ENV}=1 to opt in (${LEGACY_LIVE_ENV} was renamed and no longer enables live).` : `Set ${LIVE_ENV}=1 to opt in.`;
}

export class LiveAdaptersDisabledError extends Error {
  constructor(id: string, env: Env = process.env) {
    super(`Live adapter "${id}" is disabled. ${liveDisabledHint(env)} Tests never set it.`);
    this.name = "LiveAdaptersDisabledError";
  }
}

export const liveAllowed = (env: Env = process.env): boolean => env[LIVE_ENV] === "1";

export function assertLiveAllowed(id: string, env: Env = process.env): void {
  if (!liveAllowed(env)) throw new LiveAdaptersDisabledError(id, env);
}

/** For scripts and test setup that must never run live: either name set to 1 is refused. */
export const anyLiveSwitchOn = (env: Env = process.env): boolean => env[LIVE_ENV] === "1" || env[LEGACY_LIVE_ENV] === "1";
