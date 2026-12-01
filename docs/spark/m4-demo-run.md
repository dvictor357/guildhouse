# M4: the demo form, end to end on the real model

Date: 2026-11-22. Same machine, llama-server build (12359) and model files as M3e: MiniCPM-V 4.7 1B Q4_K_M with the 4x
projector `mmproj-model-f16-4x.gguf`. Code: `9b140bf` (flag fixes and Score recording) plus the demo files, which were
committed unchanged in `59d46e1`. Every number below was measured in this session; nothing is estimated unless it says
so. Harness: `~/spark-spike/m4/` (outside the repo). The click path these runs follow is in [demo.md](demo.md).

**Result in one line:** the demo form (14 fields, 4 blank) was read perfectly in both runs: 14 of 14 fields, 10 of 10
values exact, 4 of 4 blanks. The repeat run produced a byte-identical file, and nothing was flagged. Accepting it in the
UI recorded an approved Score decision, which "Why did we accept the demo_intake form?" returns with the output's
SHA-256 as evidence. Of the two held-out variants, the scan-style one was read perfectly too, with the same file bytes.
The 2x-resolution one left out the blank Email field. The card flagged it *possibly incomplete (13 of 14)*, the run took
twice as long, and it used 40,867 tokens, more than the 40,000 form cap (see [The token cap](#the-token-cap)).

## What changed since M3e

- `8de905b` **Flag extra fields and strip conflicts.** More fields than `expectedFields` flags the quest *possibly extra
  fields*, on the same path as *possibly incomplete*. A label two strips read differently (from the merge in
  `<task>.tiles.json`) becomes a hint on that field on the card and sends the quest to the owner, with no extra model
  call. The card now lists every field as written, with blanks marked, and the image zoom shows that list beside the
  image. Form quests with no cap of their own get **`FORM_TOKEN_CAP` = 40,000** (or the company's cap, if higher).
- `9b140bf` **Record form approvals in Score memory.** Accepting a quest whose structured output the host wrote now
  makes an approved Score decision in the same transaction. Its evidence is the output file as a `run_output` source,
  whose SHA-256 is the reviewed artifact's. Its dissent lists the flags accepted over, and its rationale holds the
  owner's note, the image hash, the field count and the verify result. Before this, accepting a quest wrote nothing to
  Score.
- `59d46e1` **Add the Spark demo script:** [demo.md](demo.md), the demo images, `pnpm demo:form`, and a Playwright run of
  the click path against a scripted fake server (`e2e/demo.spec.ts`).

**Why 40,000.** From M3e's app runs: a 2-strip extraction used at most 3,264 tokens and a verify call at most 1,430 (in
plus out). The pre-run verify estimate charges about 1,441 per field (1,024 for the image, plus the question and the
output ceiling). 40,000 fits a tiled form of up to 25 fields at that estimate (3,264 + 25 × 1,441 = 39,289); with the
size-based image charge added at the code freeze, about 1,697 per field at this form's size, it fits up to about 21. The old
20,000 default skipped the verify pass of M3e's 13-field form_c (estimate 21,997), and would skip it for a 14-field form.

## The forms

Made by `scripts/make-demo-forms.mjs` (Playwright's Chromium) before any run, and not changed after. They show a
fictional clinic, "Harbourline Family Clinic, New Patient Intake": labels above boxed fields in two columns, four
sections, values typed in Courier. There are 14 fields, and Email, Policy Number, Referring Physician and Current
Medications are blank. All three images share `docs/spark/demo/demo_intake.truth.json`. Nothing was tuned on any of
them: the quest wording, schema and rules are M3e's.

| Image | Size | Bytes | SHA-256 | Role |
|---|---|---:|---|---|
| `demo_intake.png` | 900 × 651 | 59,637 | `b293e459b3340562e36566ce5c3771a026a1f371bb0a28d60720e0e7207e8ee3` | the demo form |
| `demo_intake_2x.png` | 1800 × 1302 | 136,991 | `241b427751b83d3c4e7c22b56e76f8b65df7011fb130c3e7c304e23dbed65c97` | held out: the same page at device scale 2 |
| `demo_intake_scan.png` | 980 × 719 | 214,563 | `974357119b574a4ae943a428fa63fee69fad19e6dcf936a538d14e6c93e50648` | held out: grayscale, rotated 1.5°, blur 0.55 px, light noise |

## Setup

One llama-server for all four runs, as in M3e: `-c 8192`, `127.0.0.1:8080`, prompt cache on (the server default), the
key from `~/spark-spike/.local-key` (never printed). Each run started a fresh Guildhouse process and data dir
(`.data/m4-app-<image>-run<N>`) serving the built UI on `127.0.0.1:4317`. The quest was posted with the repo's
`pnpm demo:form --image=… --wait`: 2 strips, `expectedFields: 14`, human review, no token cap set, so the quest got
40,000. `save_m4.mjs` saved the task, events, inbox and artifacts, and screenshotted the card. Order: demo_intake run 1
(then the click path, `walk_m4.mjs`), demo_intake run 2, 2x, scan. Scoring: `score_m4.py`, which uses M3e's scorer with
the demo truth file.

Checks: `/v1/models` without the key returned 401. `lsof` showed llama-server listening only on `127.0.0.1:8080` and
Guildhouse only on `127.0.0.1:4317` in every run. After the runs, `grep -rlF -f ~/spark-spike/.local-key` found the key
in 0 files across `~/spark-spike/m4`, the M4 and e2e-demo data dirs, `apps/`, `packages/`, `docs/`, `e2e/`,
`scripts/`, `test-results/` and the README. Both servers were stopped afterwards, with nothing left on 8080 or 4317.

## Per-run results (app, 4x projector, 2 strips, one greedy run each)

| Image | Fields listed / expected | Empty hits / misses / false alarms | Values exact | Verify: caught / missed / false flags | Flags on the card | Calls (extraction + verify) | Tokens in / out | Extraction | Queued → review |
|---|---|---|---:|---|---|---|---:|---:|---:|
| demo_intake, run 1 | 14/14 | 4 / 0 / 0 | 10/10 | 0 / 0 / 0 | none | 2 + 14 | 22,698 / 526 | 5.892 s | 31.489 s |
| demo_intake, run 2 (repeat) | 14/14 | 4 / 0 / 0 | 10/10 | 0 / 0 / 0 | none | 2 + 14 | 22,698 / 526 | 2.568 s | 29.242 s |
| demo_intake_2x (held out) | 13/14 (Email left out) | 3 / 1 / 0 | 10/10 | 0 / 0 / 0 | possibly incomplete (13 of 14) | 2 + 13 | 40,398 / 469 | 13.284 s | 65.010 s |
| demo_intake_scan (held out) | 14/14 | 4 / 0 / 0 | 10/10 | 0 / 0 / 0 | none | 2 + 14 | 22,705 / 555 | 5.192 s | 32.330 s |

- **No strip conflicts, no extra fields** in any run. The strips overlapped by two fields on the 1x and scan images
  (strip 1 listed 7, strip 2 listed 9, merged 14), and both strips read those two fields the same way.
- **Repeat:** run 2's file is byte-identical to run 1's (SHA-256 `38de07ec622c…`), and so are the verify readings.
  Reported tokens were identical. Run 2's extraction was faster because llama-server's prompt cache reused the strip
  prompts from run 1 (8 prompt tokens evaluated, against 2,798). The verify calls were not reused (18,895 evaluated
  against 18,962).
- **Scan:** the file has the same bytes as the demo form's (`38de07ec622c…`): the same 14 fields with the same values.
- **2x:** strip 1 listed 5 fields: it left out Email (blank) and Emergency Phone. Strip 2 supplied Emergency Phone;
  Email was in neither. The values it did list were all right. The verify pass asks only about listed fields, so it
  could not see the missing one. The count against `expectedFields` is what flagged it.
- **Image cost per call** (reported prompt tokens): about 1,433 per strip and 1,417 per verify call on the 1x and scan
  images. The 2x image cost 2,708 per strip and 2,691 per verify call, and the median verify prompt time was 3,945 ms,
  against 1,665–1,866 ms.
- **Memory:** llama-server after the four runs: RSS 2,869,696 KB, `phys_footprint` 2091 MB (peak 2185 MB).

## Cost per form

All local: no money is spent, and nothing leaves the machine. Per form, on this machine:

| | Calls | Tokens in / out | Queued → review | Of which verify |
|---|---:|---:|---:|---:|
| demo form (1x), 2 runs | 16 | 22,698 / 526 | 29.2–31.5 s | 25.6–26.7 s, 19,833 / 193 tokens |
| scan variant | 16 | 22,705 / 555 | 32.3 s | 27.1 s |
| 2x variant | 15 | 40,398 / 469 | 65.0 s | 51.7 s, 34,982 / 184 tokens |

The verify pass is most of the cost (86% of the tokens and 79–91% of the time in each run) and found nothing to flag in these
runs.

## The click path (run 1)

`walk_m4.mjs` followed [demo.md](demo.md) in Chromium against the run-1 server, with the real model's output. These
are the screenshots, kept outside the repo:

| File | What it shows |
|---|---|
| `~/spark-spike/m4/1-questboard.png` | the quest on the questboard, Ines "waiting for owner", the review card in the inbox |
| `~/spark-spike/m4/2-review-card.png` | the card: 14 fields as written, 4 marked blank, "14 fields checked, both readings agree", the image thumbnail and the output's hash |
| `~/spark-spike/m4/3-image-and-fields.png` | the form at full size with the field list beside it |
| `~/spark-spike/m4/4-approved-quest.png` | after **Accept**: the quest in Done, the inbox empty |
| `~/spark-spike/m4/5-score-why.png` | Memory, "Why did we accept the demo_intake form?": one approved decision |
| `~/spark-spike/m4/6-review-card-2x-flagged.png` | the 2x run's card with its *possibly incomplete* flag (not accepted) |

The Score answer was one decision, **approved**: "Accept form demo_intake.png: Digitize demo_intake.png", selected
option "Accept forms/demo_intake.json as written (sha256 38de07ec622c…)". Its evidence was one source whose digest is
the reviewed file's SHA-256, and it had no dissent, because nothing was flagged. Rationale, as stored: "The owner
accepted quest "Digitize demo_intake.png" after review. Output forms/demo_intake.json, sha256 38de07ec…, read from
demo_intake.png (sha256 b293e459…). 14 fields listed (14 expected), 4 blank. Verify pass: 14 fields checked, 0 flagged.
No flags." The task ended `done`, "accepted by owner", and the `quest.reviewed` event carries the decision id.

## The token cap

The 2x run used 40,867 tokens against its 40,000 cap. The cap is checked only before calls, against estimates, and the
verify estimate charges a fixed 1,024 tokens per image. For this run that came to about 24,400 (5,701 measured for the
extraction plus 13 × 1,441), so the pass went ahead. Each verify call then cost 2,691 prompt tokens, and nothing checks
the cap during the pass. At 1x (1,417 per call) the estimate is close to what is spent. For larger images it is not, so
the cap is a pre-run guard, not a hard limit.

**Since the code freeze (2026-11-28):** each image is charged by its size, from MiniCPM-V's slice grid at 256 tokens a
piece, calibrated on this run's llama-server log (1x whole 1,270 and strip 1,023; 2x whole 2,541 and strip 2,294
prompt tokens per image). For the 2x run the verify estimate becomes 5,701 + 13 × 2,977 ≈ 44,400, over the cap, so the
pass is skipped and every field is flagged unchecked, instead of running to 40,867. At 1x it is about 1,697 per field,
and 40,000 still fits a 14-field form. The cap is still checked only before calls, against estimates, and was not
raised. The numbers in this file are from the M4 runs, before this change.

## Rehearsal against the fake server

`e2e/demo.spec.ts` (in `pnpm smoke`) runs the same click path against `e2e/fake-llama.mjs`. That fake is scripted from
the truth file, reads no image, and plants one strip conflict (Emergency Phone) and one verify disagreement
(Allergies). It checks the card ("14 fields as written · 4 blank · 1 read differently in two strips", the **check**
mark, the strip hint), the zoom's field list, acceptance, and the Score answer with both flags as dissent and the
evidence hash. It passed. It shows that the flow and the gates work, not how well a model reads the form.

## Code freeze re-run (2026-11-28)

Same machine, llama-server build 12359 and model files (hashes checked against the table above), started with
`make llama` on `127.0.0.1:8080` with the 4x projector, and Guildhouse with `make local VISION=1` on `127.0.0.1:4317`,
fresh data dir. Code: the code-freeze commit (questboard **Read a form**, size-based image estimate). The guild and clerk
came from `pnpm demo:form --setup-only`; the quest was posted from the questboard, then reviewed, accepted and asked
about in Archives in a headless browser: Microsoft Edge (Playwright `channel: msedge`) for the first pass, and
Playwright's pinned Chromium for a second 1x pass on the final code after review fixes, with a fresh llama-server and
data dir. One greedy run per image per pass.

| Image | Fields listed | Exact (of 14) | Verify | Flags | Tokens in / out | Queued → review |
|---|---:|---:|---|---|---:|---:|
| demo_intake (1x), first pass | 14 | 14 | 14 calls, 0 flagged | none | 22,698 / 526 | 53.5 s |
| demo_intake (1x), final code | 14 | 14 | 14 calls, 0 flagged | none | 22,698 / 526 | 73.2 s |
| demo_intake_2x (held out) | 14 | 14 | skipped: estimate 47,874 > cap 40,000 | 14 fields unchecked | 5,840 / 356 | 15.0 s |

- **1x:** both passes wrote a file byte-identical to M4's (`forms/demo_intake.json`, sha256 `38de07ec…`) and the tokens
  matched M4 run 1 exactly. Accepting it moved the quest to Done, and "Why did we accept the demo_intake form?"
  returned one approved decision citing that hash. The wall times were longer than M4's 29–32 s; the machine was busy
  (a browser download during the first pass, a load average near 12 during the second), and this was not
  investigated further.
- **2x:** the size-based estimate skipped the verify pass, as intended, so the run stayed far under the cap and every
  field went to the owner as unchecked. It was not accepted. This time the extraction listed all 14 fields, all
  exact, where M4's run left out the blank Email field. Strip 1 listed 7 fields here and 5 in M4; why the greedy
  output differed between the two sessions is not known (one possibility is llama-server's prompt cache, since this run
  followed the 1x run on the same server). Treat both as single samples.
- **4-strip probe:** to check how thin strips are charged, the scan image was posted once with `pnpm demo:form
  --image=docs/spark/demo/demo_intake_scan.png --tiles=4`. Each 980×203 strip cost 289 image tokens (llama-server log),
  so the estimate now charges such a strip as 3 pieces (768), on the high side. That run listed 16 fields for 14 and was
  flagged *possibly extra fields* with 2 fields to check; it was left in review. 2 strips stay the recommended setting.

## Limits

- Three images of one synthetic, typed form, made by us, and one greedy run each in M4 (two for the demo form); at the
  code freeze, two more 1x runs, one 2x run and one 4-strip scan probe. Greedy runs repeated exactly on the demo form,
  so these are single samples of what this model does with these images, not rates.
- The demo form is easy for this setup: every field is in a labelled box and the values are typed. It tells nothing
  about handwriting, real scans, checkboxes or multi-page forms.
- The held-out variants are of the same form, so they test resolution and scan noise, not a new layout. M3e's form_e
  is the only held-out layout so far.
- In the 2-strip runs nothing was flagged that was not a real problem (the 4-strip probe's flags were not scored). But the verify pass caught no error either: it had
  none to catch on the 1x and scan images, and it cannot see a missing field.
- The flags that appear in the demo click path (a strip conflict, a verify disagreement) come from the scripted fake,
  not from the real model.
- The cap overrun above is real: the 40,000 cap held at 1x but was passed at 2x. The size-based image estimate added at
  the code freeze would have skipped that verify pass; the cap is still an estimate check before calls.
- Only MiniCPM-V 4.7 1B (Q4_K_M) with the 4x projector, on llama.cpp build 12359, was used.
