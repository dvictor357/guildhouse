// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Sign in with ChatGPT against the in-process fake issuer (never OpenAI).
import { createHash, webcrypto } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatgptAuth, ChatgptAuthError } from "./chatgpt-auth.js";
import { credentialStore } from "./chatgpt-store.js";
import { createFakeOpenAI, type FakeOpenAI } from "./testing/fake-openai.js";

const callback = "http://127.0.0.1:4317/auth/callback";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(opts: { accessTtlS?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "chq-siwc-"));
  dirs.push(dir);
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const fake = await createFakeOpenAI({ now, ...opts });
  const path = join(dir, "credentials", "chatgpt.json");
  const make = (f: typeof fetch = fake.fetch) => chatgptAuth({ store: credentialStore(path), issuer: () => fake.issuer, fetch: f, now });
  return { dir, path, fake, auth: make(), make, tick: (ms: number) => (clock += ms) };
}

const signIn = async (auth: ReturnType<typeof chatgptAuth>, fake: FakeOpenAI) => auth.finish(fake.consent(await auth.begin(callback)));

describe("Sign in with ChatGPT (fake issuer)", () => {
  it("first sign-in: dynamic registration, PKCE S256, state + nonce, JWKS-verified ID token, 0600 token file", async () => {
    const t = await setup();
    await expect(t.auth.begin("http://localhost:4317/auth/callback")).rejects.toThrow(/127\.0\.0\.1/);
    const url = new URL(await t.auth.begin(callback));
    const q = url.searchParams;
    expect(`${url.origin}${url.pathname}`).toBe(`${t.fake.issuer}/api/accounts/authorize`);
    expect(Object.fromEntries(["client_id", "agent_name_hint", "response_type", "redirect_uri", "resource", "code_challenge_method"].map((k) => [k, q.get(k)]))).toEqual({
      client_id: "dynamic_agent_client",
      agent_name_hint: "Covenant HQ",
      response_type: "code",
      redirect_uri: callback,
      resource: "https://api.openai.com/v1",
      code_challenge_method: "S256",
    });
    expect(q.get("scope")!.split(" ")).toContain("chatgpt.tokens.use.direct");
    expect(q.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    const params = t.fake.consent(url.toString());
    const status = await t.auth.finish(params);
    expect(status).toEqual({ connected: true, planEnabled: true, registered: true, account: { email: "o***@example.invalid", name: "Fake Owner" }, showPlanNotice: true });
    const exchange = t.fake.state.requests.find((r) => r.path === "/token")!.form!;
    expect(exchange.grant_type).toBe("authorization_code");
    expect(createHash("sha256").update(exchange.code_verifier!).digest("base64url")).toBe(q.get("code_challenge"));
    expect(await t.auth.accessToken()).toMatch(/^fake-at-/);
    expect(statSync(t.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(t.dir, "credentials")).mode & 0o777).toBe(0o700);
    // The state works once.
    await expect(t.auth.finish(params)).rejects.toMatchObject({ code: "state" });
    // A later sign-in reuses the issued client id and host id; no dynamic registration.
    const again = new URL(await t.auth.begin(callback)).searchParams;
    expect([again.get("client_id"), again.get("agent_name_hint"), again.get("ext_agent_host_id")]).toEqual(["oaiapp_fake_1", null, q.get("ext_agent_host_id")]);
    expect(again.get("state")).not.toBe(q.get("state"));
    expect(again.get("nonce")).not.toBe(q.get("nonce"));
  });

  it("rejects forged state, cancel, wrong nonce, foreign signer and expired attempts; stores nothing", async () => {
    const t = await setup();
    await expect(t.auth.finish(new URLSearchParams({ code: "x", state: "forged" }))).rejects.toMatchObject({ code: "state" });
    await expect(t.auth.finish(t.fake.consent(await t.auth.begin(callback), { deny: true }))).rejects.toMatchObject({ code: "cancelled" });
    // Wrong nonce: a fake whose token endpoint signs with the right key but another nonce.
    const url = await t.auth.begin(callback);
    const params = t.fake.consent(url);
    const tampered = new URL(url);
    tampered.searchParams.set("nonce", "other-nonce");
    const p2 = t.fake.consent(tampered.toString());
    p2.set("state", params.get("state")!);
    await expect(t.auth.finish(p2)).rejects.toThrow(/nonce does not match/);
    // A token signed by a key not in the JWKS.
    const stranger = await webcrypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const forgedFetch: typeof fetch = async (input, init) => {
      const u = String(input instanceof Request ? input.url : input);
      if (u.endsWith("/oauth/token")) {
        const body = `${b64({ alg: "RS256", kid: "fake-k1" })}.${b64({ iss: t.fake.issuer, aud: "oaiapp_x", sub: "s", exp: 9e9 })}`;
        const sig = Buffer.from(await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", stranger.privateKey, new TextEncoder().encode(body))).toString("base64url");
        return Response.json({ access_token: "at", id_token: `${body}.${sig}`, scope: "chatgpt.tokens.use.direct" });
      }
      return t.fake.fetch(input, init);
    };
    const forged = t.make(forgedFetch);
    const fu = await forged.begin(callback);
    await expect(forged.finish(new URLSearchParams({ code: "c", state: new URL(fu).searchParams.get("state")!, client_id: "oaiapp_x" }))).rejects.toThrow(/signature is invalid/);
    // Attempts expire after ten minutes.
    const late = t.fake.consent(await t.auth.begin(callback));
    t.tick(11 * 60_000);
    await expect(t.auth.finish(late)).rejects.toMatchObject({ code: "state" });
    expect((await t.auth.status()).connected).toBe(false);
  });

  it("declined plan usage keeps the sign-in but blocks inference", async () => {
    const t = await setup();
    await t.auth.finish(t.fake.consent(await t.auth.begin(callback), { scope: "openid profile email offline_access" }));
    expect(await t.auth.status()).toMatchObject({ connected: true, planEnabled: false, showPlanNotice: false });
    await expect(t.auth.accessToken()).rejects.toThrow(/plan usage was not granted/);
  });

  it("refresh rotation: one refresh for concurrent callers, the old refresh token is dead, a second process re-reads", async () => {
    const t = await setup();
    await signIn(t.auth, t.fake);
    const first = await t.auth.accessToken();
    const before = JSON.parse(readFileSync(t.path, "utf8")) as { tokens: { refresh: string } };
    t.tick(59 * 60_000);
    const [a, b, c] = await Promise.all([t.auth.accessToken(), t.auth.accessToken(), t.auth.accessToken()]);
    expect(a).not.toBe(first);
    expect(new Set([a, b, c]).size).toBe(1);
    expect(t.fake.state.requests.filter((r) => r.form?.grant_type === "refresh_token")).toHaveLength(1);
    const after = JSON.parse(readFileSync(t.path, "utf8")) as { tokens: { refresh: string } };
    expect(after.tokens.refresh).not.toBe(before.tokens.refresh);
    // A second process still caching the old tokens re-reads the file instead of reusing the rotated token.
    const other = t.make();
    t.tick(59 * 60_000);
    const fresh = await t.auth.accessToken();
    expect(await other.accessToken()).toBe(fresh);
    expect((await other.status()).connected).toBe(true);
  });

  it("a dead refresh token ends the session; a network failure keeps it", async () => {
    const t = await setup();
    await signIn(t.auth, t.fake);
    t.tick(59 * 60_000);
    const offline = t.make((async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch);
    await expect(offline.accessToken()).rejects.toMatchObject({ kind: "network" });
    expect((await t.auth.status()).connected).toBe(true);
    t.fake.state.refresh.clear(); // the issuer forgets every refresh token → refresh_token_reused
    await expect(t.make().accessToken()).rejects.toSatisfy((e: unknown) => e instanceof ChatgptAuthError && e.kind === "auth" && /Sign in with ChatGPT again/.test(e.message));
    expect((await t.make().status()).connected).toBe(false);
  });

  it("disconnect revokes the refresh token, deletes local tokens, keeps the registration; notice shown once", async () => {
    const t = await setup();
    await signIn(t.auth, t.fake);
    const rt = (JSON.parse(readFileSync(t.path, "utf8")) as { tokens: { refresh: string } }).tokens.refresh;
    expect((await t.auth.acknowledgeNotice()).showPlanNotice).toBe(false);
    const out = await t.auth.logout();
    expect(out).toMatchObject({ revoked: true, connected: false, registered: true });
    expect(t.fake.state.requests.find((r) => r.path === "/revoke")!.form).toEqual({ token: rt, token_type_hint: "refresh_token", client_id: "oaiapp_fake_1" });
    const saved = JSON.parse(readFileSync(t.path, "utf8")) as Record<string, unknown>;
    expect(saved.tokens).toBeNull();
    expect(saved.clientId).toBe("oaiapp_fake_1");
    await expect(t.auth.accessToken()).rejects.toThrow(/not signed in/);
    await signIn(t.auth, t.fake);
    expect((await t.auth.status()).showPlanNotice).toBe(false);
  });
});
