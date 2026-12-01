// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { useDialog } from "./useDialog.js";
import { EXTERNAL_ACTIONS } from "@covenant-hq/core";
import { visualFor } from "@covenant-hq/hall";
import { useEffect, useRef, useState } from "react";
import { api, type Employee, type EmployeeSummary, type ToolInfo } from "../api.js";
import { PersonaPicker } from "./CatalogPanel.js";

/** How a save ended: the employee as read after its PATCH finished, and what went wrong, if anything. */
interface SaveResult {
  summary: EmployeeSummary | null;
  error: string | null;
}

const saveKey = (companyId: string, employeeId: string) => `${companyId}/${employeeId}`;

/**
 * Allowlist saves in flight, with the list each one is sending. A save outlives the drawer, so it lives out here: each
 * PATCH sends the whole list, and one left running could land after a newer choice and undo it. A drawer only watches.
 */
const allowlistSaves = new Map<string, string[]>();
/** The open drawer of each employee, told when that employee's save ends. */
const saveWatchers = new Map<string, (result: SaveResult) => void>();
/** Failures no drawer was open to show, kept for the next one: the owner must learn a revoke did not happen. */
const unseenSaveErrors = new Map<string, string>();

/** One save, start to end: the PATCH, then a read that starts after it. No drawer needs to be open for any of it. */
async function saveAllowlist(companyId: string, employeeId: string, toolAllowlist: string[]) {
  const key = saveKey(companyId, employeeId);
  const url = `/companies/${companyId}/employees/${employeeId}`;
  allowlistSaves.set(key, toolAllowlist);
  const result: SaveResult = { summary: null, error: null };
  try {
    await api("PATCH", url, { toolAllowlist });
  } catch (err) {
    result.error = String((err as Error).message);
  }
  try {
    result.summary = await api<EmployeeSummary>("GET", `${url}/summary`);
  } catch (err) {
    result.error ??= String((err as Error).message);
  }
  allowlistSaves.delete(key);
  const watcher = saveWatchers.get(key);
  if (watcher) watcher(result);
  else if (result.error) unseenSaveErrors.set(key, result.error);
}

interface EmployeePanelProps {
  companyId: string;
  employeeId: string;
  status: Employee["status"];
  progressLabel?: string;
  version: number;
  onClose: () => void;
}

export function EmployeePanel({ companyId, employeeId, status, progressLabel, version, onClose }: EmployeePanelProps) {
  const key = saveKey(companyId, employeeId);
  const [s, setS] = useState<EmployeeSummary | null>(null);
  const [action, setAction] = useState<string>("publish_ads");
  const [message, setMessage] = useState("");
  const [msg, setMsg] = useState<string | null>(() => unseenSaveErrors.get(key) ?? null);
  const [tools, setTools] = useState<ToolInfo[]>([]);
  /** Only the newest read may land; a save ending retires the ones already out, which may hold the old list. */
  const latestRead = useRef(0);
  /** The list being saved, if any. The editor is locked until the save ends, and its end always renders this drawer. */
  const saving = allowlistSaves.get(key);

  useEffect(() => {
    let live = true;
    api<ToolInfo[]>("GET", "/tools")
      .then((r) => live && setTools(r))
      .catch(() => live && setTools([]));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    unseenSaveErrors.delete(key);
    saveWatchers.set(key, ({ summary, error }) => {
      latestRead.current++;
      setS(summary);
      if (error) setMsg(error);
    });
    return () => {
      saveWatchers.delete(key);
    };
  }, [key]);

  useEffect(() => {
    const read = ++latestRead.current;
    // A read landing during a save may hold the old list: harmless, since the boxes show the list being saved.
    api<EmployeeSummary>("GET", `/companies/${companyId}/employees/${employeeId}/summary`)
      .then((r) => read === latestRead.current && setS(r))
      .catch(() => read === latestRead.current && setS(null));
  }, [companyId, employeeId, version]);

  if (!s)
    return (
      <div className="flex items-start justify-between p-2 text-xs text-slate-400" data-testid="employee-panel-loading">
        <span>
          Loading…
          {msg && <span className="mt-1 block text-[10px] text-slate-300">{msg}</span>}
        </span>
        <button type="button" onClick={onClose} className="text-slate-400 hover:text-white" aria-label="Close panel">
          ✕
        </button>
      </div>
    );
  const e = s.employee;
  const v = visualFor(status);
  const propose = async () => {
    setMsg(null);
    try {
      await api("POST", `/companies/${companyId}/external-actions`, { employeeId: e.id, action, args: message.trim() ? { message: message.trim() } : {}, reason: `${e.name} asks to ${action.replace("_", " ")}` });
      setMsg("Approval requested. Nothing runs until you approve it in the inbox.");
    } catch (err) {
      setMsg(String((err as Error).message));
    }
  };
  // Only the owner reaches this: it replaces the list through the token-protected PATCH. Names the host does not know
  // (a pack's `web_search`) stay on the list and stay inert.
  const toggleTool = (name: string, on: boolean) => {
    if (allowlistSaves.has(key)) return;
    setMsg(null);
    const toolAllowlist = on ? [...e.toolAllowlist, name] : e.toolAllowlist.filter((t) => t !== name);
    void saveAllowlist(companyId, e.id, toolAllowlist);
    setS({ ...s, employee: { ...e, toolAllowlist } }); // renders the lock; the read after the save replaces this
  };
  return (
    <div className="space-y-2 p-2 text-xs" data-testid="employee-panel">
      <div className="flex items-start justify-between">
        <div>
          <div className="text-sm font-bold" data-testid="panel-name">
            {e.name}
          </div>
          <div className="text-slate-400">
            {e.role}
            {e.title && e.title !== e.role ? ` · ${e.title}` : ""}
          </div>
        </div>
        <button type="button" onClick={onClose} className="text-slate-400 hover:text-white" aria-label="Close panel">
          ✕
        </button>
      </div>
      <div>
        Status: <b style={{ color: v.ring }} data-testid="panel-status">{v.text}</b>
        {progressLabel && <p className="mt-0.5 break-words text-slate-200" data-testid="panel-progress">{progressLabel}</p>}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
        <dt className="text-slate-400">Voice</dt>
        <dd data-testid="panel-voice">{e.persona.voice}</dd>
        <dt className="text-slate-400">Values</dt>
        <dd>{e.persona.values}</dd>
        <dt className="text-slate-400">Don't</dt>
        <dd>{e.persona.dont}</dd>
      </dl>
      <div data-testid="panel-persona">
        {e.personaSource ? (
          <details>
            <summary className="cursor-pointer text-slate-300">
              Persona: <b data-testid="panel-persona-name">{e.personaSource.personaName}</b>
            </summary>
            <p className="text-[10px] text-slate-400">
              Copied from {e.personaSource.packName} {e.personaSource.packVersion} · {e.personaSource.license}
              {e.personaSource.copyright ? ` · ${e.personaSource.copyright}` : ""}
            </p>
            <pre className="max-h-28 overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-1 text-[10px]">{e.personaPrompt}</pre>
          </details>
        ) : null}
        <PersonaPicker label="Choose a persona from the codex" testId="panel-persona-picker" onPick={(personaId) => api("POST", `/companies/${companyId}/employees/${e.id}/persona`, { personaId })} />
      </div>
      <div>
        <div className="text-slate-400">Current task</div>
        <div data-testid="panel-current-task">{s.currentTask ? `${s.currentTask.title} (${s.currentTask.state}${s.currentTask.stateReason ? ` — ${s.currentTask.stateReason}` : ""})` : "—"}</div>
      </div>
      <div className="grid grid-cols-3 gap-1 text-center">
        <div className="rounded bg-slate-800 p-1">
          <div className="text-[10px] text-slate-400">Tokens today</div>
          <div className="font-bold" data-testid="panel-tokens-today">{s.tokens.today}</div>
        </div>
        <div className="rounded bg-slate-800 p-1">
          <div className="text-[10px] text-slate-400">This week</div>
          <div className="font-bold" data-testid="panel-tokens-week">{s.tokens.week}</div>
        </div>
        <div className="rounded bg-slate-800 p-1">
          <div className="text-[10px] text-slate-400">Window share</div>
          <div className="font-bold" title="Celestial share of guild tokens this week / guild share of the plan window">
            {s.windowShare.employeeOfCompanyPct}% / {Math.round(s.windowShare.company * 100)}%
          </div>
        </div>
      </div>
      <p className="text-[10px] text-slate-500">Token counts: {s.recentRuns[0]?.usageSource ?? "estimated"}.</p>
      <div>
        <div className="text-slate-400">Last output</div>
        <pre className="max-h-28 overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-1 text-[10px]" data-testid="panel-last-output">
          {s.lastOutput ?? "—"}
        </pre>
      </div>
      <div>
        <div className="text-slate-400">Recent runs</div>
        <ul data-testid="panel-runs">
          {s.recentRuns.map((r) => (
            <li key={r.id} className="text-[10px]">
              {new Date(r.startedAt).toLocaleTimeString()} · {r.outcome} · {r.tokensIn + r.tokensOut} tok ({r.usageSource}){r.tier ? ` · ${r.tier}` : ""}
            </li>
          ))}
          {s.recentRuns.length === 0 && <li className="text-[10px] text-slate-500">No runs yet.</li>}
        </ul>
      </div>
      <div>
        <div className="text-slate-400">Rolling summary (compaction)</div>
        {s.summaries.length === 0 ? (
          <p className="text-[10px] text-slate-500">No summary yet (written after a few runs).</p>
        ) : (
          <details open data-testid="panel-summary">
            <summary className="cursor-pointer text-[10px] text-slate-300">
              v{s.summaries[0]!.version} · {s.summaries[0]!.runCount} runs · {s.summaries[0]!.tokensCovered} tok covered
              {s.summaries.length > 1 ? ` · ${s.summaries.length - 1} earlier version(s)` : ""}
            </summary>
            <pre className="max-h-28 overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-1 text-[10px]">{s.summaries[0]!.content}</pre>
          </details>
        )}
      </div>
      <div className="border-t border-slate-700 pt-1">
        <div className="text-slate-400">
          Tools (off by default; only you can change this)
          {saving && <span data-testid="tools-saving"> · Saving…</span>}
        </div>
        {tools.map((t) => (
          <label key={t.name} className="flex items-center gap-1 text-[11px]" title={t.description}>
            <input type="checkbox" checked={(saving ?? e.toolAllowlist).includes(t.name)} disabled={saving !== undefined} onChange={(ev) => toggleTool(t.name, ev.target.checked)} data-testid={`tool-${t.name}`} />
            {t.name}
          </label>
        ))}
      </div>
      {import.meta.env.VITE_SHOW_EXTERNAL_ACTIONS === "1" && (
        <div className="border-t border-slate-700 pt-1">
          <div className="text-slate-400">Request an external action (goes to the inbox)</div>
          <div className="mt-1 flex gap-1">
            <select className="flex-1 rounded bg-slate-800 px-1 text-[11px]" value={action} onChange={(ev) => setAction(ev.target.value)} data-testid="panel-action-select">
              {EXTERNAL_ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
            <button type="button" className="rounded bg-rose-800 px-2 py-0.5 text-[11px]" onClick={() => void propose()} data-testid="panel-propose-action">
              Propose
            </button>
          </div>
          <input className="mt-1 w-full rounded bg-slate-800 px-1 py-0.5 text-[11px]" placeholder="Message (optional)" maxLength={2000} value={message} onChange={(ev) => setMessage(ev.target.value)} data-testid="panel-action-message" />
        </div>
      )}
      {msg && <p className="mt-1 text-[10px] text-slate-300">{msg}</p>}
    </div>
  );
}

/** Drawer width in CSS pixels; the hall camera frames the room in the canvas area it leaves free. */
export const DRAWER_WIDTH = 300;


/**
 * Employee details as a drawer over the right edge of the hall canvas (never over the inbox).
 * role="dialog"; Esc and × close it; focus moves in on open, Tab cycles inside, and focus returns to
 * where it was on close. Clicking elsewhere (e.g. the inbox) still works: the trap only holds Tab.
 */
export function EmployeeDrawer({ name, onClose, ...panel }: EmployeePanelProps & { name: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialog(ref, onClose);

  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={`${name} details`}
      tabIndex={-1}
      data-testid="employee-drawer"
      style={{ width: DRAWER_WIDTH }}
      className="guild-panel drawer-in pointer-events-auto absolute bottom-0 right-0 top-0 z-[220] max-w-[85%] overflow-y-auto rounded-xl outline-none"
    >
      <EmployeePanel {...panel} onClose={onClose} />
    </div>
  );
}
