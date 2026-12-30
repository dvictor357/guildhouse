// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { flushSync } from "react-dom";
import { api, type CovenantEvent, type Employee, type InboxItem, type LiveStatus, type PortfolioCompany, type Task, type Usage } from "./api.js";
import { CatalogPanel } from "./components/CatalogPanel.js";
import { MemoryPanel } from "./components/MemoryPanel.js";
import { DRAWER_WIDTH, EmployeeDrawer } from "./components/EmployeePanel.js";
import { Inbox } from "./components/Inbox.js";
import { HallScene, Roster } from "./components/HallScene.js";
import { QuestModal } from "./components/QuestModal.js";
import { QuestBoard } from "./components/QuestBoard.js";
import { TaskBoard, columnFor } from "./components/TaskBoard.js";
import { Timeline } from "./components/Timeline.js";
import { SettingsPanel } from "./components/SettingsPanel.js";
import { UsagePanel } from "./components/UsagePanel.js";
import { LEDGER_BAR, GAP, TOP_STRIP, useShell, type Surface } from "./components/useShell.js";
import { WorkspaceModal } from "./components/WorkspaceModal.js";
import { updateRunProgress, type RunProgressByHero } from "./runProgress.js";

/** Live mode switch: disabled unless the server allows live (GUILDHOUSE_ALLOW_LIVE=1) and the transport is signed in. */
const LIVE_RETRY_MS = 3000;

function LiveToggle({ live, onChange, onSettings }: { live: LiveStatus | null; onChange: () => void; onSettings: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enabled = Boolean(live?.allowed && (live.canEnable || live.active));
  const codex = live?.transport === "codex";
  const local = live?.transport === "local";
  const ready = local ? "Local model ready: Guildhouse sends prompts only to this machine" : live?.account?.planType ? `Signed in with ChatGPT (${live.account.planType})` : "Signed in with ChatGPT";
  const title = !live ? "loading" : !live.allowed ? (live.reason ?? "Live mode is off: the server was started without GUILDHOUSE_ALLOW_LIVE=1") : (live.reason ?? ready);
  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/live", { enabled: !live?.active });
      onChange();
    } catch (e) {
      setError(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  if (local && live.requireLive) {
    return (
      <div className={live.active ? "text-slate-300" : "text-amber-300"} title={live.reason ?? ready} data-testid="live-toggle-label">
        {live.active ? "Local model ready" : live.allowed ? (
          <button type="button" className="underline" onClick={onSettings}>Local model server not ready: see Settings</button>
        ) : "Local model disabled: see Settings"}
      </div>
    );
  }
  return (
    <label className="flex items-center gap-1 text-[10px] text-slate-300" title={title} data-testid="live-toggle-label">
      <input type="checkbox" checked={Boolean(live?.active)} disabled={!enabled || busy} onChange={() => void toggle()} data-testid="live-toggle" />
      Live ({local ? "Local model" : codex ? "Codex" : "ChatGPT"}){live?.account?.signedIn ? ` · ${local ? "ready" : (live.account.planType ?? "signed in")}` : ""}
      {live?.allowed && live.account && !live.account.signedIn && (local ? <span className="text-amber-300">Local model server not ready: see Settings</span> : codex ? <span className="text-amber-300">Run `codex login` in a terminal</span> : <button type="button" className="text-amber-300 underline" onClick={onSettings}>Sign in: Settings</button>)}
      {error && <span className="text-red-400">{error}</span>}
    </label>
  );
}

// Backfill can land after live events. Event IDs, not arrival order, define the run's lifecycle.
function mergeEvents(history: CovenantEvent[], live: CovenantEvent[]): CovenantEvent[] {
  const byId = new Map(history.map((e) => [e.id, e]));
  for (const e of live) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-400);
}

export function App() {
  const [portfolio, setPortfolio] = useState<PortfolioCompany[]>([]);
  const [companyId, setCompanyId] = useState<string | null>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [events, setEvents] = useState<CovenantEvent[]>([]);
  const [progressByHero, setProgressByHero] = useState<RunProgressByHero>(() => new Map());
  const [selectedEmployee, setSelectedEmployee] = useState<string | null>(null);
  const [hoveredEmployee, setHoveredEmployee] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [connected, setConnected] = useState(false);
  const [tab, setTab] = useState<"hall" | "memory" | "catalog" | "settings">("hall");
  const [live, setLive] = useState<LiveStatus | null>(null);
  const [picking, setPicking] = useState(false);
  const [board, setBoard] = useState(false);
  const [questing, setQuesting] = useState(false);
  const shell = useShell();
  const toggles = useRef<Partial<Record<Surface, HTMLButtonElement | null>>>({});
  // A failed read keeps the last status: one 503 must not swap the transport label, or unmount the local-model recheck.
  const loadLive = useCallback(
    () =>
      void api<LiveStatus>("GET", "/live")
        .then(setLive)
        .catch(() => undefined),
    [],
  );
  // Until a first read succeeds there is no last status to keep, so keep asking.
  const liveLoaded = live !== null;
  const localStartup = live?.transport === "local" && live.requireLive && live.allowed;
  useEffect(() => {
    const t = setTimeout(loadLive, 0);
    const retry = localStartup ? setInterval(loadLive, 5000) : liveLoaded ? null : setInterval(loadLive, LIVE_RETRY_MS);
    return () => {
      clearTimeout(t);
      if (retry) clearInterval(retry);
    };
  }, [loadLive, liveLoaded, localStartup]);
  const companyRef = useRef<string | null>(null);
  useEffect(() => {
    companyRef.current = companyId;
  }, [companyId]);

  const refresh = useCallback(async () => {
    const [p, ib, u] = await Promise.all([api<PortfolioCompany[]>("GET", "/portfolio"), api<InboxItem[]>("GET", "/inbox"), api<Usage>("GET", "/usage")]);
    const cid = companyRef.current ?? p.find((c) => c.status === "active")?.id ?? null;
    const [e, t] = cid ? await Promise.all([api<Employee[]>("GET", `/companies/${cid}/employees`), api<Task[]>("GET", `/companies/${cid}/tasks`)]) : [[], []];
    // The owner picked another company while this was loading: their pick wins, and it starts its own refresh.
    if (companyRef.current !== null && cid !== companyRef.current) return;
    setPortfolio(p);
    setInbox(ib);
    setUsage(u);
    if (cid !== companyRef.current) {
      companyRef.current = cid;
      setCompanyId(cid);
    }
    setEmployees(e);
    setTasks(t);
    setVersion((v) => v + 1);
  }, []);

  // Read the selected guild's recent events even if other guilds filled the global log.
  useEffect(() => {
    const scope = companyId ? `&companyId=${encodeURIComponent(companyId)}` : "";
    void api<CovenantEvent[]>("GET", `/events?limit=200${scope}`).then((history) => {
      setEvents((live) => mergeEvents(history, live));
      setProgressByHero((current) => updateRunProgress(current, history));
    });
  }, [companyId]);
  // (re)load whenever the selected company changes; state is set in the async callback
  useEffect(() => {
    const t = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(t);
  }, [companyId, refresh]);

  // live: SSE drives every status change (no polling of sprite state)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const es = new EventSource("/api/events/stream");
    es.addEventListener("ready", () => setConnected(true));
    es.onerror = () => setConnected(false);
    es.addEventListener("covenant", (msg) => {
      const e = JSON.parse((msg as MessageEvent<string>).data) as CovenantEvent;
      setEvents((prev) => e.id > (prev.at(-1)?.id ?? 0) ? [...prev.slice(-399), e] : mergeEvents(prev, [e]));
      if (e.type === "run.progress" || e.type === "run.started" || e.type === "employee.status") {
        setProgressByHero((current) => updateRunProgress(current, [e]));
      }
      if (e.type === "run.progress") return; // progress does not change any REST snapshot
      if (e.type === "employee.status" && e.companyId === companyRef.current) {
        const status = (e.data as { status: Employee["status"] }).status;
        setEmployees((prev) => prev.map((x) => (x.id === e.entityId ? { ...x, status } : x)));
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 120);
    });
    return () => {
      es.close();
      if (timer) clearTimeout(timer);
    };
  }, [refresh]);

  const names = useMemo(() => new Map(portfolio.flatMap((c) => c.employees.map((e) => [e.id, e.name] as const))), [portfolio]);
  const company = portfolio.find((c) => c.id === companyId);
  const companyEvents = useMemo(() => events.filter((e) => !companyId || e.companyId === companyId || e.companyId === null), [events, companyId]);
  const activeProgress = useMemo(() => {
    const labels = new Map<string, string>();
    for (const e of employees) {
      if (e.status !== "thinking" && e.status !== "working") continue;
      const label = progressByHero.get(e.id)?.label;
      if (label) labels.set(e.id, label);
    }
    return labels;
  }, [progressByHero, employees]);
  // "!" badge → the employee's pending item in the Owner Inbox
  const openItem = (item?: InboxItem) => {
    flushSync(() => shell.set("right", true)); // a collapsed inbox cannot take focus
    const el = item ? document.getElementById(`inbox-item-${item.id}`) : document.getElementById("owner-inbox");
    el?.click();
    el?.scrollIntoView({ block: "nearest" });
    el?.focus();
  };
  const force = async (window: "5h" | "weekly", pct: number) => {
    await api("POST", "/dev/mock/limits", { window, usedPct: pct });
    await refresh();
  };

  const selected = employees.find((e) => e.id === selectedEmployee);
  const closeDrawer = useCallback(() => setSelectedEmployee(null), []);

  /** Esc inside a surface collapses it and gives focus back to its toggle. Dialogs handle their own Esc. */
  const escCloses = (surface: Surface) => (e: ReactKeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    shell.set(surface, false);
    toggles.current[surface]?.focus();
  };
  const pickTab = (t: typeof tab) => {
    setTab(t);
    if (!shell.wide) shell.set("left", false); // the panel opens in the scene area the menu floats over
  };
  const leftOpen = shell.isOpen("left");
  const rightOpen = shell.isOpen("right");
  const bottomOpen = shell.isOpen("bottom");
  const showRoster = tab === "hall" && (shell.wide || (!leftOpen && !rightOpen && !bottomOpen));
  const hasPortraitBar = showRoster && employees.length > 0;
  const rail = hasPortraitBar && shell.wide && !leftOpen;
  const pending = inbox.find(item => item.companyId === companyId);
  const showReview = showRoster && shell.wide && pending && !leftOpen && !rightOpen && !selected;
  const insets = useMemo(() => rail ? {
    ...shell.insets, left: 222, right: showReview ? 222 : shell.insets.right,
  } : hasPortraitBar ? { ...shell.insets, top: TOP_STRIP + 80 } : shell.insets, [rail, showReview, hasPortraitBar, shell.insets]);
  const narrowSide = "min(320px, 85vw)";

  // One full-viewport scene. Everything else is a DOM sibling above it, never a child of the canvas element, so
  // pointer and wheel input on the UI cannot reach the camera. Wide: surfaces sit beside the room. Narrow: one at a time.
  return (
    <div className="fixed inset-0 overflow-hidden" data-testid="shell">
      <section aria-label="Guild hall" className="absolute inset-0" data-testid="hall-cell">
        <HallScene
          employees={employees}
          tasks={tasks}
          activeProgress={activeProgress}
          selectedId={selectedEmployee}
          hoveredId={hoveredEmployee}
          insetRight={selected ? DRAWER_WIDTH : 0}
          shell={insets}
          onSelect={setSelectedEmployee}
          onHover={setHoveredEmployee}
          onOpenInbox={(id) => openItem(inbox.find((a) => a.proposedBy === id))}
        />
      </section>

      {showRoster && !shell.wide && company && !selected && (
        <div className="hall-caption pointer-events-none absolute inset-x-0 z-[60] text-center">
          <h1>Guild hall</h1>
          <p className="mt-1 truncate px-6 text-sm text-slate-400">{company.name}</p>
        </div>
      )}
      {showReview && (
        <aside className="review-note">
          <h2>◇ Needs review</h2>
          <p>{pending.kind === "org_plan" ? "Approve guild roster" : pending.summary}</p>
          <button className="guild-gold" onClick={() => openItem(pending)}>Open inbox →</button>
        </aside>
      )}

      {hasPortraitBar && (
        <Roster rail={rail} bottom={insets.bottom} employees={employees} tasks={tasks} selectedId={selectedEmployee} onSelect={setSelectedEmployee} onHover={setHoveredEmployee} left={shell.insets.left} right={insets.right} top={TOP_STRIP} />
      )}

      <header className="hall-header pointer-events-none absolute inset-x-0 top-0 z-[210] flex items-center justify-between gap-2" style={{ height: TOP_STRIP, paddingInline: GAP }}>
        <button
          ref={(el) => {
            toggles.current.left = el;
          }}
          type="button"
          className="guild-chip pointer-events-auto inline-flex min-h-8 shrink-0 items-center gap-2 rounded-md px-3 text-xs"
          aria-expanded={leftOpen}
          aria-controls="guild-menu"
          data-testid="menu-toggle"
          onClick={() => shell.set("left", !leftOpen)}
        >
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25">
            <path d="M2 4h12M2 8h12M2 12h12" />
          </svg>
          <span className="guild-wordmark">Guildhouse</span>
        </button>
        <button className="guild-switch pointer-events-auto" aria-haspopup="dialog" onClick={() => { setSelectedEmployee(null); setPicking(true); }}>{company?.name ?? "Choose guild"} ▾</button>
        {usage?.adapter === "mock" && live && !live.requireLive && (
          <span className="guild-chip min-w-0 truncate rounded px-2 py-0.5 text-[11px] text-amber-200" role="status" title="Mock adapter · simulated activity" data-testid="mock-badge">
            Simulated<span className="hidden sm:inline"> · mock adapter</span>
          </span>
        )}
        <button
          ref={(el) => {
            toggles.current.right = el;
          }}
          type="button"
          className="guild-chip pointer-events-auto inline-flex min-h-8 shrink-0 items-center gap-2 rounded-md px-3 text-xs"
          aria-expanded={rightOpen}
          aria-controls="guild-inbox"
          data-testid="inbox-toggle"
          onClick={() => shell.set("right", !rightOpen)}
        >
          Inbox <span className={inbox.length ? "font-bold text-amber-300" : "text-slate-400"}>{inbox.length}</span>
        </button>
      </header>

      <nav
        id="guild-menu"
        aria-label="Guild menu"
        hidden={!leftOpen}
        onKeyDown={escCloses("left")}
        className="guild-panel absolute z-[200] flex flex-col gap-4 overflow-y-auto rounded-xl p-3"
        style={{ left: GAP, top: TOP_STRIP, bottom: insets.bottom, width: shell.wide ? shell.leftWidth : narrowSide }}
        data-testid="left-menu"
      >
        <button type="button" aria-haspopup="dialog" className="flex w-full items-center justify-between gap-2 rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-left text-sm" onClick={() => (setSelectedEmployee(null), setPicking(true))} data-testid="workspace-trigger">
          <span className="min-w-0">
            <span className="block text-[10px] text-slate-400">Your guild</span>
            <span className="block truncate font-bold">{company?.name ?? "None yet"}</span>
          </span>
          <span aria-hidden>▾</span>
        </button>
        <div className="text-[11px] text-slate-400">
          <div>{connected ? "● connected" : "○ offline"} · {live?.active ? `live: ${live.transport ?? live.adapter}` : !live ? "checking model" : live.requireLive ? "quests paused" : "mock mode"}</div>
          <LiveToggle live={live} onChange={() => (loadLive(), void refresh())} onSettings={() => pickTab("settings")} />
          {!company && <p>No guild yet: run corepack pnpm seed:demo</p>}
          {employees.length === 0 && inbox.some((item) => item.companyId === companyId && item.kind === "org_plan") && <p className="text-amber-300">Approve the guild roster in the inbox to start quests.</p>}
        </div>
        <div role="tablist" aria-label="Guild view" aria-orientation="vertical" className="flex flex-col gap-1 text-xs">
          {(["hall", "memory", "catalog", "settings"] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} className="guild-tab min-h-8 rounded-md px-3 text-left" onClick={() => pickTab(t)} data-testid={`tab-${t}`}>
              {{ hall: "Guild hall", memory: "Archives", catalog: "Persona codex", settings: "Settings" }[t]}
            </button>
          ))}
        </div>
        <UsagePanel usage={usage} live={live} companyId={companyId} onForce={(w, p) => void force(w, p)} onResume={() => void api("POST", "/live/resume").then(() => (loadLive(), refresh()))} />
      </nav>

      <aside
        id="guild-inbox"
        aria-label="Inbox"
        hidden={!rightOpen}
        onKeyDown={escCloses("right")}
        className="guild-panel absolute z-[200] rounded-xl p-3"
        style={{ right: GAP, top: TOP_STRIP, bottom: insets.bottom, width: shell.wide ? shell.rightWidth : narrowSide }}
        data-testid="right-drawer"
      >
        <Inbox items={inbox} onChanged={() => void refresh()} keysActive={rightOpen && !board && !picking && !questing && !selected} />
      </aside>

      <section aria-label="Quest ledger" onKeyDown={escCloses("bottom")} className="guild-panel absolute z-[205] flex flex-col overflow-hidden rounded-xl" style={{ left: GAP, right: GAP, bottom: GAP, height: bottomOpen ? (shell.wide ? shell.ledgerHeight : "45vh") : LEDGER_BAR }} data-testid="bottom-drawer">
        <div className="guild-dock">
          <button
            ref={(el) => {
              toggles.current.bottom = el;
            }}
            type="button"
            className="flex shrink-0 items-center justify-between px-3 text-left text-xs"
            style={{ height: LEDGER_BAR }}
            aria-expanded={bottomOpen}
            aria-controls="guild-ledger"
            data-testid="ledger-toggle"
            onClick={() => shell.set("bottom", !bottomOpen)}
          >
            <span>Quest ledger</span>
            <span aria-hidden>{bottomOpen ? "▾" : "▴"}</span>
          </button>
          <button className="board-trigger" onClick={() => setBoard(true)} aria-haspopup="dialog">⚔ Quest Board</button>
          <div className="quest-counts">
            {(["queued", "running", "blocked", "done"] as const).map((state) => (
              <span key={state}>{tasks.filter(t => columnFor(t.state) === state).length} {state}</span>
            ))}
          </div>
          {companyId && <button className="guild-gold" data-testid="new-quest" onClick={() => setQuesting(true)}>+ New quest</button>}
        </div>
        <div id="guild-ledger" hidden={!bottomOpen} className={`min-h-0 flex-1 gap-2 px-3 pb-3 ${bottomOpen ? "grid grid-cols-1 overflow-y-auto sm:grid-cols-2" : ""}`}>
          <div className="min-h-[120px] min-w-0 rounded-md border border-slate-800 p-2">
            <TaskBoard tasks={tasks} names={names} />
          </div>
          <div className="min-h-[120px] min-w-0 rounded-md border border-slate-800 p-2">
            <Timeline events={companyEvents} names={names} />
          </div>
        </div>
      </section>

      {/* the part of the scene no surface covers: panels and the Celestial details open here, clicks elsewhere reach the room */}
      <div className="pointer-events-none absolute" style={{ left: insets.left, right: insets.right, top: insets.top, bottom: insets.bottom }} data-testid="free-area">
        {tab !== "hall" && (
          <div className="pointer-events-auto absolute inset-0 z-[190] overflow-hidden rounded border border-slate-700 bg-slate-950">
            {tab === "memory" && companyId && <MemoryPanel companyId={companyId} version={version} />}
            {tab === "catalog" && <CatalogPanel />}
            {tab === "settings" && <SettingsPanel live={live} onChanged={() => (loadLive(), void refresh())} />}
          </div>
        )}
        {selected && companyId && <EmployeeDrawer key={selected.id} name={selected.name} companyId={companyId} employeeId={selected.id} status={selected.status} progressLabel={activeProgress.get(selected.id)} version={version} onClose={closeDrawer} />}
      </div>

      {board && <QuestBoard key={companyId} guild={company?.name} tasks={tasks} employees={employees} onClose={() => setBoard(false)} onNew={companyId ? () => setQuesting(true) : undefined} />}
      {questing && companyId && <QuestModal companyId={companyId} employees={employees} onCreated={() => { setBoard(false); void refresh(); }} onClose={() => setQuesting(false)} />}
      {picking && <WorkspaceModal companies={portfolio} selectedId={companyId} onSelect={(id) => {
        if (id !== companyId) {
          companyRef.current = id;
          setTasks([]);
          setEmployees([]);
          setCompanyId(id);
        }
        setSelectedEmployee(null);
        setPicking(false);
      }} onClose={() => setPicking(false)} />}
    </div>
  );
}
