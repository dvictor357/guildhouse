// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Sign in with ChatGPT (SIWC) for a locally hosted open-source app, following
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in:
// OAuth authorization code + PKCE through the system browser, loopback callback
// http://127.0.0.1:<port>/auth/callback, scope incl. `chatgpt.tokens.use.direct`, ID token verified against
// the issuer's JWKS, dynamic client registration on the first sign-in and the issued client id reused later.
// Failures use typed errors (ChatgptAuthError).
// Tokens stay in the server's credential file; the browser only ever sees status(). Nothing here reads
// ~/.codex or any Codex auth file.
import { createHash, randomBytes, randomUUID, webcrypto } from "node:crypto";
import type { ChatgptCredentials, ChatgptTokens, CredentialStore } from "./chatgpt-store.js";

const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const CHATGPT_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_ISSUER = "https://auth.openai.com";
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
/** Refresh errors after which the refresh token can never work again; anything else keeps the session. */
const TERMINAL = new Set(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"]);
const ATTEMPT_TTL = 10 * 60_000;
const REFRESH_MARGIN = 60_000;
const SKEW_S = 60;

export type ChatgptAuthErrorKind = "input" | "config" | "auth" | "network";

export class ChatgptAuthError extends Error {
  constructor(
    readonly kind: ChatgptAuthErrorKind,
    message: string,
    readonly code: string | null = null,
    readonly status = kind === "input" ? 400 : kind === "config" ? 503 : 502,
  ) {
    super(message);
    this.name = "ChatgptAuthError";
  }
}

export interface ChatgptStatus {
  connected: boolean;
  planEnabled: boolean;
  registered: boolean;
  /** Masked email (d***@example.com) and display name only. */
  account: { email: string | null; name: string | null } | null;
  showPlanNotice: boolean;
}

export interface ChatgptAuthOptions {
  store: CredentialStore;
  issuer?: () => string;
  fetch?: typeof fetch;
  now?: () => number;
  appName?: string;
}

type Fetch = typeof fetch;
const b64url = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const mask = (email: string | null | undefined) => email?.replace(/^(.)[^@]*(@.*)$/, "$1***$2") ?? null;
const input = (message: string, code: string | null = null) => new ChatgptAuthError("input", message, code);

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  earliest_refresh_at?: number;
  scope?: string;
}

export type ChatgptAuth = ReturnType<typeof chatgptAuth>;

export function chatgptAuth({ store, issuer = () => CHATGPT_ISSUER, fetch: request = globalThis.fetch, now = Date.now, appName = "Covenant HQ" }: ChatgptAuthOptions) {
  const attempts = new Map<string, { nonce: string; verifier: string; redirectUri: string; clientId: string | null; at: number }>();
  let refreshing: Promise<ChatgptCredentials> | null = null;
  let jwks: { at: number; keys: Array<Record<string, unknown>> } | null = null;
  const base = () => issuer().replace(/\/+$/, "");
  const endpoint = (path: string) => base() + path;
  const call: Fetch = (...a) => request(...a);

  async function tokenRequest(form: Record<string, string>): Promise<TokenResponse> {
    let r: Response;
    try {
      r = await call(endpoint("/api/accounts/oauth/token"), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(form), signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      throw new ChatgptAuthError("network", `ChatGPT sign-in server could not be reached (${(e as Error).message}).`);
    }
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) {
      const detail = String(body.error_description ?? body.error ?? body.detail ?? "no details").slice(0, 300);
      throw new ChatgptAuthError(r.status >= 500 ? "network" : "auth", `ChatGPT sign-in server returned ${r.status}: ${detail}`, typeof body.error === "string" ? body.error : null);
    }
    if (typeof body.access_token !== "string") throw new ChatgptAuthError("auth", "ChatGPT sign-in server returned no access token.");
    return body as unknown as TokenResponse;
  }

  async function signingKey(kid: string | undefined): Promise<webcrypto.CryptoKey> {
    for (const fresh of [false, true]) {
      if (fresh || !jwks || now() - jwks.at > 3600_000) {
        const r = await call(endpoint("/.well-known/jwks.json"), { signal: AbortSignal.timeout(15_000) });
        if (!r.ok) throw input(`Could not load ChatGPT signing keys (${r.status}).`);
        jwks = { at: now(), keys: ((await r.json()) as { keys?: Array<Record<string, unknown>> }).keys ?? [] };
      }
      const jwk = jwks.keys.find((k) => k.kid === kid && k.kty === "RSA");
      if (jwk) return webcrypto.subtle.importKey("jwk", jwk as webcrypto.JsonWebKey, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    }
    throw input("The ChatGPT ID token is signed with an unknown key.");
  }

  /** Signature, issuer, audience, expiry and (on sign-in) nonce must all hold before the identity is trusted. */
  async function verifyIdToken(jwt: string | undefined, { clientId, nonce }: { clientId: string; nonce: string | null }): Promise<Record<string, unknown>> {
    const [h, p, sig] = String(jwt ?? "").split(".");
    if (!h || !p || !sig) throw input("ChatGPT returned no valid ID token.");
    let header: { alg?: string; kid?: string };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as typeof header;
      claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>;
    } catch {
      throw input("ChatGPT returned an unreadable ID token.");
    }
    if (header.alg !== "RS256") throw input(`Unexpected ID token algorithm ${String(header.alg)}.`);
    const ok = await webcrypto.subtle.verify("RSASSA-PKCS1-v1_5", await signingKey(header.kid), Buffer.from(sig, "base64url"), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) throw input("The ChatGPT ID token signature is invalid.");
    if (claims.iss !== base()) throw input(`The ChatGPT ID token has the wrong issuer (${String(claims.iss)}).`);
    if (!([] as unknown[]).concat(claims.aud).includes(clientId)) throw input("The ChatGPT ID token was issued to a different app.");
    if (!(Number(claims.exp) > now() / 1000 - SKEW_S)) throw input("The ChatGPT ID token has expired.");
    if (nonce !== null && claims.nonce !== nonce) throw input("The ChatGPT ID token nonce does not match this sign-in.");
    if (typeof claims.sub !== "string" || !claims.sub) throw input("The ChatGPT ID token has no account subject.");
    return claims;
  }

  const tokensFrom = (t: TokenResponse, previous: Partial<ChatgptTokens> | null | undefined = {}): ChatgptTokens => ({
    access: t.access_token,
    refresh: t.refresh_token ?? previous?.refresh ?? null,
    idToken: t.id_token ?? previous?.idToken ?? null,
    expiresAt: now() + (Number(t.expires_in) || 3600) * 1000,
    earliestRefreshAt: t.earliest_refresh_at ?? null,
  });
  // A token response without a scope list grants nothing new: plan usage needs explicit proof.
  const scopesFrom = (t: TokenResponse, previous: string[] = []) => (typeof t.scope === "string" ? t.scope.split(/\s+/).filter(Boolean) : previous);

  /** Authorization URL. The redirect URI must be the 127.0.0.1 loopback callback, identical in the exchange. */
  async function begin(redirectUri: string): Promise<string> {
    if (!/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(redirectUri)) throw input("The ChatGPT callback must be http://127.0.0.1:<port>/auth/callback.");
    for (const [k, a] of attempts) if (now() - a.at > ATTEMPT_TTL) attempts.delete(k);
    // The host id is persisted before the first sign-in and reused by every later one on this installation.
    const current = await store.load();
    const saved = current.hostId ? current : await store.update((s) => ({ ...s, hostId: `urn:uuid:${randomUUID()}` }));
    const state = b64url(randomBytes(32));
    const nonce = b64url(randomBytes(32));
    const verifier = b64url(randomBytes(48));
    attempts.set(state, { nonce, verifier, redirectUri, clientId: saved.clientId ?? null, at: now() });
    // A saved registration signs in again with its issued client id; only the first sign-in registers dynamically.
    const query = new URLSearchParams({
      client_id: saved.clientId || "dynamic_agent_client",
      ...(saved.clientId ? {} : { agent_name_hint: appName }),
      ext_agent_host_id: saved.hostId!,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: SCOPE,
      resource: CHATGPT_RESOURCE,
      state,
      nonce,
      code_challenge: b64url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
    });
    return `${endpoint("/api/accounts/authorize")}?${query.toString()}`;
  }

  async function finish(params: URLSearchParams): Promise<ChatgptStatus> {
    const state = params.get("state");
    const attempt = state ? attempts.get(state) : undefined;
    if (!state || !attempt || now() - attempt.at > ATTEMPT_TTL) throw input("This ChatGPT sign-in is unknown or expired. Start again from Covenant HQ Settings.", "state");
    attempts.delete(state);
    const error = params.get("error");
    if (error === "access_denied") throw input("ChatGPT sign-in was cancelled.", "cancelled");
    if (error) throw input(`ChatGPT sign-in failed: ${error}${params.get("error_description") ? ` (${params.get("error_description")!.slice(0, 300)})` : ""}.`, error);
    const code = params.get("code");
    const returned = params.get("client_id");
    if (!code) throw input("ChatGPT returned no authorization code.", "code");
    if (attempt.clientId && returned && returned !== attempt.clientId) throw input("ChatGPT returned a different app registration than the saved one.", "client");
    if (!attempt.clientId && !returned) throw input("ChatGPT registration is incomplete: no client ID was returned. Try again.", "client");
    const clientId = (attempt.clientId || returned)!;
    const tokens = await tokenRequest({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: attempt.verifier, redirect_uri: attempt.redirectUri, resource: CHATGPT_RESOURCE });
    const claims = await verifyIdToken(tokens.id_token, { clientId, nonce: attempt.nonce });
    const saved = await store.load();
    // A registration is bound to one ChatGPT account; a different account behind it is never merged in.
    if (saved.clientId === clientId && saved.account?.sub && saved.account.sub !== claims.sub) throw input("This ChatGPT account differs from the one this installation registered.", "account");
    await store.update((s) => ({
      ...s,
      clientId,
      account: { sub: String(claims.sub), email: typeof claims.email === "string" ? claims.email : null, name: typeof claims.name === "string" ? claims.name : null },
      tokens: tokensFrom(tokens),
      scopes: scopesFrom(tokens),
    }));
    return status();
  }

  async function refresh(): Promise<ChatgptCredentials> {
    // Another process on the same data dir (the server, or live:g2) may already have rotated the refresh
    // token; refreshing with the old one would count as reuse and end the session. Re-read first.
    const s = await store.reload();
    if (s.tokens?.access && s.tokens.expiresAt - now() > REFRESH_MARGIN) return s;
    if (!s.tokens?.refresh || !s.clientId) throw new ChatgptAuthError("auth", "ChatGPT session expired. Sign in with ChatGPT again in Settings.");
    let t: TokenResponse;
    try {
      t = await tokenRequest({ grant_type: "refresh_token", client_id: s.clientId, refresh_token: s.tokens.refresh });
    } catch (e) {
      const err = e as ChatgptAuthError;
      if (err.code && TERMINAL.has(err.code)) {
        await store.update((x) => ({ ...x, tokens: null, scopes: [] }));
        throw new ChatgptAuthError("auth", `ChatGPT session ended (${err.code}). Sign in with ChatGPT again in Settings.`, err.code);
      }
      throw err;
    }
    if (t.id_token) {
      const c = await verifyIdToken(t.id_token, { clientId: s.clientId, nonce: null });
      if (c.sub !== s.account?.sub) throw new ChatgptAuthError("auth", "ChatGPT refreshed a different account. Sign in again.");
    }
    // Access token, expiry, scopes and the rotated refresh token are replaced together in one atomic write.
    return store.update((x) => ({ ...x, tokens: tokensFrom(t, x.tokens), scopes: scopesFrom(t, x.scopes) }));
  }

  /** Current access token, refreshed when it expires within a minute. Concurrent callers share one refresh. */
  async function accessToken(): Promise<string> {
    const s = await store.load();
    if (!s.tokens?.access) throw new ChatgptAuthError("config", "ChatGPT plan: not signed in. Use Settings → Continue with ChatGPT.");
    if (!s.scopes?.includes(CHATGPT_PLAN_SCOPE)) throw new ChatgptAuthError("auth", "ChatGPT plan usage was not granted. Sign in again and allow plan usage.");
    if (s.tokens.expiresAt - now() > REFRESH_MARGIN) return s.tokens.access;
    refreshing ??= refresh().finally(() => (refreshing = null));
    const fresh = await refreshing;
    if (!fresh.tokens?.access) throw new ChatgptAuthError("auth", "ChatGPT session expired. Sign in with ChatGPT again in Settings.");
    return fresh.tokens.access;
  }

  /** Revoke the refresh token, then forget the tokens either way. The registration (client + host id) is kept. */
  async function logout(): Promise<ChatgptStatus & { revoked: boolean }> {
    await refreshing?.catch(() => {});
    const s = await store.load();
    let revoked = !s.tokens?.refresh;
    if (!revoked) {
      try {
        const r = await call(endpoint("/api/accounts/oauth/revoke"), {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: s.tokens!.refresh!, token_type_hint: "refresh_token", client_id: s.clientId ?? "" }),
          signal: AbortSignal.timeout(15_000),
        });
        revoked = r.ok;
      } catch {
        revoked = false;
      }
    }
    await store.update((x) => ({ ...x, tokens: null, scopes: [] }));
    return { ...(await status()), revoked };
  }

  async function status(): Promise<ChatgptStatus> {
    const s = await store.load();
    const planEnabled = Boolean(s.tokens?.access) && Boolean(s.scopes?.includes(CHATGPT_PLAN_SCOPE));
    return {
      connected: Boolean(s.tokens?.access),
      planEnabled,
      registered: Boolean(s.clientId),
      account: s.account ? { email: mask(s.account.email), name: s.account.name } : null,
      // "You're using your ChatGPT plan" is shown once per installation, after the first plan-enabled sign-in.
      showPlanNotice: planEnabled && !s.planNoticeSeen,
    };
  }
  const acknowledgeNotice = async (): Promise<ChatgptStatus> => {
    await store.update((s) => ({ ...s, planNoticeSeen: true }));
    return status();
  };
  /** Names the signed-in account (client:sub) so cached model catalogs never cross accounts. */
  const account = (): string => {
    const s = store.peek();
    return s?.tokens?.access ? `${s.clientId}:${s.account?.sub}` : "";
  };
  return { begin, finish, accessToken, logout, status, account, acknowledgeNotice };
}
