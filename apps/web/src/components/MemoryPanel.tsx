// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { useEffect, useState } from "react";
import { api, type MemoryView, type ScoreItem } from "../api.js";

const STATUS_STYLE: Record<string, string> = {
  approved: "border-emerald-600 text-emerald-300",
  proposed: "border-sky-600 text-sky-300",
  superseded: "border-slate-600 text-slate-400 line-through decoration-slate-500",
  rejected: "border-slate-700 text-slate-500",
};

function DecisionCard({ d, titles }: { d: ScoreItem; titles: Map<string, string> }) {
  return (
    <li className="rounded border border-slate-700 bg-slate-900 p-1.5 text-xs" data-testid="memory-decision" data-status={d.status} data-title={d.title}>
      <div className="flex items-center justify-between gap-1">
        <b className={d.status === "superseded" ? "text-slate-400" : ""}>{d.title}</b>
        <span className={`rounded border px-1 text-[10px] ${STATUS_STYLE[d.status] ?? ""}`} data-testid="memory-decision-status">
          {d.status}
        </span>
      </div>
      <div>
        Selected: <span className="text-amber-200">{d.text}</span>
      </div>
      {d.rationale && <div className="text-[11px] text-slate-300">Why: {d.rationale}</div>}
      {d.alternatives.length > 0 && <div className="text-[10px] text-slate-400">Alternatives: {d.alternatives.join(" · ")}</div>}
      {d.dissent.length > 0 && (
        <div className="text-[10px] text-rose-300">
          Dissent: {d.dissent.map((x) => `${x.by}: ${x.note}`).join(" | ")}
        </div>
      )}
      {d.evidence.length > 0 && (
        <ul className="ml-3 list-disc text-[10px] text-slate-400">
          {d.evidence.map((e) => (
            <li key={e.recordId}>
              {e.stance}: {e.title}
              {e.quote ? ` — “${e.quote}”` : ""} {e.digest ? <span className="text-slate-500">sha256:{e.digest.slice(0, 10)}</span> : null}
            </li>
          ))}
        </ul>
      )}
      {d.supersededById && <div className="text-[10px] text-slate-400">Superseded by: {titles.get(d.supersededById) ?? d.supersededById}</div>}
      {d.supersedesId && <div className="text-[10px] text-slate-400">Supersedes: {titles.get(d.supersedesId) ?? d.supersedesId}</div>}
    </li>
  );
}

export function MemoryPanel({ companyId, version }: { companyId: string; version: number }) {
  const [mem, setMem] = useState<MemoryView | null>(null);
  const [q, setQ] = useState("");
  const [answer, setAnswer] = useState<{ question: string; decisions: ScoreItem[] } | null>(null);
  const [source, setSource] = useState<{ id: string; title: string; content: string; contentHash: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api<MemoryView>("GET", `/companies/${companyId}/memory`)
      .then((m) => live && setMem(m))
      .catch((e: unknown) => live && setError(String((e as Error).message)));
    return () => {
      live = false;
    };
  }, [companyId, version]);

  const ask = async () => {
    setError(null);
    try {
      setAnswer(await api("GET", `/companies/${companyId}/memory/search?q=${encodeURIComponent(q)}`));
    } catch (e) {
      setError(String((e as Error).message));
    }
  };
  const openSource = async (id: string) => setSource(await api("GET", `/companies/${companyId}/memory/sources/${id}`));

  if (!mem) return <p className="p-2 text-xs text-slate-400">{error ?? "Loading archives…"}</p>;
  const titles = new Map(mem.decisions.map((d) => [d.id, d.title]));
  const active = mem.decisions.filter((d) => d.status === "approved" || d.status === "proposed");
  const history = mem.decisions.filter((d) => d.status === "superseded" || d.status === "rejected");
  return (
    <div className="grid h-full min-h-0 grid-cols-1 gap-2 overflow-y-auto p-2 text-xs wrap-anywhere md:grid-cols-2" data-testid="memory-panel">
      <section aria-label="Decisions" className="space-y-1">
        <form
          className="flex gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (q.trim()) void ask();
          }}
        >
          <input className="flex-1 rounded bg-slate-800 px-1 py-0.5" placeholder="Why did we decide …?" value={q} onChange={(e) => setQ(e.target.value)} data-testid="memory-search" />
          <button type="submit" className="rounded bg-sky-700 px-2" data-testid="memory-search-btn">
            Ask
          </button>
        </form>
        {answer && (
          <div className="rounded border border-sky-800 p-1" data-testid="memory-answer">
            <div className="text-[11px] text-slate-400">“{answer.question}”</div>
            {answer.decisions.length === 0 ? <p className="text-slate-500">No archived decision answers this.</p> : <ul className="space-y-1">{answer.decisions.map((d) => <DecisionCard key={d.id} d={d} titles={titles} />)}</ul>}
          </div>
        )}
        <h3 className="font-bold">Active decisions ({active.length})</h3>
        <ul className="space-y-1" data-testid="memory-active">
          {active.map((d) => (
            <DecisionCard key={d.id} d={d} titles={titles} />
          ))}
          {active.length === 0 && <li className="text-slate-500">Celestials can propose decisions for your approval in the inbox.</li>}
        </ul>
        <h3 className="font-bold">History ({history.length})</h3>
        <ul className="space-y-1" data-testid="memory-history">
          {history.map((d) => (
            <DecisionCard key={d.id} d={d} titles={titles} />
          ))}
        </ul>
      </section>
      <section aria-label="Claims and sources" className="space-y-1">
        <h3 className="font-bold">Claims ({mem.claims.length})</h3>
        <ul className="space-y-1" data-testid="memory-claims">
          {mem.claims.map((c) => (
            <li key={c.id} className="rounded border border-slate-700 p-1">
              <div>{c.text}</div>
              <div className="text-[10px] text-slate-400">
                “{c.quote}” —{" "}
                <button type="button" className="text-sky-300 underline" onClick={() => void openSource(c.sourceId)} data-testid="claim-source-link">
                  {mem.sources.find((s) => s.id === c.sourceId)?.title ?? c.sourceId}
                </button>
              </div>
            </li>
          ))}
          {mem.claims.length === 0 && <li className="text-slate-500">No claims. A claim must quote its source verbatim.</li>}
        </ul>
        <h3 className="font-bold">Sources ({mem.sources.length})</h3>
        <ul className="space-y-0.5">
          {mem.sources.map((s) => (
            <li key={s.id}>
              <button type="button" className="text-sky-300 underline" onClick={() => void openSource(s.id)}>
                {s.title}
              </button>{" "}
              <span className="text-[10px] text-slate-500">
                {s.kind} · {s.byteSize} B · sha256:{s.contentHash.slice(0, 10)}
              </span>
            </li>
          ))}
        </ul>
        {source && (
          <div className="rounded border border-slate-600 p-1" data-testid="memory-source">
            <div className="flex justify-between">
              <b>{source.title}</b>
              <button type="button" className="text-slate-400" onClick={() => setSource(null)} aria-label="Close source">
                ✕
              </button>
            </div>
            <div className="text-[10px] text-slate-500">sha256 {source.contentHash} (immutable)</div>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap text-[10px]">{source.content}</pre>
          </div>
        )}
        {error && <p className="text-red-400">{error}</p>}
      </section>
    </div>
  );
}
