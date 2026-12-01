// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type BoundAction, type InboxItem, type RecentAction } from "../api.js";
import { PersonaPicker } from "./CatalogPanel.js";
import { useDialog } from "./useDialog.js";

type ProposedEmployee = { key: string; name: string; role: string; persona: { voice: string; values: string; dont: string } };

type ProposalView = { employees?: ProposedEmployee[]; firstTasks?: Array<{ assignee: string; title: string; priority: string }>; usageEstimate?: { totalTokens?: number } };

function OrgPlanEditor({ item, onSaved }: { item: InboxItem; onSaved: () => void }) {
  const proposal = item.payload.proposal as ProposalView | undefined;
  const employees = proposal?.employees ?? [];
  const tasks = proposal?.firstTasks ?? [];
  const pins = (item.payload.pinned ?? {}) as Record<string, { catalog?: { personaSource: { personaName: string; license: string } } }>;
  const [draft, setDraft] = useState<Record<string, ProposedEmployee["persona"]>>(() => Object.fromEntries(employees.map((e) => [e.key, { ...e.persona }])));
  const [error, setError] = useState<string | null>(null);
  const dirty = employees.filter((e) => JSON.stringify(e.persona) !== JSON.stringify(draft[e.key]));

  const save = async () => {
    setError(null);
    const pinned = Object.fromEntries(dirty.map((e) => [e.key, { persona: draft[e.key] }]));
    try {
      await api("PATCH", `/companies/${item.companyId}/approvals/${item.id}`, { pinned });
      onSaved();
    } catch (err) {
      setError(String((err as Error).message));
    }
  };

  return (
    <div className="mt-2 space-y-2" data-testid="org-plan-editor">
      <p className="text-[11px] text-slate-400">
        {employees.length} Celestials · {tasks.length} first quests · {proposal?.usageEstimate?.totalTokens ?? "?"} estimated tokens. Edits are pinned and survive re-proposal.
      </p>
      {(item.payload.warnings as string[] | undefined)?.map((w) => (
        <p key={w} className="text-[11px] text-amber-300">
          ⚠ {w}
        </p>
      ))}
      {employees.map((e) => (
        <fieldset key={e.key} className="rounded border border-slate-700 p-1.5">
          <legend className="px-1 text-[11px] font-bold">
            {e.name} <span className="font-normal text-slate-400">— {e.role}</span>
          </legend>
          {(["voice", "values", "dont"] as const).map((f) => (
            <label key={f} className="flex items-center gap-1 text-[10px]">
              <span className="w-10 text-slate-400">{f === "dont" ? "don't" : f}</span>
              <input
                className="flex-1 rounded bg-slate-800 px-1 py-0.5 text-[11px]"
                value={draft[e.key]?.[f] ?? ""}
                data-testid={`persona-${f}-${e.key}`}
                onChange={(ev) => setDraft((d) => ({ ...d, [e.key]: { ...d[e.key]!, [f]: ev.target.value } }))}
              />
            </label>
          ))}
          {pins[e.key]?.catalog && <p className="text-[10px] text-sky-300" data-testid={`org-persona-${e.key}`}>Persona: {pins[e.key]!.catalog!.personaSource.personaName} ({pins[e.key]!.catalog!.personaSource.license})</p>}
          <PersonaPicker
            label="Use persona from catalog"
            testId={`org-persona-picker-${e.key}`}
            onPick={async (personaId) => {
              await api("POST", `/companies/${item.companyId}/approvals/${item.id}/persona`, { personaId, employeeKey: e.key });
              onSaved();
            }}
          />
        </fieldset>
      ))}
      <details className="text-[11px]">
        <summary className="cursor-pointer text-slate-300">First tasks</summary>
        <ul className="ml-3 list-disc">
          {tasks.map((t) => (
            <li key={t.title}>
              <b>{employees.find((e) => e.key === t.assignee)?.name}</b>: {t.title} <span className="text-slate-400">({t.priority})</span>
            </li>
          ))}
        </ul>
      </details>
      <button type="button" disabled={dirty.length === 0} onClick={() => void save()} className="rounded bg-sky-700 px-2 py-0.5 text-[11px] disabled:opacity-40" data-testid="save-org-edits">
        Save edits ({dirty.length})
      </button>
      {error && <p className="text-[11px] text-red-400">{error}</p>}
    </div>
  );
}

const isBlockedTask = (it: InboxItem) => it.kind === "decision" && it.payload.type === "task_blocked";
const isOutboxReady = (it: InboxItem) => it.kind === "decision" && it.payload.type === "outbox_ready";
const isQuestReview = (it: InboxItem) => it.kind === "decision" && it.payload.type === "quest_review";

type ReviewPayload = {
  acceptanceCriteria?: string;
  outputPreview?: string;
  artifacts?: Array<{ id: string; root: string; path: string; bytes: number; sha256: string }>;
  imageInputs?: Array<{ scope: "shared" | "private"; label: string; mediaType: string | null; bytes: number | null; sha256: string }>;
  pendingApprovalIds?: string[];
  structuredOutput?: StructuredOutputCheck;
};
type Reading = { value: string; empty: boolean };
/** M3c: a field pass 1 left blank is asked yes/no whether anything is written on its line. */
type BlankAnswer = { written: "yes" | "no" };
type FlaggedField = { index: number; label: string; labelDisplay?: string; check?: "value" | "blank"; pass1: Reading; pass2: Reading | BlankAnswer | null; reason: string };
/** What the host did with a quest's structured output (M3b). Model text throughout: rendered as text only. */
type StructuredOutputCheck = {
  path: string;
  valid: boolean;
  note: string | null;
  written: boolean;
  verify?: { checked: number; calls: number; skipped: string | null; flagged: FlaggedField[]; flaggedTotal: number; invalidRereads?: number } | null;
  fields?: { listed: number; expected: number | null; possiblyIncomplete: boolean; possiblyExtra?: boolean };
  /** M4: labels two strips read differently (from `<task>.tiles.json`). */
  conflicts?: StripConflict[];
  /** M4: every field as written (pass 1), for the field list. */
  fieldList?: Array<{ label: string } & Reading>;
};
type StripReading = { strip: number; value: string; empty: boolean };
type StripConflict = { label: string; a: StripReading; b: StripReading; rule: string; kept: number };
type ReviewImage = NonNullable<ReviewPayload["imageInputs"]>[number];
/** A shared image the owner can open: served by the store under its hash, as its detected type, same origin. */
type ZoomImage = { src: string; label: string; check?: StructuredOutputCheck };

const SHA256 = /^[0-9a-f]{64}$/;
const imageSrc = (companyId: string, sha256: string) => `/api/companies/${encodeURIComponent(companyId)}/inputs/blob/${sha256}`;

/** One image the Celestial was given. Shared: a thumbnail from the store, click to enlarge. Private: never uploaded, hash only. */
function ImageInputRow({ item, image: i, onZoom, check }: { item: InboxItem; image: ReviewImage; onZoom: (z: ZoomImage) => void; check?: StructuredOutputCheck }) {
  const [broken, setBroken] = useState(false);
  const shared = i.scope === "shared" && SHA256.test(i.sha256);
  const src = shared ? imageSrc(item.companyId, i.sha256) : null;
  return (
    <li className="flex items-start gap-1.5 break-all text-slate-300" data-testid="quest-image-input">
      {src && !broken && (
        <button type="button" className="shrink-0 rounded border border-slate-600 hover:border-amber-300" aria-label={`Enlarge image input ${i.label}`} data-testid="quest-image-thumb" onClick={(e) => (e.stopPropagation(), onZoom({ src, label: i.label, ...(check ? { check } : {}) }))}>
          <img src={src} alt={`Image input: ${i.label}`} className="block h-14 w-14 bg-slate-950 object-contain" loading="lazy" onError={() => setBroken(true)} />
        </button>
      )}
      <span>
        {i.label} <span className="text-slate-500">{i.scope} image · {i.mediaType ?? "unknown type"} · {i.bytes ?? "?"} bytes · sha256 {i.sha256.slice(0, 12)}</span>
        {i.scope === "private" && <span className="block text-slate-500">Private: never uploaded, so it can't be shown. The Celestial did not receive it.</span>}
        {broken && <span className="block text-rose-300" data-testid="quest-image-missing">The stored image is missing or no longer matches its hash.</span>}
      </span>
    </li>
  );
}

/**
 * The image at full size, in a modal so the inbox keys stay off while it is open. Portalled to <body> so no panel style
 * can clip it. Esc closes only the dialog, not the inbox surface it was opened from.
 */
function ImageZoom({ zoom, onClose }: { zoom: ZoomImage; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialog(ref, onClose);
  return createPortal(
    <div
      className="fixed inset-0 z-[400] flex items-center justify-center bg-slate-950/80 p-4"
      data-testid="quest-image-backdrop"
      onClick={(e) => (e.stopPropagation(), e.target === e.currentTarget && onClose())}
      // Stopping a React event stops the native one too, so useDialog's listener never sees this Esc: close here.
      onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), e.preventDefault(), onClose())}
    >
      <div ref={ref} role="dialog" aria-modal="true" aria-label={`Image input: ${zoom.label}`} tabIndex={-1} data-testid="quest-image-zoom" className="guild-panel flex max-h-[90vh] max-w-[90vw] flex-col gap-2 rounded-lg p-3 text-xs outline-none">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-bold">{zoom.label}</h2>
          <button type="button" className="px-1 text-slate-400" aria-label="Close" data-testid="quest-image-close" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="flex min-h-0 flex-1 gap-3">
          <img src={zoom.src} alt={`Image input: ${zoom.label}`} className="min-h-0 min-w-0 max-w-full flex-1 bg-white object-contain" data-testid="quest-image-full" />
          {zoom.check?.fieldList && (
            <div className="w-80 shrink-0 overflow-y-auto" data-testid="quest-zoom-fields">
              <FieldList check={zoom.check} />
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

type ReviewArtifact = NonNullable<ReviewPayload["artifacts"]>[number];
type Evidence = { content: string | null; evidence: "intact" | "damaged"; liveCopy: "same" | "changed" | "missing" };

/** One artifact, with the preserved copy on demand: that copy is what the verdict is about, whatever the live file holds now. */
function ArtifactRow({ item, artifact: a }: { item: InboxItem; artifact: ReviewArtifact }) {
  const [shown, setShown] = useState<Evidence | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const toggle = () => {
    if (shown) return setShown(null);
    setFailed(null);
    api<Evidence>("GET", `/companies/${item.companyId}/tasks/${String(item.payload.taskId)}/artifacts/${a.id}`).then(setShown, (e: Error) => setFailed(e.message));
  };
  return (
    <li className="break-all text-slate-300" data-testid="quest-artifact">
      {a.path} <span className="text-slate-500">{a.root} · {a.bytes} bytes · sha256 {a.sha256.slice(0, 12)}</span>{" "}
      <button type="button" className="underline hover:text-slate-100" onClick={toggle} data-testid="artifact-view">{shown ? "Hide" : "View"}</button>
      {failed && <p className="text-rose-300">{failed}</p>}
      {shown?.evidence === "damaged" && <p className="text-rose-300" data-testid="artifact-damaged">The preserved copy is missing or no longer matches its hash. This run can't be accepted.</p>}
      {shown?.evidence === "intact" && shown.liveCopy !== "same" && <p className="text-amber-300" data-testid="artifact-live-changed">The file has {shown.liveCopy === "missing" ? "been removed" : "changed"} since this run. You are seeing what this run wrote.</p>}
      {shown?.content != null && <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-950 p-1" data-testid="artifact-content">{shown.content}</pre>}
    </li>
  );
}

const reading = (r: Reading | null) => (r === null ? "(no reading)" : r.empty ? "(blank)" : JSON.stringify(r.value));
/** Pass 2 beside pass 1: a re-read value, or the yes/no answer for a field written as blank. */
const secondReading = (r: Reading | BlankAnswer | null) => (r !== null && "written" in r ? ["asked if anything is written", r.written] : ["re-read", reading(r)]);
/** Older cards carry only the raw label, which may end in a colon. */
const shownLabel = (f: FlaggedField) => f.labelDisplay ?? f.label.replace(/[\s:\uFF1A]+$/u, "");
const labelKey = (label: string) => label.replace(/\s+/g, " ").replace(/[\s:\uFF1A]+$/u, "").trim().toLowerCase();
const stripReading = (r: StripReading) => `strip ${r.strip} read ${r.empty || !r.value.trim() ? "(blank)" : JSON.stringify(r.value)}`;

/**
 * Every field as written, next to the image: blanks marked, a field the verify pass flagged marked "check", and a label two
 * strips read differently with both readings. Hints only: the file is what pass 1 wrote.
 */
function FieldList({ check: s }: { check: StructuredOutputCheck }) {
  const fields = s.fieldList ?? [];
  const flagged = new Map((s.verify?.flagged ?? []).map((f) => [f.index, f]));
  const conflicts = new Map<string, StripConflict[]>();
  for (const c of s.conflicts ?? []) conflicts.set(labelKey(c.label), [...(conflicts.get(labelKey(c.label)) ?? []), c]);
  const blanks = fields.filter((f) => f.empty || !f.value.trim()).length;
  return (
    <div className="rounded border border-slate-700 p-1" data-testid="quest-fields">
      <p className="text-slate-400">
        {fields.length} field{fields.length === 1 ? "" : "s"} as written · {blanks} blank{s.conflicts?.length ? ` · ${s.conflicts.length} read differently in two strips` : ""}
      </p>
      <ol className="space-y-0.5">
        {fields.map((f, i) => {
          const flag = flagged.get(i);
          const split = conflicts.get(labelKey(f.label)) ?? [];
          const blank = f.empty || !f.value.trim();
          return (
            <li key={i} className="break-words" data-testid="quest-field" data-blank={blank} data-flagged={Boolean(flag)} data-conflict={split.length > 0}>
              <span className="text-slate-400">{f.label.replace(/[\s:\uFF1A]+$/u, "") || `(field ${i + 1})`}:</span>{" "}
              {blank ? <span className="rounded border border-slate-500 px-0.5 text-slate-300" data-testid="quest-field-blank">blank</span> : <span className="text-slate-100">{f.value}</span>}
              {flag && <span className="ml-1 rounded border border-amber-400/70 px-0.5 font-bold text-amber-300" data-testid="quest-field-check">check</span>}
              {split.map((c, k) => (
                <span key={k} className="block text-amber-200/90" data-testid="quest-field-conflict">
                  Strips differ: {stripReading(c.a)}, {stripReading(c.b)}; kept strip {c.kept} ({c.rule}).
                </span>
              ))}
            </li>
          );
        })}
      </ol>
      {(s.verify?.flaggedTotal ?? 0) > 0 || (s.conflicts?.length ?? 0) > 0 ? null : <p className="text-slate-500">No field flagged by the verify pass or the strip merge.</p>}
    </div>
  );
}

/**
 * The structured-output check, first on the card: fields the verify pass disagreed on, then whether the reply matched the
 * schema and whether the host wrote the file. Pass 1 is what was written; pass 2 is shown beside it, never instead of it.
 */
function StructuredCheck({ check: s }: { check: StructuredOutputCheck }) {
  const flagged = s.verify?.flagged ?? [];
  const total = s.verify?.flaggedTotal ?? flagged.length;
  const invalid = s.verify?.invalidRereads ?? 0;
  return (
    <div className="space-y-1" data-testid="quest-structured">
      {s.fields?.possiblyIncomplete && (
        <p className="rounded border border-amber-400/60 bg-amber-950/40 p-1 font-bold text-amber-300" data-testid="quest-incomplete">
          Possibly incomplete: {s.fields.listed} of {s.fields.expected} expected fields listed. The missing fields were not guessed; check the form.
        </p>
      )}
      {s.fields?.possiblyExtra && (
        <p className="rounded border border-amber-400/60 bg-amber-950/40 p-1 font-bold text-amber-300" data-testid="quest-extra">
          Possibly extra fields: {s.fields.listed} listed, {s.fields.expected} expected. A value may have been read as a label; nothing was dropped. Check the form.
        </p>
      )}
      {flagged.length > 0 && (
        <div className="rounded border border-amber-400/60 bg-amber-950/40 p-1" data-testid="quest-flagged">
          <p className="font-bold text-amber-300">
            {total} field{total === 1 ? "" : "s"} need{total === 1 ? "s" : ""} a human check
          </p>
          <p className="text-slate-400">Written: what the file holds (pass 1). Pass 2 asked about that field alone, from the same image: a re-read of a written value, or a yes/no question for a field written as blank. The file was not changed.</p>
          <ul>
            {flagged.map((f) => {
              const [how, said] = secondReading(f.pass2);
              return (
                <li key={f.index} className="break-words text-slate-200" data-testid="quest-flagged-field">
                  {shownLabel(f) || `(field ${f.index + 1})`}: <span className="text-slate-400">written</span> {reading(f.pass1)} <span className="text-slate-400">· {how}</span> {said} <span className="text-slate-500">({f.reason})</span>
                </li>
              );
            })}
          </ul>
          {total > flagged.length && <p className="text-slate-400">…and {total - flagged.length} more in the verify artifact.</p>}
        </div>
      )}
      {s.valid && s.fieldList && <FieldList check={s} />}
      {!s.valid && (
        <p className="text-rose-300" data-testid="quest-output-invalid">
          {s.note ?? "Output did not match schema."} No file was written to {s.path}; the raw reply is attached as a .md artifact.
        </p>
      )}
      {s.valid && s.written && (
        <p className="text-slate-400" data-testid="quest-output-written">
          {s.path} was written by the host from the model's output (not by a model tool call).
          {s.fields && ` ${s.fields.listed} field${s.fields.listed === 1 ? "" : "s"} listed${s.fields.expected !== null ? ` (${s.fields.expected} expected)` : ""}.`}
          {s.verify && !s.verify.skipped && total === 0 && ` Verify pass: ${s.verify.checked} field${s.verify.checked === 1 ? "" : "s"} checked, both readings agree.`}
        </p>
      )}
      {invalid > 0 && (
        <p className="text-slate-400" data-testid="quest-verify-invalid">
          {invalid} re-read{invalid === 1 ? "" : "s"} only repeated a label or another field&apos;s value. Not flagged, and not checked either: see the verify artifact.
        </p>
      )}
      {s.valid && !s.written && (
        <p className="text-rose-300" data-testid="quest-output-unwritten">
          {s.note ?? `The output matched the schema, but the host did not write ${s.path}.`}
        </p>
      )}
      {s.verify?.skipped && <p className="text-amber-300" data-testid="quest-verify-skipped">Verify pass not run: {s.verify.skipped}. Every value is unchecked.</p>}
    </div>
  );
}

/** What the owner is judging. Text only: all of it comes from a model or a Celestial's files. */
function QuestEvidence({ item, onZoom }: { item: InboxItem; onZoom: (z: ZoomImage) => void }) {
  const p = item.payload as ReviewPayload;
  const open = p.pendingApprovalIds?.length ?? 0;
  return (
    <div className="mt-1 space-y-1 text-[10px]" data-testid="quest-evidence">
      {p.structuredOutput && <StructuredCheck check={p.structuredOutput} />}
      <div>
        <span className="text-slate-400">Acceptance criteria: </span>
        <span className="whitespace-pre-wrap" data-testid="quest-criteria">{p.acceptanceCriteria || "(none declared)"}</span>
      </div>
      {!!p.imageInputs?.length && (
        <ul className="space-y-1" aria-label="Image inputs">
          {p.imageInputs.map((i) => (
            <ImageInputRow key={i.sha256 + i.label} item={item} image={i} onZoom={onZoom} {...(p.structuredOutput ? { check: p.structuredOutput } : {})} />
          ))}
        </ul>
      )}
      <ul>
        {(p.artifacts ?? []).map((a) => (
          <ArtifactRow key={a.id} item={item} artifact={a} />
        ))}
        {!p.artifacts?.length && <li className="text-slate-500">No artifact files for this run.</li>}
      </ul>
      {p.outputPreview && <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-950 p-1" data-testid="quest-preview">{p.outputPreview}</pre>}
      {open > 0 && <p className="text-amber-300" data-testid="quest-open-approvals">{open} external action{open === 1 ? "" : "s"} from this quest still need their own approval. Your verdict here decides none of them.</p>}
    </div>
  );
}

const executorLabel = ({ executor, destination }: BoundAction): string => {
  if (!executor) return "none: approving records the decision and runs nothing.";
  if (executor === "outbox") return "outbox: writes a draft on this machine. Nothing is sent.";
  if (executor === "webhook") return `webhook: POSTs this action to ${destination?.host ?? "your COVENANT_HQ_WEBHOOK_URL"}, once.`;
  return executor;
};

/** Exactly what approving runs, from the hash-bound action. Text only: all of it may come from a model. */
function ActionDetails({ bound, expiresAt }: { bound: BoundAction | null; expiresAt: string | null }) {
  if (!bound) return <div className="text-[10px] text-rose-200">Requested before executors existed: approving records the decision and runs nothing.</div>;
  return (
    <dl className="mt-1 grid grid-cols-[3.5rem_1fr] gap-x-1 text-[10px]" data-testid="action-details">
      <dt className="text-slate-400">Action</dt>
      <dd data-testid="action-name">{bound.action}</dd>
      <dt className="text-slate-400">Target</dt>
      <dd className="break-all">{bound.target || "(none)"}</dd>
      <dt className="text-slate-400">Args</dt>
      <dd>
        <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-slate-950 p-1" data-testid="action-args">{JSON.stringify(bound.args, null, 1)}</pre>
      </dd>
      <dt className="text-slate-400">Executor</dt>
      <dd className="text-rose-200" data-testid="action-executor">{executorLabel(bound)}</dd>
      {expiresAt && (
        <>
          <dt className="text-slate-400">Expires</dt>
          <dd>{new Date(expiresAt).toLocaleString()}</dd>
        </>
      )}
    </dl>
  );
}

/** Decided external actions and what running them did. The approval card leaves the inbox, so the result lands here. */
function RecentActions({ version }: { version: number }) {
  const [rows, setRows] = useState<RecentAction[]>([]);
  useEffect(() => {
    let live = true;
    api<RecentAction[]>("GET", "/actions/recent")
      .then((r) => live && setRows(r))
      .catch(() => live && setRows([]));
    return () => {
      live = false;
    };
  }, [version]);
  if (rows.length === 0) return null;
  return (
    <details className="mt-1 text-[10px]" data-testid="recent-actions" open>
      <summary className="cursor-pointer text-slate-300">Recent actions ({rows.length})</summary>
      <ul className="max-h-28 space-y-0.5 overflow-y-auto">
        {rows.map((r) => (
          <li key={r.approval.id} data-testid="recent-action" data-outcome={r.execution?.outcome ?? "none"}>
            <b>{r.boundAction?.action ?? "action"}</b> <span className="text-slate-400">{r.companyName}</span>: {r.approval.resolution ?? r.approval.status}
            {typeof r.execution?.result?.path === "string" && <div className="break-all text-slate-400">{r.execution.result.path}</div>}
          </li>
        ))}
      </ul>
    </details>
  );
}

const KIND_LABEL: Record<string, string> = { org_plan: "Guild roster", external_action: "External action", limit_raise: "Usage limit", decision: "Decision", tool_use: "Tool use" };

/** `keysActive`: j/k/a/r only work while the owner can see the inbox, so a key can never decide an unseen item. */
export function Inbox({ items, onChanged, keysActive }: { items: InboxItem[]; onChanged: () => void; keysActive: boolean }) {
  const [sel, setSel] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = items[Math.min(sel, items.length - 1)];

  const [note, setNote] = useState("");
  const [decided, setDecided] = useState(0);
  const [zoom, setZoom] = useState<ZoomImage | null>(null);
  const act = async (item: InboxItem | undefined, verdict: "approve" | "reject") => {
    if (!item || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (isBlockedTask(item)) {
        await api("POST", `/companies/${item.companyId}/tasks/${String(item.payload.taskId)}/decision`, { action: verdict === "approve" ? "unblock" : "cancel", ...(note.trim() ? { note: note.trim() } : {}) });
        setNote("");
      } else if (isQuestReview(item)) {
        if (verdict === "reject" && !note.trim()) {
          setError("Give a reason first: the Celestial reworks the quest from it.");
          return;
        }
        await api("POST", `/companies/${item.companyId}/approvals/${item.id}/${verdict}`, note.trim() ? { note: note.trim() } : {});
        setNote("");
      } else await api("POST", `/companies/${item.companyId}/approvals/${item.id}/${verdict}`, {});
      setDecided((n) => n + 1);
      onChanged();
    } catch (err) {
      setError(String((err as Error).message));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!keysActive || zoom) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "j") setSel((s) => Math.min(s + 1, Math.max(items.length - 1, 0)));
      else if (e.key === "k") setSel((s) => Math.max(s - 1, 0));
      // Approving can run an executor, so that takes a click on the card: a stray key must not send anything.
      else if (e.key === "a" && !current?.boundAction?.executor) void act(current, "approve");
      else if (e.key === "r") void act(current, "reject");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <section id="owner-inbox" tabIndex={-1} aria-label="Owner inbox" className="flex h-full flex-col" data-testid="inbox">
      <h2 className="guild-heading mb-2">
        Owner inbox (<span data-testid="inbox-count">{items.length}</span>)
        <span className="mt-1 block text-[11px] text-slate-400">j/k move · a approve (click for actions that run) · r reject</span>
      </h2>
      {error && <p className="text-[11px] text-red-400">{error}</p>}
      <ol className="flex-1 space-y-2 overflow-y-auto pr-1">
        {items.length === 0 && <li className="text-[11px] text-slate-500">Nothing needs you</li>}
        {items.map((it, i) => {
          const active = current?.id === it.id;
          const external = it.kind === "external_action";
          const runs = Boolean(it.boundAction?.executor);
          const rejected = it.payload.questArtifactRejected as { title: string; reason: string } | undefined;
          return (
            <li
              key={it.id}
              id={`inbox-item-${it.id}`}
              tabIndex={-1}
              className={`rounded-md border p-2 text-xs ${active ? "border-amber-500/55 bg-slate-800" : "border-slate-700 bg-slate-900"}`}
              data-testid="inbox-item"
              data-kind={it.kind}
              aria-current={active}
              onClick={() => setSel(i)}
            >
              <div className="flex items-center justify-between gap-2">
                <span className={`font-medium ${it.kind === "limit_raise" ? "text-amber-300" : external ? "text-rose-300" : ""}`}>{it.kind === "org_plan" ? "Approve guild roster" : it.summary}</span>
                <span className="shrink-0 text-[10px] text-slate-400">{KIND_LABEL[it.kind] ?? it.kind}</span>
              </div>
              <div className="text-[10px] text-slate-400">
                {it.companyName}
                {it.payload.employeeName ? ` · ${it.payload.employeeName}` : ""}
                {it.reason ? ` · ${it.reason}` : ""}
              </div>
              {external && <ActionDetails bound={it.boundAction} expiresAt={it.expiresAt} />}
              {external && rejected && (
                <p className="mt-1 text-[10px] text-amber-300" data-testid="artifact-rejected-flag">
                  ⚠ The owner rejected the quest work behind this request ("{rejected.title}": {rejected.reason}). It is still pending: decide it on its own.
                </p>
              )}
              {isQuestReview(it) && <QuestEvidence item={it} onZoom={setZoom} />}
              {isOutboxReady(it) && <div className="break-all text-[10px] text-slate-300" data-testid="outbox-path">{String(it.payload.path)}</div>}
              {active && it.kind === "org_plan" && <OrgPlanEditor key={JSON.stringify(it.payload.pinned)} item={it} onSaved={onChanged} />}
              {active && (isBlockedTask(it) || isQuestReview(it)) && (
                <label className="mt-1 block text-[10px] text-slate-400">
                  {isQuestReview(it) ? "Reason (required to reject)" : "Note for the employee (optional)"}
                  <input
                    className="mt-0.5 block w-full rounded border border-slate-600 bg-slate-950 px-1 py-0.5 text-[11px] text-slate-100"
                    value={note}
                    maxLength={1000}
                    data-testid="decision-note"
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </label>
              )}
              {active && (
                <div className="mt-1 flex gap-1">
                  <button type="button" disabled={busy} className="rounded bg-emerald-700 px-2 py-0.5 text-[11px]" data-testid="approve-btn" onClick={(e) => (e.stopPropagation(), void act(it, "approve"))}>
                    {it.kind === "limit_raise" ? "Acknowledge (a)" : runs ? "Approve and run" : external ? "Approve (runs nothing) (a)" : isOutboxReady(it) ? "Mark sent (a)" : isBlockedTask(it) ? "Unblock (a)" : isQuestReview(it) ? "Accept (a)" : "Approve (a)"}
                  </button>
                  <button type="button" disabled={busy} className="rounded bg-slate-700 px-2 py-0.5 text-[11px]" data-testid="reject-btn" onClick={(e) => (e.stopPropagation(), void act(it, "reject"))}>
                    {it.kind === "limit_raise" || isOutboxReady(it) ? "Dismiss (r)" : isBlockedTask(it) ? "Cancel task (r)" : isQuestReview(it) ? "Reject with reason (r)" : "Reject (r)"}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <RecentActions version={decided + items.length} />
      {zoom && <ImageZoom zoom={zoom} onClose={() => setZoom(null)} />}
    </section>
  );
}
