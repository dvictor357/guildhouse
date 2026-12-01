// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Vitest setup: tests must never touch the network or live providers.
// Any outbound fetch / http(s) request / socket connect to a non-loopback host throws.
import http from "node:http";
import https from "node:https";
import net from "node:net";

if (process.env.GUILDHOUSE_ALLOW_LIVE === "1" || process.env.COVENANT_HQ_ALLOW_LIVE === "1") {
  throw new Error("GUILDHOUSE_ALLOW_LIVE=1 (or the old COVENANT_HQ_ALLOW_LIVE=1) is not allowed in tests; unset it.");
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const deny = (what: string): never => {
  throw new Error(`Network access blocked in tests: ${what}`);
};

const hostOf = (u: unknown): string => {
  try {
    if (typeof u === "string") return new URL(u).hostname;
    if (u instanceof URL) return u.hostname;
    if (u && typeof u === "object" && "url" in u) return new URL(String((u as { url: string }).url)).hostname;
  } catch {
    // relative URL etc.
  }
  return "";
};

globalThis.fetch = ((input: unknown) => deny(`fetch(${String(hostOf(input) || input)})`)) as typeof fetch;

for (const mod of [http, https]) {
  const orig = mod.request.bind(mod);
  const guard = (...args: unknown[]) => {
    const a = args[0] as { hostname?: string; host?: string } | string | URL;
    const host = typeof a === "string" || a instanceof URL ? hostOf(a) : (a?.hostname ?? a?.host ?? "localhost");
    if (!LOOPBACK.has(host)) deny(`http request to ${host}`);
    return (orig as (...x: unknown[]) => http.ClientRequest)(...args);
  };
  (mod as { request: unknown }).request = guard;
  (mod as { get: unknown }).get = guard;
}

const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const a = args[0] as { host?: string; path?: string } | number;
  const host = typeof a === "object" && a ? (a.path ? "localhost" : (a.host ?? "localhost")) : typeof args[1] === "string" ? args[1] : "localhost";
  if (!LOOPBACK.has(host)) deny(`socket connect to ${host}`);
  return (origConnect as (...x: unknown[]) => net.Socket).apply(this, args);
} as typeof net.Socket.prototype.connect;
