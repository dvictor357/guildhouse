// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { useRef, useState } from "react";
import { api, type PortfolioCompany } from "../api.js";
import { Portfolio } from "./Portfolio.js";
import { useDialog } from "./useDialog.js";

function NewCompany({ open, onCancel, onCreated }: { open: boolean; onCancel: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const create = async () => {
    setError(null);
    setBusy(true);
    try {
      const c = await api<{ id: string }>("POST", "/companies", { slug, name, mission: "" });
      const g = await api<{ id: string }>("POST", `/companies/${c.id}/goals`, { title: goal });
      await api("POST", `/companies/${c.id}/org-proposals`, { goalId: g.id });
      onCreated(c.id);
    } catch (err) {
      setError(String((err as Error).message));
    } finally {
      setBusy(false);
    }
  };
  if (!open) return null;
  return (
    <form className="space-y-5" onSubmit={(e) => {
      e.preventDefault();
      if (!busy && slug && goal.trim()) void create();
    }}>
      <label className="block">
        <span className="mb-1 block text-sm font-medium">Guild name</span>
        <input className="charter-field w-full rounded-md px-3 py-2 text-base" autoFocus required value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="block">
        <span className="mb-1 block text-sm font-medium">Measurable goal</span>
        <textarea className="charter-field w-full resize-y rounded-md px-3 py-2 text-base" required rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} />
      </label>
      {error && <p role="alert" className="text-sm text-[#7a242b]">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#a48860] pt-4">
        <button type="button" className="min-h-10 rounded-md px-2 text-sm underline decoration-[#9c805a] underline-offset-4" onClick={onCancel}>
          Back to guilds
        </button>
        <button type="submit" disabled={busy || !slug || !goal.trim()} className="charter-submit ml-auto inline-flex min-h-12 items-center gap-2 rounded-md px-2 text-sm font-semibold">
          <span>{busy ? "Preparing roster…" : "Propose guild roster"}</span>
          <img src="/assets/guildhouse/charter-seal.webp" alt="" width={56} height={56} className="charter-seal h-14 w-14 shrink-0" />
        </button>
      </div>
    </form>
  );
}

/** Pick or create a guild. Looks like a dropdown from the menu, but is a real modal: it has a form in it. */
export function WorkspaceModal({ companies, selectedId, onSelect, onClose }: { companies: PortfolioCompany[]; selectedId: string | null; onSelect: (id: string) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [registering, setRegistering] = useState(false);
  useDialog(ref, onClose);
  return (
    <div className="absolute inset-0 z-[300] flex items-start justify-center bg-slate-950/70 p-4 pt-[10vh]" data-testid="workspace-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="workspace-title" tabIndex={-1} data-testid="workspace-modal" className={`max-h-[80vh] w-full max-w-lg overflow-y-auto outline-none ${registering ? "guild-charter" : "guild-panel space-y-3 rounded-lg p-4"}`}>
        <div className={registering ? "guild-charter-page" : ""}>
          <div className="flex items-center justify-between gap-2">
            <h2 id="workspace-title" className={registering ? "guild-charter-title" : "guild-heading"}>
              {registering ? "Found a guild" : "Choose a guild"}
            </h2>
            {!registering && (
              <button type="button" className="min-h-10 min-w-10 rounded-md text-current opacity-75 hover:opacity-100" aria-label="Close" onClick={onClose}>
                ✕
              </button>
            )}
          </div>
          {registering && <p className="mt-2 mb-5 text-sm text-[#5c462f]">Name your guild and set the goal its Celestials will work toward.</p>}
          <NewCompany open={registering} onCancel={() => { setRegistering(false); ref.current?.focus(); }} onCreated={onSelect} />
        </div>
        {!registering && (
          <>
            {companies.length > 0 && <Portfolio companies={companies} selectedId={selectedId} onSelect={onSelect} />}
            <button type="button" className="guild-chip min-h-10 w-full rounded-md px-3 text-sm text-amber-200" onClick={() => setRegistering(true)} data-testid="new-company">
              Found a guild
            </button>
          </>
        )}
      </div>
    </div>
  );
}
