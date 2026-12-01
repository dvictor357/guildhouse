// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Settings → ChatGPT plan (Sign in with ChatGPT). The button follows OpenAI's approved "Continue with ChatGPT"
// format with the official white logo (apps/web/public/assets/chatgpt, unmodified).
// Tokens never reach the browser: the page only sees the masked status from GET /api/chatgpt.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ChatgptStatus, type LiveStatus } from "../api.js";

export const USAGE_URL = "https://chatgpt.com/settings/usage";

export function SettingsPanel({ live, onChanged }: { live: LiveStatus | null; onChanged: () => void }) {
  const [status, setStatus] = useState<ChatgptStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const poll = useRef<ReturnType<typeof setInterval> | null>(null);
  const load = useCallback(() => api<ChatgptStatus>("GET", "/chatgpt").then(setStatus).catch(() => setStatus(null)), []);
  const transport = live?.transport ?? "chatgpt-direct";
  useEffect(() => {
    if (transport === "local") return;
    const t = setTimeout(() => void load(), 0);
    return () => {
      clearTimeout(t);
      if (poll.current) clearInterval(poll.current);
    };
  }, [load, transport]);
  const signIn = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const { url } = await api<{ url: string }>("POST", "/chatgpt/login");
      window.open(url, "_blank", "noopener");
      setWaiting(true);
      // The callback lands in the other tab; pick up the new status here (up to 5 minutes).
      let n = 0;
      if (poll.current) clearInterval(poll.current);
      poll.current = setInterval(() => {
        n++;
        void api<ChatgptStatus>("GET", "/chatgpt").then((s) => {
          setStatus(s);
          if (s.connected || n > 150) {
            if (poll.current) clearInterval(poll.current);
            setWaiting(false);
            onChanged();
          }
        });
      }, 2000);
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const disconnect = async () => {
    setBusy(true);
    try {
      const r = await api<ChatgptStatus & { revoked: boolean }>("POST", "/chatgpt/logout");
      setStatus(r);
      setMessage(r.revoked ? "ChatGPT disconnected." : "Signed out here, but ChatGPT could not confirm it. You can also remove Covenant HQ in ChatGPT settings.");
      onChanged();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const acknowledge = async () => setStatus(await api<ChatgptStatus>("POST", "/chatgpt/notice"));

  return (
    <div className="h-full overflow-auto p-3 text-xs" data-testid="settings-panel">
      <h2 className="mb-2 text-sm font-bold">Settings</h2>
      {transport === "local" ? <LocalModelSection live={live} onRecheck={onChanged} /> : (
      <section aria-label="ChatGPT plan" className="max-w-xl space-y-2 rounded border border-slate-700 p-3">
        <h3 className="font-bold">ChatGPT plan</h3>
        <p className="text-slate-400">
          Live runs use transport <b className="text-slate-200" data-testid="settings-transport">{transport}</b>
          {transport === "chatgpt-direct" ? " (Responses API on your ChatGPT plan, Sign in with ChatGPT)." : " (codex app-server; sign in with `codex login` in a terminal)."}
        </p>
        {!live?.allowed && (
          <p className="text-amber-300" data-testid="settings-live-disabled">
            Live mode is off: restart the server with GUILDHOUSE_ALLOW_LIVE=1 to sign in.
          </p>
        )}
        {status?.showPlanNotice && (
          <div role="note" className="rounded border border-emerald-700 bg-emerald-950 p-2" data-testid="plan-notice">
            <b>You’re using your ChatGPT plan</b>
            <p className="text-slate-300">
              Eligible usage in Guildhouse uses your ChatGPT plan and its limits.{" "}
              <a className="underline" href={USAGE_URL} target="_blank" rel="noreferrer noopener">
                Manage usage
              </a>{" "}
              in your ChatGPT settings.
            </p>
            <button type="button" className="mt-1 rounded bg-slate-700 px-2" onClick={() => void acknowledge()}>
              Got it
            </button>
          </div>
        )}
        {status?.connected ? (
          <div className="space-y-1" data-testid="chatgpt-connected">
            {status.planEnabled ? (
              <div className="flex flex-wrap items-center gap-2">
                <img src="/assets/chatgpt/chatgpt-logo-white.svg" alt="" width={14} height={14} />
                <span>Using ChatGPT plan</span>
                {status.account?.email && <span className="text-slate-400">· {status.account.email}</span>}
                <a className="text-sky-300 underline" href={USAGE_URL} target="_blank" rel="noreferrer noopener" data-testid="manage-usage">
                  Manage usage
                </a>
              </div>
            ) : (
              <p className="text-amber-300">Signed in, but ChatGPT plan usage was not allowed. Sign in again and allow plan usage.</p>
            )}
            <p className="text-slate-400">Guildhouse sends only its own prompts and company data; it cannot see your ChatGPT conversations or memory. Tip: set an app limit for Covenant HQ in ChatGPT settings.</p>
            <button type="button" disabled={busy} className="rounded border border-slate-600 px-2 py-0.5" onClick={() => void disconnect()} data-testid="chatgpt-disconnect">
              Disconnect
            </button>
          </div>
        ) : (
          <div className="space-y-1">
            <button
              type="button"
              disabled={busy || !live?.allowed}
              className="inline-flex items-center gap-2 rounded-full bg-black px-4 py-2 text-[13px] font-semibold text-white hover:bg-neutral-800 disabled:opacity-40"
              onClick={() => void signIn()}
              data-testid="chatgpt-continue"
            >
              <img src="/assets/chatgpt/chatgpt-logo-white.svg" alt="" width={20} height={20} />
              <span>Continue with ChatGPT</span>
            </button>
            {waiting && <p className="text-slate-400">Finish signing in in the new tab (it returns to http://127.0.0.1:&lt;port&gt;/auth/callback)…</p>}
            <p className="text-slate-500">OpenAI’s sign-in page opens in a new tab. Tokens stay in this computer’s data folder (owner-only file) and never reach the browser.</p>
          </div>
        )}
        {message && <p className="text-slate-300" data-testid="settings-message">{message}</p>}
      </section>
      )}
    </div>
  );
}

/** Seconds between readiness checks while live is allowed but the local server is not ready yet. */
const LOCAL_RECHECK_MS = 5000;

/**
 * The `local` transport has no account to sign in to: only a server on this machine to reach. A server started after
 * Guildhouse is picked up here: checked again every few seconds while not ready, or at once with the button.
 */
function LocalModelSection({ live, onRecheck }: { live: LiveStatus | null; onRecheck: () => void }) {
  const models = live?.tierModels ? [...new Set(Object.values(live.tierModels).filter(Boolean))] : [];
  const waiting = Boolean(live?.allowed && !live.account?.signedIn);
  // A ref, so the parent re-rendering (every live event) does not restart the interval before it ever fires.
  const recheck = useRef(onRecheck);
  useEffect(() => {
    recheck.current = onRecheck;
  }, [onRecheck]);
  useEffect(() => {
    if (!waiting || live?.requireLive) return;
    const t = setInterval(() => recheck.current(), LOCAL_RECHECK_MS);
    return () => clearInterval(t);
  }, [waiting, live?.requireLive]);
  return (
    <section aria-label="Local model" className="max-w-xl space-y-2 rounded border border-slate-700 p-3" data-testid="settings-local">
      <h3 className="font-bold">Local model</h3>
      <p className="text-slate-400">
        Live runs use transport <b className="text-slate-200" data-testid="settings-transport">local</b>: an OpenAI-compatible server at 127.0.0.1 or [::1], set by GUILDHOUSE_LOCAL_BASE_URL. Guildhouse
        sends prompts only there and nowhere else. What that server does with them is up to it.
      </p>
      {!live?.allowed ? (
        <p className="text-amber-300" data-testid="settings-live-disabled">
          Live mode is off: restart the server with GUILDHOUSE_ALLOW_LIVE=1 to use the local model.{live?.reason?.includes("renamed") ? " COVENANT_HQ_ALLOW_LIVE was renamed and no longer enables live." : ""}
        </p>
      ) : (live.requireLive ? live.active : live.account?.signedIn) ? (
        <p className="text-emerald-300" data-testid="settings-local-ready">Ready{models.length ? `: ${models.join(", ")}` : ""}.</p>
      ) : (
        <div className="space-y-1">
          <p className="text-amber-300" data-testid="settings-local-not-ready">{live.reason ?? "The local model server is not ready."}</p>
          <p className="text-slate-400">Checking again every {LOCAL_RECHECK_MS / 1000} seconds{live.requireLive ? "." : " while Settings is open."}</p>
          <button type="button" className="rounded border border-slate-600 px-2 py-0.5" onClick={onRecheck} data-testid="settings-local-recheck">
            Check again
          </button>
        </div>
      )}
    </section>
  );
}
