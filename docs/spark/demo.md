# Spark demo: one intake form, read and approved on this machine

One quest from start to finish, with nothing leaving the machine. MiniCPM-V 4.7 1B, running in llama.cpp on loopback,
reads a fictional clinic intake form (14 fields, 4 blank) in two strips with the 4x projector. Guildhouse checks the
reply against the form schema, writes the file itself and asks about every field again. Empty fields are marked blank on
the review card. Doubtful fields are marked too: a field the verify pass disagrees on, a label two strips read
differently, or a field count that differs from the 14 expected. The owner reviews the card next to the image and
approves it. The output stays as evidence under its SHA-256, and the approval becomes a decision in Score memory, so
"Why did we accept the demo_intake form?" has an answer.

The real runs behind this script, with every number, are in [m4-demo-run.md](m4-demo-run.md).

## What you need

- Apple silicon Mac (the runs used one), Node 22.12+, Corepack, and Make. Run `make setup` in the repo.
- llama.cpp's `llama-server`: `brew install llama.cpp` on macOS or follow the [llama.cpp installation guide](https://github.com/ggml-org/llama.cpp#quick-start). The recorded runs used build 12359.
- Download these two GGUF files from the root of [openbmb/MiniCPM-V-4.7-1B-gguf](https://huggingface.co/openbmb/MiniCPM-V-4.7-1B-gguf):

| File | Bytes | SHA-256 |
|---|---:|---|
| `MiniCPM-V-4_7-1B-Q4_K_M.gguf` | 672,003,680 | `f18f594747e5317ab490cff9c06339c9cfb89acbe2f02ebc48a4e167bc23576d` |
| `mmproj-model-f16-4x.gguf` | 901,033,888 | `1e0ab439877e6896ded59ff24cdd242fdffb236394f6fc4a5b019cbd60bb5f4a` |

M3e picked the 4x projector with 2 strips: it listed 43 of 45 fields on forms a–d, against 42 for the default 16x
projector (`mmproj-model-f16.gguf`) with 2 strips and 37 for 16x on the whole image.

## Setup

Two terminals. Everything listens on `127.0.0.1` only.

**1. Create a key once**, so other pages in your browser cannot call the model server. Keep it out of the repo:

```sh
mkdir -p ~/spark-spike && (umask 077; set -C; openssl rand -hex 32 > ~/spark-spike/.local-key)
```

If you already have a key, reuse it. Both Make targets accept `LLAMA_KEY_FILE` if yours is elsewhere.

**2. Start Guildhouse and llama-server with the 4x projector** (repo root in the first terminal; replace the paths):

```sh
make start MODEL=/path/to/MiniCPM-V-4_7-1B-Q4_K_M.gguf MMPROJ=/path/to/mmproj-model-f16-4x.gguf LOCAL_DATA_DIR=.data/demo
```

This requires a free model port (`LLAMA_PORT`, default 8080). Guildhouse starts after llama-server reports healthy
(up to 60 seconds).

Alternatively, run the servers separately: start `make llama MODEL=… MMPROJ=…` in its own terminal and use
`make llama-status` to inspect HTTP health (`{"status":"ok"}` when ready). Start Guildhouse without `MODEL`:

```sh
make start LOCAL_DATA_DIR=.data/demo
```

Open <http://127.0.0.1:4317>. In **Settings → Local model**, wait for **Ready**. No live-mode toggle is needed.
If the server cannot be reached, the UI shows why and quests stay queued; nothing switches to mock or cloud.

**3. Set up the guild** (another terminal, repo root):

```sh
corepack pnpm demo:form --setup-only
```

It checks that local vision is ready and creates the guild "Harbourline Front Desk" with its records clerk Ines,
who may use `workspace.write`. It does not post a quest; do that from the questboard (step 0).

Without `--setup-only`, the script also uploads `docs/spark/demo/demo_intake.png` and posts the quest itself, the way
the M4 runs did: "Digitize demo_intake.png", the form schema, `expectedFields: 14`, `extractionTiles: 2`, human
review. It prints the ids and never approves anything. Add `--wait` to have it return when the quest reaches review.
In the real runs that took 29–32 s.

## Click path

Open <http://127.0.0.1:4317>.

0. **Post the quest.** Pick "Harbourline Front Desk" in the guild menu, then **+ New quest**. Enter
   `Digitize demo_intake.png` in **Quest title**. Select Ines under **Celestial** and tick **Read a form**. This fills
   the standard wording, selects human review, and adds an image input. Under **Inputs**, select **Choose image** and open
   `docs/spark/demo/demo_intake.png`. Check the thumbnail and filename, then set **Expected fields** to `14` and
   **Read in** to **2 strips**. Leave **Token cap** blank to use 40,000 tokens or the guild cap, whichever is higher.
   Select **Post quest** at the bottom of the dialog.
1. **Questboard.** Open the **Quest ledger** at the bottom. "Digitize demo_intake.png"
   is on the board. The quest log shows Ines reading the strips, merging fields, and verifying them one at a time.
   The hall label and Ines's details show the current step. When the run ends, Ines is "waiting for owner" and the inbox
   shows **Review: Digitize demo_intake.png**.
2. **Review card.** Click the card in the inbox. At the top is the structured check. It shows any flags first:
   *possibly incomplete*, *possibly extra fields*, fields that *need a human check*. Below them is every field as
   written: blanks marked **blank**, a field the verify pass flagged marked **check**, and a label two strips read
   differently shown with both readings. Under that are the acceptance criteria, the image's thumbnail, label and
   hash, and the output file with its hash (**View** shows the kept copy).
3. **Image next to the fields.** Click the thumbnail. The form opens at full size with the field list beside it.
   Compare them, then close it with ✕ or Esc.
4. **Approve.** Click **Accept (a)** on the card. The quest moves to **Done** and the inbox is empty. Approving checks
   that the evidence copy still matches its hash. It runs no external action.
5. **Ask why.** In the left menu, open **Archives**. Type `Why did we accept the demo_intake form?` and click **Ask**.
   The answer is the approved decision "Accept form demo_intake.png: Digitize demo_intake.png". It holds the selected
   option (accept `forms/demo_intake.json`, with its full SHA-256), the owner's note, the field count and verify result,
   any flags the owner accepted over (as dissent), and the evidence: the output file as a source, `sha256:` prefix shown.

Screenshots of this path on a real run: `~/spark-spike/m4/1-questboard.png` to `5-score-why.png` (not in the repo).

## The held-out variants

The same form at twice the resolution and as a scan (grayscale, rotated 1.5°, light blur and noise). They were made
with the demo form, before any run, and nothing was tuned on them:

```sh
corepack pnpm demo:form --image=docs/spark/demo/demo_intake_2x.png
corepack pnpm demo:form --image=docs/spark/demo/demo_intake_scan.png
```

In the real runs the 2x image left out the blank Email field. The card flagged it *possibly incomplete (13 of 14)*. The
run also took 65 s and 40,867 tokens, over its 40,000 cap. Images are now charged by size before a run, so this quest's
verify pass is skipped and every field is flagged unchecked instead. See [m4-demo-run.md](m4-demo-run.md#the-token-cap).

`corepack pnpm demo:make-forms` regenerates all three images and `demo_intake.truth.json` with the Chromium that Playwright
already installs. The committed images are the ones the runs used. Their hashes are in m4-demo-run.md.

## Rehearse without a model

`e2e/demo.spec.ts` follows the same path against `e2e/fake-llama.mjs`, a scripted stand-in for llama-server on
`127.0.0.1:4398`. It reads no image: its answers come from the truth file, with one strip conflict (Emergency Phone)
and one verify disagreement (Allergies) planted so the flags show. Playwright starts the fake and a second Guildhouse
for it on `127.0.0.1:4397`:

```sh
corepack pnpm build:web && corepack pnpm exec playwright test e2e/demo.spec.ts   # screenshots in test-results/demo/
```

It is part of `pnpm smoke`. It shows that the flow and the gates work, not how well a model reads the form.

## Stop everything

Press Ctrl+C in the `make start` terminal. If you used `make llama` separately, press Ctrl+C there too.
Check that nothing is left listening (adjust the ports if you overrode them):

```sh
lsof -nP -iTCP:4317 -sTCP:LISTEN; lsof -nP -iTCP:8080 -sTCP:LISTEN   # both print nothing
```

## What the demo shows, and what it does not

- **Shows:** one form read on-device end to end. The image goes only to a loopback server and the cost is in tokens,
  not money. The host writes and checks the output, blanks are marked, doubts are flagged, a person decides, and the
  decision can be found again with its evidence hash.
- **Does not show:** reading real or handwritten forms. All three images are typed, synthetic and made by us.
- **Does not show:** a flag on the demo form itself. In the real runs (two in M4, two at the code freeze) every field was
  right and nothing was flagged, so the flags appear on the 2x run (possibly incomplete in M4; every field unchecked at the code freeze, when its
  verify pass was skipped for the token cap) and in the fake-server rehearsal.
- **Does not show:** that the verify pass catches errors. It had no error to catch on the demo form, and it did not
  notice the field missing from the 2x run, because it only asks about fields that were listed.
- **Does not show:** any model other than MiniCPM-V 4.7 1B (Q4_K_M), or any server other than llama.cpp build 12359.
