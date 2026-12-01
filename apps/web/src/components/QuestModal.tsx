// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { useEffect, useId, useRef, useState } from "react";
import { detectImageType, FORM_OUTPUT_SCHEMA, FORM_QUEST_CRITERIA, FORM_QUEST_SPEC, MAX_IMAGE_BYTES, MAX_IMAGE_INPUTS, formOutputPath, workspacePathRefusal, type ImageMediaType } from "@covenant-hq/core";
import { api, apiUpload, type Employee, type Task } from "../api.js";
import { useDialog } from "./useDialog.js";

/** A picked image: its file stays here until posting; only a shared one is ever uploaded. */
type ImagePick = { file: File; bytes: number; mediaType: ImageMediaType; sha256: string; url: string };
/** `autoLabel`: the label was filled from the picked file's name, so picking another file renames it. */
type Draft = { id: number; scope: "shared" | "private"; kind: "text" | "image"; label: string; content: string; image: ImagePick | null; imageError: string | null; autoLabel?: boolean };

/** Hex SHA-256 of bytes, computed in this browser. */
export async function sha256Bytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hex SHA-256 of the UTF-8 text, computed here: a private input's text never leaves this browser. Callers pass trimmed text (the rule in QuestInputSchema). */
export const sha256Hex = (text: string): Promise<string> => sha256Bytes(new TextEncoder().encode(text));

const kib = (n: number) => `${Math.max(1, Math.round(n / 1024))} KiB`;

const FIELD = "quest-control";

/**
 * The owner posts a quest: objective, the celestial who takes it, what "done" means, who reviews it, which of the celestial's tools
 * it may use (only fewer, never more), and inputs. Shared inputs reach the celestial; a private one sends only its label and hash.
 */
export function QuestModal({ companyId, employees, onCreated, onClose }: { companyId: string; employees: Employee[]; onCreated: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const fieldId = useId();
  useDialog(ref, onClose);
  const [title, setTitle] = useState("");
  const [spec, setSpec] = useState("");
  const [criteria, setCriteria] = useState("");
  const [assigneeId, setAssigneeId] = useState(employees[0]?.id ?? "");
  const [priority, setPriority] = useState<Task["priority"]>("normal");
  const [reviewMode, setReviewMode] = useState<Task["reviewMode"]>("human");
  const [limitTools, setLimitTools] = useState(false);
  const [tools, setTools] = useState<string[]>([]);
  const [tokenCap, setTokenCap] = useState("");
  const [inputs, setInputs] = useState<Draft[]>([]);
  // A form quest (M3b–M4): the host checks the reply against the form shape, writes the file, and re-reads every field.
  const [formMode, setFormMode] = useState(false);
  const [formPath, setFormPath] = useState("");
  const [expected, setExpected] = useState("");
  const [tiles, setTiles] = useState(2);
  const nextId = useRef(1);
  /** The image input "Read a form" added, so turning it off can take it back while it is still empty. */
  const formInputId = useRef<number | null>(null);
  // Previews are object URLs: release every one still held when the form closes.
  const previews = useRef(new Set<string>());
  useEffect(() => {
    const held = previews.current;
    return () => held.forEach((u) => URL.revokeObjectURL(u));
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Celestials can arrive after the form opens (just after a guild switch): until one is picked, the first one takes it.
  const celestial = employees.find((e) => e.id === assigneeId) ?? employees[0];
  const celestialTools = celestial?.toolAllowlist ?? [];
  const cap = tokenCap.trim() === "" ? null : Number(tokenCap);
  const capBad = cap !== null && !(Number.isSafeInteger(cap) && cap > 0);
  const inputsBad = inputs.some((i) => !i.label.trim() || (i.kind === "text" ? !i.content.trim() : !i.image));
  const tooManyImages = inputs.filter((i) => i.kind === "image").length > MAX_IMAGE_INPUTS;
  const images = inputs.filter((i) => i.kind === "image");
  const sharedImage = images.find((i) => i.scope === "shared");
  const expectedCount = expected.trim() === "" ? null : Number(expected);
  const expectedBad = expectedCount !== null && !(Number.isSafeInteger(expectedCount) && expectedCount >= 1 && expectedCount <= 500);
  const outputPath = formPath.trim() || formOutputPath(sharedImage?.label || title);
  // The server's own rule (workspacePathRefusal), plus the .json ending its schema asks for.
  const pathProblem = workspacePathRefusal(outputPath) ?? (outputPath.endsWith(".json") ? null : "the output file must end in .json");
  const pathBad = pathProblem !== null;
  // The same rules the API applies, said here before posting.
  const formProblem = !formMode
    ? null
    : !sharedImage
      ? "A form quest needs the form as a shared image input."
      : tiles > 1 && (images.length !== 1 || (sharedImage.image !== null && sharedImage.image.mediaType !== "image/png"))
        ? "Reading in strips needs exactly one image input, a shared PNG. Pick 1 strip for a JPEG or WebP."
        : !(limitTools ? tools : celestialTools).includes("workspace.write")
          ? `The host writes the form file through workspace.write: ${limitTools ? "tick it under Tools" : `${celestial?.name ?? "this Celestial"} does not have it`}.`
          : null;
  const ready = Boolean(title.trim() && celestial && !capBad && !inputsBad && !tooManyImages && !busy && !(formMode && (formProblem || expectedBad || pathBad)));

  const toggleForm = (on: boolean) => {
    setFormMode(on);
    if (!on) {
      // Take back the image input turning it on added, if nothing was put in it.
      const added = formInputId.current;
      formInputId.current = null;
      setInputs((prev) => prev.filter((i) => i.id !== added || i.image || i.label.trim()));
      return;
    }
    // The standard wording, only where the owner has not written their own; and an image input to put the form in.
    if (!spec.trim()) setSpec(FORM_QUEST_SPEC);
    if (!criteria.trim()) setCriteria(FORM_QUEST_CRITERIA);
    setReviewMode("human");
    if (!inputs.some((i) => i.kind === "image")) {
      const id = nextId.current++;
      formInputId.current = id;
      setInputs((prev) => [...prev, { id, scope: "shared", kind: "image", label: "", content: "", image: null, imageError: null }]);
    }
  };

  const pickCelestial = (id: string) => {
    setAssigneeId(id);
    // A scope is a subset of one Celestial's allowlist: keep only what the new Celestial also has.
    const allowed = new Set(employees.find((e) => e.id === id)?.toolAllowlist ?? []);
    setTools((prev) => prev.filter((t) => allowed.has(t)));
  };
  const patchInput = (id: number, patch: Partial<Draft>) => setInputs((prev) => prev.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  const dropPreview = (d: Draft | undefined) => {
    if (!d?.image) return;
    URL.revokeObjectURL(d.image.url);
    previews.current.delete(d.image.url);
  };
  const removeInput = (id: number) => {
    dropPreview(inputs.find((x) => x.id === id));
    setInputs((prev) => prev.filter((x) => x.id !== id));
  };
  /** Read the file here: its type from its first bytes (not its name), its size, and its hash. Nothing is sent yet. */
  const pickImage = async (id: number, file: File | undefined) => {
    dropPreview(inputs.find((x) => x.id === id));
    if (!file) return patchInput(id, { image: null, imageError: null });
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mediaType = detectImageType(bytes);
    // An unlabelled input takes the file's name, which also names the form's output file.
    const draft = inputs.find((x) => x.id === id);
    if (!draft?.label.trim() || draft.autoLabel) patchInput(id, { label: file.name.slice(0, 120), autoLabel: true });
    if (!mediaType) return patchInput(id, { image: null, imageError: "Only PNG, JPEG or WebP images (SVG is not accepted)." });
    if (bytes.byteLength > MAX_IMAGE_BYTES) return patchInput(id, { image: null, imageError: `This image is ${kib(bytes.byteLength)}; the limit is ${kib(MAX_IMAGE_BYTES)}.` });
    const url = URL.createObjectURL(file);
    previews.current.add(url);
    patchInput(id, { image: { file, bytes: bytes.byteLength, mediaType, sha256: await sha256Bytes(bytes), url }, imageError: null });
  };
  /** A shared image is uploaded first, as the type its bytes are; a private one is only described. */
  const inputBody = async (i: Draft) => {
    const label = i.label.trim();
    if (i.kind === "image" && i.image) {
      const { file, bytes, mediaType, sha256 } = i.image;
      if (i.scope === "shared") {
        const stored = await apiUpload<{ sha256: string }>(`/companies/${companyId}/inputs/blob`, file, mediaType);
        if (stored.sha256 !== sha256) throw new Error(`The uploaded image "${label}" changed on the way (hash mismatch); nothing was posted.`);
      }
      return { scope: i.scope, kind: "image", label, mediaType, sha256, bytes };
    }
    return i.scope === "shared" ? { scope: "shared", label, content: i.content.trim() } : { scope: "private", label, sha256: await sha256Hex(i.content.trim()) };
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const body = {
        title: title.trim(),
        spec: spec.trim(),
        acceptanceCriteria: criteria.trim(),
        assigneeId: celestial?.id,
        priority,
        reviewMode,
        tokenCap: cap,
        allowedTools: limitTools ? tools : null,
        inputs: await Promise.all(inputs.map(inputBody)),
        ...(formMode ? { outputSchema: FORM_OUTPUT_SCHEMA, outputPath, expectedFields: expectedCount, extractionTiles: tiles } : {}),
      };
      const res = await api<Task & { created: boolean }>("POST", `/companies/${companyId}/tasks`, body);
      if (!res.created) {
        setNotice(`This quest is already on the board ("${res.title}", ${res.state}). Its original contract is kept.`);
        return;
      }
      onCreated();
      onClose();
    } catch (err) {
      setError(String((err as Error).message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="absolute inset-0 z-[300] flex items-center justify-center bg-slate-950/75 p-2 sm:p-6" data-testid="quest-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="quest-modal-title" tabIndex={-1} data-testid="quest-modal" className="guild-panel quest-dialog">
        <header className="quest-header">
          <h2 id="quest-modal-title" className="guild-heading">
            New quest
          </h2>
          <button type="button" className="quest-icon-button" aria-label="Close" onClick={onClose}>
            <span aria-hidden="true">×</span>
          </button>
        </header>
        {employees.length === 0 ? (
          <p className="quest-empty" data-testid="quest-no-celestials">
            Recruit a Celestial to post a quest.
          </p>
        ) : (
          <form
            className="quest-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (ready) void submit();
            }}
          >
            <div className="quest-body">
              <section className="quest-brief" aria-labelledby={`${fieldId}-brief`}>
                <h3 className="guild-heading" id={`${fieldId}-brief`}>Quest brief</h3>
                <label className="quest-field">
                  <span>Quest title</span>
                  <input className={FIELD} value={title} maxLength={300} required onChange={(e) => setTitle(e.target.value)} data-testid="quest-title" />
                </label>
                <label className="quest-field">
                  <span>Details</span>
                  <textarea className={FIELD} rows={6} value={spec} maxLength={10_000} onChange={(e) => setSpec(e.target.value)} data-testid="quest-spec" />
                </label>
                <label className="quest-field">
                  <span>Acceptance criteria</span>
                  <textarea className={FIELD} rows={4} value={criteria} maxLength={4000} onChange={(e) => setCriteria(e.target.value)} data-testid="quest-criteria" />
                </label>
              </section>
              <div className="quest-options">
                <section className="quest-section" aria-labelledby={`${fieldId}-assignment`}>
                  <h3 className="guild-heading" id={`${fieldId}-assignment`}>Assignment</h3>
                  <div className="quest-pair">
                    <label className="quest-field">
                      <span>Celestial</span>
                      <select className={FIELD} value={celestial?.id ?? ""} onChange={(e) => pickCelestial(e.target.value)} data-testid="quest-celestial">
                        {employees.map((e) => (
                          <option key={e.id} value={e.id}>
                            {e.name} · {e.role}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="quest-field">
                      <span>Priority</span>
                      <select className={FIELD} value={priority} onChange={(e) => setPriority(e.target.value as Task["priority"])} data-testid="quest-priority">
                        <option value="low">Low</option>
                        <option value="normal">Normal</option>
                        <option value="high">High</option>
                      </select>
                    </label>
                    <label className="quest-field">
                      <span>Review</span>
                      <select className={FIELD} value={reviewMode} onChange={(e) => setReviewMode(e.target.value as Task["reviewMode"])} data-testid="quest-review">
                        <option value="human">I review the result</option>
                        <option value="auto">Complete automatically</option>
                      </select>
                    </label>
                    <div className="quest-field">
                      <label htmlFor={`${fieldId}-cap`}>Token cap</label>
                      <input className={FIELD} id={`${fieldId}-cap`} inputMode="numeric" value={tokenCap} placeholder={formMode ? "Form default" : "Guild default"} onChange={(e) => setTokenCap(e.target.value)} aria-invalid={capBad} aria-describedby={capBad ? `${fieldId}-cap-error` : undefined} data-testid="quest-cap" />
                      {capBad && <p className="quest-help quest-error" id={`${fieldId}-cap-error`}>Enter a whole number above 0.</p>}
                    </div>
                  </div>
                </section>

                <section className="quest-section" aria-labelledby={`${fieldId}-tools`}>
                  <div className="quest-section-heading">
                    <h3 className="guild-heading" id={`${fieldId}-tools`}>Tools</h3>
                    <label className="quest-check">
                      <input type="checkbox" checked={limitTools} onChange={(e) => setLimitTools(e.target.checked)} data-testid="quest-limit-tools" />
                      Limit this quest’s tools
                    </label>
                  </div>
                  {celestialTools.length === 0 ? (
                    <p className="quest-help">{celestial?.name ?? "This Celestial"} has no tools.</p>
                  ) : !limitTools ? (
                    <p className="quest-help">Uses {celestial?.name ?? "the Celestial"}’s tools: <code>{celestialTools.join(", ")}</code></p>
                  ) : (
                    <div className="flex flex-wrap gap-x-4 gap-y-1" data-testid="quest-tools">
                      {celestialTools.map((t) => (
                        <label key={t} className="quest-check">
                          <input type="checkbox" checked={tools.includes(t)} onChange={(e) => setTools((prev) => (e.target.checked ? [...prev, t] : prev.filter((x) => x !== t)))} />
                          <code>{t}</code>
                        </label>
                      ))}
                      {tools.length === 0 && <p className="quest-help w-full">With none selected, the quest runs without tools.</p>}
                    </div>
                  )}
                </section>

                <section className="quest-section" aria-labelledby={`${fieldId}-form`} data-testid="quest-form-section">
                  <div className="quest-section-heading">
                    <h3 className="guild-heading" id={`${fieldId}-form`}>Form reading</h3>
                    <label className="quest-check">
                      <input type="checkbox" checked={formMode} onChange={(e) => toggleForm(e.target.checked)} data-testid="quest-form-mode" />
                      Read a form
                    </label>
                  </div>
                  {formMode && (
                    <>
                      <div className="quest-field">
                        <label htmlFor={`${fieldId}-path`}>Output file</label>
                        <input className={FIELD} id={`${fieldId}-path`} value={formPath} placeholder={outputPath} maxLength={255} onChange={(e) => setFormPath(e.target.value)} aria-invalid={pathBad} aria-describedby={pathBad ? `${fieldId}-path-error` : undefined} data-testid="quest-form-path" />
                        {pathProblem && <p className="quest-help quest-error" id={`${fieldId}-path-error`}>Refused: {pathProblem}.</p>}
                      </div>
                      <div className="quest-pair">
                        <div className="quest-field">
                          <label htmlFor={`${fieldId}-expected`}>Expected fields</label>
                          <input className={FIELD} id={`${fieldId}-expected`} inputMode="numeric" value={expected} placeholder="Optional" onChange={(e) => setExpected(e.target.value)} aria-invalid={expectedBad} aria-describedby={expectedBad ? `${fieldId}-expected-error` : undefined} data-testid="quest-form-expected" />
                          {expectedBad && <p className="quest-help quest-error" id={`${fieldId}-expected-error`}>Enter a whole number from 1 to 500.</p>}
                        </div>
                        <label className="quest-field">
                          <span>Read in</span>
                          <select className={FIELD} value={tiles} onChange={(e) => setTiles(Number(e.target.value))} data-testid="quest-form-tiles">
                            <option value={1}>Whole image</option>
                            <option value={2}>2 strips</option>
                            <option value={3}>3 strips</option>
                            <option value={4}>4 strips</option>
                          </select>
                        </label>
                      </div>
                      <p className="quest-help" data-testid="quest-form-help">
                        Saves JSON in the guild workspace. Review flags low counts, changed readings, and fields the cap kept it from rechecking. The default is 40,000 tokens or the guild cap if higher.
                      </p>
                      {formProblem && <p className="quest-help quest-warning" data-testid="quest-form-problem">{formProblem}</p>}
                    </>
                  )}
                </section>

                <section className="quest-section" aria-labelledby={`${fieldId}-inputs`}>
                  <div className="quest-section-heading">
                    <h3 className="guild-heading" id={`${fieldId}-inputs`}>Inputs</h3>
                    {inputs.length < 20 && (
                      <button type="button" className="quest-button" onClick={() => setInputs((prev) => [...prev, { id: nextId.current++, scope: "shared", kind: "text", label: "", content: "", image: null, imageError: null }])} data-testid="quest-add-input">
                        <span aria-hidden="true">+</span> Add input
                      </button>
                    )}
                  </div>
                  {inputs.length === 0 && <p className="quest-help">Attach text or an image for this quest.</p>}
                  {inputs.map((i, n) => (
                    <div key={i.id} className="quest-input-card" data-testid={`quest-input-${n}`}>
                      <div className="quest-input-fields">
                        <select className={FIELD} aria-label={`Input ${n + 1} scope`} value={i.scope} onChange={(e) => patchInput(i.id, { scope: e.target.value as Draft["scope"] })}>
                          <option value="shared">Shared</option>
                          <option value="private">Private</option>
                        </select>
                        <select className={FIELD} aria-label={`Input ${n + 1} kind`} value={i.kind} onChange={(e) => patchInput(i.id, { kind: e.target.value as Draft["kind"] })}>
                          <option value="text">Text</option>
                          <option value="image">Image</option>
                        </select>
                        <input className={`${FIELD} quest-input-label`} aria-label={`Input ${n + 1} label`} placeholder="Input label" maxLength={120} value={i.label} onChange={(e) => patchInput(i.id, { label: e.target.value, autoLabel: false })} />
                        <button type="button" className="quest-icon-button" aria-label={`Remove input ${n + 1}`} onClick={() => removeInput(i.id)}>
                          <span aria-hidden="true">×</span>
                        </button>
                      </div>
                      {i.kind === "text" ? (
                        <>
                          <textarea className={FIELD} rows={3} aria-label={`Input ${n + 1} content`} placeholder="Input text" maxLength={10_000} value={i.content} onChange={(e) => patchInput(i.id, { content: e.target.value })} />
                          {i.scope === "private" && <p className="quest-help">This text stays in your browser. Guildhouse receives only its label and SHA-256 fingerprint.</p>}
                        </>
                      ) : (
                        <>
                          <div className="quest-attachment">
                            {i.image && (
                              <figure>
                                <img src={i.image.url} alt={`Preview of input ${n + 1}`} data-testid={`quest-input-${n}-preview`} />
                                <figcaption>
                                  <p className="quest-filename">{i.image.file.name}</p>
                                  <p className="quest-help">
                                    {i.image.mediaType}, {kib(i.image.bytes)}
                                  </p>
                                  <code className="quest-help" title={i.image.sha256}>SHA-256 {i.image.sha256.slice(0, 16)}…</code>
                                </figcaption>
                              </figure>
                            )}
                            <label className="quest-button quest-picker">
                              <input type="file" accept="image/png,image/jpeg,image/webp" aria-label={`Input ${n + 1} image · ${i.image ? "Replace image" : "Choose image"}`} aria-invalid={!!i.imageError} aria-describedby={`${fieldId}-image-${i.id}-help${i.imageError ? ` ${fieldId}-image-${i.id}-error` : ""}`} onChange={(e) => void pickImage(i.id, e.target.files?.[0])} />
                              <span>{i.image ? "Replace image" : "Choose image"}</span>
                            </label>
                            {!i.image && <span className="quest-help">PNG, JPEG or WebP · Up to {MAX_IMAGE_BYTES / (1024 * 1024)} MiB</span>}
                          </div>
                          {i.imageError && <p className="quest-help quest-error" role="alert" id={`${fieldId}-image-${i.id}-error`}>{i.imageError}</p>}
                          <p className="quest-help" id={`${fieldId}-image-${i.id}-help`}>
                            {i.scope === "private"
                              ? "This image stays in your browser. Guildhouse receives only its label, type, size and SHA-256 fingerprint."
                              : "Uploads when you post. The quest requires a local model with vision enabled (GUILDHOUSE_LOCAL_VISION=1)."}
                          </p>
                        </>
                      )}
                    </div>
                  ))}
                  {inputsBad && <p className="quest-help">Each input needs a label and text or an image.</p>}
                  {tooManyImages && <p className="quest-help quest-error">At most {MAX_IMAGE_INPUTS} images per quest.</p>}
                </section>
              </div>
            </div>

            <footer className="quest-footer">
              {notice && <p className="quest-help quest-warning" role="status" data-testid="quest-notice">{notice}</p>}
              {error && <p className="quest-help quest-error" role="alert" data-testid="quest-error">{error}</p>}
              <div className="flex justify-end gap-2">
                <button type="button" className="quest-button" onClick={onClose}>Cancel</button>
                <button type="submit" disabled={!ready} className="quest-button quest-submit" data-testid="quest-submit">
                  {busy ? "Posting…" : "Post quest"}
                </button>
              </div>
            </footer>
          </form>
        )}
      </div>
    </div>
  );
}
