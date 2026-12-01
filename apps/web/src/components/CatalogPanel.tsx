// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Persona catalog: import a pack (folder, zip, GitHub) through a preview, browse, remove. Pack text is untrusted and
// is only ever rendered as React text, never as HTML.
import { useCallback, useEffect, useState } from "react";
import { api, apiUpload, type CatalogPack, type CatalogPersona, type PackPreview } from "../api.js";

type Source = "folder" | "zip" | "github";

/** A field Guildhouse worked out itself rather than read from the pack. */
const Inferred = ({ on }: { on: boolean }) => (on ? <span className="ml-0.5 rounded bg-amber-900/70 px-0.5 text-[9px] text-amber-200" title="Inferred by Guildhouse, not stated by the pack">inferred</span> : null);

function PackImport({ onDone }: { onDone: () => void }) {
  const [source, setSource] = useState<Source>("folder");
  const [path, setPath] = useState("");
  const [url, setUrl] = useState("");
  const [ref, setRef] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<PackPreview | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [tools, setTools] = useState<Record<string, boolean>>({});
  const [override, setOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  const load = () =>
    run(async () => {
      const p = source === "folder" ? await api<PackPreview>("POST", "/catalog/preview", { source, path }) : source === "github" ? await api<PackPreview>("POST", "/catalog/preview", { source, url, ...(ref.trim() ? { ref: ref.trim() } : {}) }) : await apiUpload<PackPreview>(`/catalog/preview/zip?name=${encodeURIComponent(file!.name)}`, file!);
      setPreview(p);
      setPicked(new Set(p.personas.map((x) => x.slug)));
      setTools({});
      setOverride(false);
    });
  const doImport = () =>
    run(async () => {
      const acceptTools: Record<string, string[]> = {};
      for (const p of preview!.personas) {
        const accepted = p.tools.filter((t) => tools[`${p.slug}:${t}`]);
        if (accepted.length) acceptTools[p.slug] = accepted;
      }
      await api("POST", "/catalog/import", { previewId: preview!.id, personas: [...picked], acceptTools, ...(override ? { allowUnlicensed: true } : {}) });
      setPreview(null);
      setPath("");
      setUrl("");
      setRef("");
      setFile(null);
      onDone();
    });
  const ready = source === "folder" ? path.trim() : source === "github" ? url.trim() : file;
  const unlicensed = preview?.license.status === "missing";
  const m = preview?.manifest;
  const inferredMeta = (f: string) => Boolean(preview?.inferredManifest.includes(f));

  return (
    <section className="rounded border border-slate-700 p-2" aria-label="Import persona pack" data-testid="pack-import">
      <h3 className="text-sm font-bold">Import persona pack</h3>
      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]">
        {(["folder", "zip", "github"] as const).map((s) => (
          <label key={s} className="flex items-center gap-1">
            <input type="radio" name="pack-source" checked={source === s} onChange={() => setSource(s)} data-testid={`pack-source-${s}`} />
            {s === "folder" ? "Local folder" : s === "zip" ? ".zip file" : "GitHub repository"}
          </label>
        ))}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px]">
        {source === "folder" && <input className="min-w-64 flex-1 rounded bg-slate-800 px-1 py-0.5" placeholder="/absolute/path/to/pack" value={path} onChange={(e) => setPath(e.target.value)} data-testid="pack-path" />}
        {source === "zip" && <input type="file" accept=".zip" onChange={(e) => setFile(e.target.files?.[0] ?? null)} data-testid="pack-file" />}
        {source === "github" && (
          <>
            <input className="min-w-64 flex-1 rounded bg-slate-800 px-1 py-0.5" placeholder="https://github.com/owner/repo" value={url} onChange={(e) => setUrl(e.target.value)} data-testid="pack-url" />
            <input className="w-28 rounded bg-slate-800 px-1 py-0.5" placeholder="ref (default branch)" value={ref} onChange={(e) => setRef(e.target.value)} data-testid="pack-ref" />
          </>
        )}
        <button type="button" disabled={!ready || busy} className="rounded bg-sky-700 px-2 py-0.5 disabled:opacity-40" onClick={() => void load()} data-testid="pack-preview">
          {busy && !preview ? "Reading…" : "Preview"}
        </button>
      </div>
      {source === "github" && <p className="mt-1 text-[10px] text-slate-500">Downloads the public archive of that ref from GitHub, without credentials. This is the only network call the codex makes.</p>}
      {error && <p role="alert" className="mt-1 text-[11px] text-red-400" data-testid="pack-error">{error}</p>}

      {preview && m && (
        <div className="mt-2 space-y-1 border-t border-slate-700 pt-2 text-[11px]" data-testid="pack-preview-result">
          <div>
            <b data-testid="pack-name">{m.name}</b>
            <Inferred on={inferredMeta("name")} /> {m.version}
            <Inferred on={inferredMeta("version")} /> <span className="text-slate-400">· {preview.format === "v1" ? "format v1" : "mapped from agency-agents"}</span>
          </div>
          <div data-testid="pack-license">
            License: <b>{m.license ?? preview.license.detected ?? "none"}</b>
            <Inferred on={inferredMeta("license") && Boolean(m.license)} /> {preview.license.status === "ok" ? "(LICENSE file found, stored with the pack)" : preview.license.status === "declared-only" ? "(pack.json only, no LICENSE file)" : ""}
            {m.copyright && <span className="text-slate-400"> · {m.copyright}</span>}
          </div>
          {unlicensed && (
            <div role="alert" className="rounded border-2 border-red-500 bg-red-950 p-1.5" data-testid="pack-no-license">
              <b className="text-red-200">NO LICENSE FOUND.</b> Without a license you have no stated right to use, copy or adapt these personas. Import is refused by default.
              <label className="mt-1 flex items-center gap-1 font-bold text-red-200">
                <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} data-testid="pack-override" />I understand, and I have the right to use this pack
              </label>
            </div>
          )}
          {preview.duplicate && <p className="text-amber-300">This name and version is already in the codex. Remove it first to import it again.</p>}
          {preview.warnings.map((w) => (
            <p key={w} className="text-amber-300">⚠ {w}</p>
          ))}
          {preview.errors.length > 0 && (
            <details open data-testid="pack-errors">
              <summary className="cursor-pointer text-red-300">{preview.errors.length} file(s) could not be read</summary>
              <ul className="ml-3 list-disc">
                {preview.errors.map((e) => (
                  <li key={e.file}>
                    <code>{e.file}</code>: {e.message}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className="flex items-center gap-2">
            <b>{preview.personas.length} personas</b>
            <button type="button" className="text-sky-300 underline" onClick={() => setPicked(new Set(preview.personas.map((x) => x.slug)))}>all</button>
            <button type="button" className="text-sky-300 underline" onClick={() => setPicked(new Set())}>none</button>
            {preview.skipped > 0 && <span className="text-slate-500">{preview.skipped} other files skipped</span>}
          </div>
          <ul className="max-h-64 space-y-1 overflow-y-auto pr-1" data-testid="pack-personas">
            {preview.personas.map((p) => (
              <li key={p.slug} className="rounded border border-slate-800 p-1" data-testid={`pack-persona-${p.slug}`}>
                <label className="flex items-baseline gap-1">
                  <input
                    type="checkbox"
                    checked={picked.has(p.slug)}
                    onChange={(e) =>
                      setPicked((s) => {
                        const n = new Set(s);
                        if (e.target.checked) n.add(p.slug);
                        else n.delete(p.slug);
                        return n;
                      })
                    }
                    data-testid={`pack-pick-${p.slug}`}
                  />
                  <b>{p.name}</b>
                  <span className="text-slate-400">
                    — {p.role}
                    <Inferred on={p.inferred.includes("role")} /> · {p.tier}
                    <Inferred on={p.inferred.includes("tier")} /> · ~{p.promptTokens} tok/turn{p.trimmed ? " (trimmed in prompts)" : ""}
                  </span>
                </label>
                <p className="ml-4 text-[10px] text-slate-300">{p.description}</p>
                {p.tags.length > 0 && <p className="ml-4 text-[10px] text-slate-500">{p.tags.join(", ")}<Inferred on={p.inferred.includes("tags")} /></p>}
                {p.tools.length > 0 && (
                  <div className="ml-4 text-[10px]" data-testid={`pack-tools-${p.slug}`}>
                    <span className="text-amber-300">Suggested tools (off unless you accept them): </span>
                    {p.tools.map((t) => (
                      <label key={t} className="mr-2 inline-flex items-center gap-0.5">
                        <input type="checkbox" checked={Boolean(tools[`${p.slug}:${t}`])} onChange={(e) => setTools((s) => ({ ...s, [`${p.slug}:${t}`]: e.target.checked }))} data-testid={`pack-tool-${p.slug}-${t}`} />
                        {t}
                      </label>
                    ))}
                  </div>
                )}
                <details className="ml-4 text-[10px]">
                  <summary className="cursor-pointer text-slate-400">System prompt ({p.bodyChars} chars)</summary>
                  <pre className="max-h-24 overflow-auto whitespace-pre-wrap rounded bg-slate-900 p-1">{p.excerpt}</pre>
                </details>
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-2">
            <button type="button" disabled={busy || picked.size === 0 || (unlicensed && !override) || preview.duplicate} className="rounded bg-emerald-700 px-2 py-0.5 disabled:opacity-40" onClick={() => void doImport()} data-testid="pack-import-go">
              Import {picked.size} persona{picked.size === 1 ? "" : "s"}
            </button>
            <button type="button" className="text-slate-400" onClick={() => setPreview(null)}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}

export function CatalogPanel() {
  const [packs, setPacks] = useState<CatalogPack[]>([]);
  const [personas, setPersonas] = useState<CatalogPersona[]>([]);
  const [q, setQ] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const load = useCallback(async () => {
    const [p, c] = await Promise.all([api<CatalogPack[]>("GET", "/catalog/packs"), api<CatalogPersona[]>("GET", `/catalog/personas?q=${encodeURIComponent(q)}`)]);
    setPacks(p);
    setPersonas(c);
  }, [q]);
  useEffect(() => {
    const t = setTimeout(() => void load(), 150);
    return () => clearTimeout(t);
  }, [load]);
  const remove = async (id: string) => {
    const r = await api<{ attributionKept: boolean }>("DELETE", `/catalog/packs/${id}`);
    setMessage(r.attributionKept ? "Removed from the codex. A Celestial still uses a copy, so its license and attribution stay in app data." : "Pack removed.");
    await load();
  };
  return (
    <div className="h-full space-y-2 overflow-y-auto p-2" data-testid="catalog-panel">
      <PackImport onDone={() => void load()} />
      <section aria-label="Persona packs">
        <h3 className="text-sm font-bold">Packs ({packs.length})</h3>
        {message && <p className="text-[11px] text-slate-300">{message}</p>}
        {packs.length === 0 && <p className="text-[11px] text-slate-500">No packs yet. A sample is in packs/sample of this repository.</p>}
        <ul className="space-y-0.5 text-[11px]" data-testid="catalog-packs">
          {packs.map((p) => (
            <li key={p.id} className="flex items-center gap-2 rounded border border-slate-800 px-1.5 py-0.5">
              <b>{p.name}</b> {p.version}
              <span className={p.licenseStatus === "overridden" ? "font-bold text-red-400" : "text-slate-400"}>{p.licenseStatus === "overridden" ? "NO LICENSE" : (p.license ?? "license not identified")}</span>
              <span className="min-w-0 flex-1 truncate text-slate-500">{p.copyright}</span>
              <span className="text-slate-400">{p.personaCount} personas</span>
              <button type="button" className="text-red-300 underline" onClick={() => void remove(p.id)} aria-label={`Remove pack ${p.name}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section aria-label="Personas">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-bold">Personas</h3>
          <input className="flex-1 rounded bg-slate-800 px-1 py-0.5 text-[11px]" placeholder="Search by name, role or tag" value={q} onChange={(e) => setQ(e.target.value)} data-testid="catalog-search" />
        </div>
        <ul className="mt-1 space-y-0.5 text-[11px]" data-testid="catalog-personas">
          {personas.map((p) => (
            <li key={p.id} className="rounded border border-slate-800 px-1.5 py-0.5">
              <b>{p.name}</b> <span className="text-slate-400">— {p.role} · {p.tier}</span>
              <div className="truncate text-[10px] text-slate-400">{p.description}</div>
            </li>
          ))}
          {personas.length === 0 && packs.length > 0 && <li className="text-slate-500">No persona matches.</li>}
        </ul>
      </section>
    </div>
  );
}

/** Pick a catalog persona. The server copies it; later edits to the employee do not touch the catalog. */
export function PersonaPicker({ label, testId, onPick }: { label: string; testId: string; onPick: (personaId: string) => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [personas, setPersonas] = useState<CatalogPersona[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => void api<CatalogPersona[]>("GET", `/catalog/personas?q=${encodeURIComponent(q)}`).then(setPersonas).catch((e: Error) => setError(e.message)), 120);
    return () => clearTimeout(t);
  }, [open, q]);
  if (!open)
    return (
      <button type="button" className="text-[10px] text-sky-300 underline" onClick={() => setOpen(true)} data-testid={testId}>
        {label}
      </button>
    );
  return (
    <div className="mt-1 rounded border border-slate-700 p-1 text-[10px]">
      <div className="flex gap-1">
        <input className="min-w-0 flex-1 rounded bg-slate-800 px-1" placeholder="Search name, role or tag" value={q} onChange={(e) => setQ(e.target.value)} data-testid={`${testId}-search`} />
        <button type="button" className="text-slate-400" onClick={() => setOpen(false)} aria-label="Close persona list">✕</button>
      </div>
      {error && <p className="text-red-400">{error}</p>}
      {personas?.length === 0 && <p className="text-slate-500">Nothing in the codex{q ? " matches" : " yet: import a pack in Persona codex"}.</p>}
      <ul className="mt-0.5 max-h-32 overflow-y-auto">
        {personas?.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              className="w-full truncate rounded px-1 text-left hover:bg-slate-800"
              data-testid={`${testId}-option-${p.name.replace(/\s+/g, "-")}`}
              onClick={() =>
                void onPick(p.id)
                  .then(() => setOpen(false))
                  .catch((e: Error) => setError(e.message))
              }
            >
              <b>{p.name}</b> <span className="text-slate-400">— {p.role}{p.toolsAccepted.length ? ` · tools: ${p.toolsAccepted.join(", ")}` : ""}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
