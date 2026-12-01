// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { visualFor } from "@covenant-hq/hall";
import type { PortfolioCompany } from "../api.js";

export function Portfolio({ companies, selectedId, onSelect }: { companies: PortfolioCompany[]; selectedId: string | null; onSelect: (id: string) => void }) {
  return (
    <nav aria-label="Portfolio" className="grid gap-2 sm:grid-cols-2" data-testid="portfolio">
      {companies.map((c) => (
        <button
          key={c.id}
          type="button"
          onClick={() => onSelect(c.id)}
          className={`min-w-0 rounded border px-2 py-1 text-left text-xs ${selectedId === c.id ? "border-amber-300 bg-slate-800" : "border-slate-700 bg-slate-900"}`}
          data-testid={`company-${c.slug}`}
        >
          <div className="flex items-center justify-between">
            <span className="font-bold">{c.name}</span>
            <span className={c.inboxCount ? "text-amber-300" : "text-slate-500"} data-testid={`company-inbox-${c.slug}`}>
              {c.inboxCount}✉
            </span>
          </div>
          {/* mini hall thumbnail: one pixel per employee, colored by status */}
          <div className="my-1 flex h-3 items-center gap-0.5 rounded bg-amber-900/40 px-1" aria-hidden>
            {c.employees.map((e) => (
              <span key={e.id} className="inline-block h-2 w-2" style={{ background: visualFor(e.status).ring }} title={`${e.name}: ${visualFor(e.status).text}`} />
            ))}
          </div>
          <div className="flex justify-between text-[10px] text-slate-400">
            <span>goal {c.goalPct}%</span>
            <span>share {Math.round(c.windowShare * 100)}%</span>
            <span className={c.guard === "ok" ? "" : c.guard === "warn" ? "text-amber-300" : "text-red-400"}>{c.guard === "ok" ? "limits ok" : c.guard === "warn" ? "high only" : "paused"}</span>
          </div>
        </button>
      ))}
    </nav>
  );
}
