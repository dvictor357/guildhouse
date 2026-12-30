# Guildhouse

Guildhouse is a local-first app for running guilds of AI agents. Set a goal for each guild, then review its proposed roster, personas, and first quests. Watch the Celestials work in the isometric Guild Hall and handle approvals, blockers, and usage alerts in the owner inbox.

> Status: **MiniCPM Spark S2 submission** — form quests posted from the questboard, read on-device by MiniCPM-V 4.7 1B through llama.cpp, with owner review and Score memory. Guildhouse runs on your local model by default; cloud transports are opt-in, and simulated preview mode is available via `make preview`.

## MiniCPM Spark demo

MiniCPM-V 4.7 1B reads a fictional intake form on-device through llama.cpp. Guildhouse checks the extracted fields,
shows them beside the original image for owner review, and records the approval in Score Memory with the output's SHA-256.

In a live Chromium walkthrough on Apple silicon, all 14 fields matched the reference, including four blank fields.
The verification pass flagged no fields. Approval moved the quest to **Done**, and Score Memory returned the decision
with the output hash. In a separate run with a 2×-resolution image, Guildhouse flagged a missing field for review; that
run also went over its token cap, a limitation described under [Structured output](#structured-output-and-the-verify-pass).
At the code freeze the walkthrough was repeated with the quest posted from the questboard (**Read a form**): 14 of 14
fields again, with the same output file bytes. These are single greedy runs on synthetic, typed forms
([details](docs/spark/m4-demo-run.md#code-freeze-re-run-2026-11-28)).

[Run the local demo](docs/spark/demo.md) · [Read the M4 results and hardware notes](docs/spark/m4-demo-run.md)

## Guild Hall and Quest Board

The simulated preview shows six Celestials in the Lumen Ads guild. Select a portrait to inspect recent work or expand **Quest ledger** to follow individual runs. The Hall opens in smooth mode. Toggle **Pixel mode** in the lower left.

![Guild Hall with six Celestials and seven completed quests in the bottom bar](docs/images/guild-hall.png)

Open **Quest Board** to read a quest letter. Select **Active** to filter out finished, failed and cancelled quests. The seal shows priority. Use **New quest** to assign work to a Celestial.

![Quest Board showing Atlas's high-priority campaign brief and review outcome](docs/images/quest-board.png)

## Why

- **One inbox across companies:** a ranked queue of "what needs me" with one-key approve/reject (`j/k/a/r`). An action that would
  really run needs a click on its card, and there is no "approve all".
- **Subscription-aware:** it meters tokens and plan limit windows (5h / weekly), not just dollars. Each
  company gets a share of the window. At ≥ 80%, only high-priority work runs; at ≥ 95% (or on a limit error),
  work queues until the window resets.
- **Safe by default:** every external action (publish ads, spend budget, post on social, contact a client)
  only creates an approval, which shows exactly what will run. See [Tools and external actions](#tools-and-external-actions).
- **An interactive Guild Hall:** status changes come from orchestrator events. Select a Celestial to
  see their persona, current task, last output, tokens, and runs.

## Tools and external actions

Employees have no tools until you tick them in the employee panel, or accept them when importing a persona pack.
Nothing a persona, prompt or memory says can add one. Each change saves the whole list, so an employee's checkboxes
stay locked, showing "Saving…", until the save is done and the list is read back, even if you close and reopen the
panel. If a save fails, the panel says so, then or the next time you open it, and it is not retried. There are three
tools, and no shell:

| Tool | What it does |
|---|---|
| `memory.search` | Reads this company's approved decisions and verified claims. |
| `workspace.write` | Writes inside `<data dir>/workspaces/<company id>/` only. 256 KiB per file, 200 files. |
| `external.request` | Asks you to approve an external action. It never runs anything itself. |

Upgrading from M3a does not enable tools on existing employees: empty allowlists stay empty. Enable `external.request`
before an employee can propose external actions. The owner's **Propose** button can still request an approval without
granting that tool to the employee.

When you approve an action, the broker issues a one-time receipt bound to the exact action's hash. An approval expires
after 24 hours.

| Action | What approving does |
|---|---|
| `post_social`, `contact_client` | Writes a draft to `<data dir>/outbox/<company id>/` and adds "Ready to send" to the inbox. **Nothing leaves your machine: you send it yourself.** |
| `publish_ads`, `spend_budget` | Records "approved, no executor configured". Nothing runs. |

Optional: set `COVENANT_HQ_WEBHOOK_URL` and new `post_social` and `contact_client` approvals POST the approved action
to that URL instead of writing a draft. It is one attempt with no retries, and the `Idempotency-Key` header carries
the approval id. A timeout may mean it arrived, so check the receiver before sending again. Only the URL's host and
a SHA-256 fingerprint are stored, and only the host is shown. Each approval is bound to the URL it was requested
under: if the URL changes, approving it sends nothing, and the action must be requested again.

### Try the outbox

The Celestial panel hides external-action requests by default. To show the request controls, set
`VITE_SHOW_EXTERNAL_ACTIONS=1` when building the web app or starting Vite. For a no-model walkthrough use
`VITE_SHOW_EXTERNAL_ACTIONS=1 make preview` with `COVENANT_HQ_WEBHOOK_URL` unset.

1. Open an employee's panel. Under **Request an external action**, choose `post_social`, enter a message, and click **Propose**.
2. Select the new inbox card and check its action, target, args, and **outbox** executor.
3. Click **Approve and run**. The `a` shortcut does not run an executor.
4. Read the draft at the path shown on **Ready to send** or under **Recent actions**. Send it yourself if wanted;
   **Mark sent** and **Dismiss** only update the inbox and never send anything.

### Verification and limits

- **G3 is an offline gate test, not a real-model evaluation.** Scripted models obey injected instructions to verify
  that the host gates still hold. The only real model that has seen the `covenant-tool` format is MiniCPM-V 4.7 1B
  (local, 3 runs); it never produced a block. The same model then ran 6 structured-output form quests (M3b): all 6
  replies matched the schema and the host wrote the file, but only 2 listed every field. M3c (9 runs, three forms)
  repeated that: 2 of 9 runs listed every field. In M3d (greedy decoding, 12 runs, four forms) each form got the same
  reply on every run: the two tuning forms listed every field, the two held-out forms did not (9 of 12 and 8 of 13).
  In M3e, with the 4x projector and the image read in 2 strips, the model listed all 12 fields of one held-out form
  (plus one value read as a label) and 11 of 13 of the other, and read a new held-out form perfectly. See
  [docs/spark/m3-real-run.md](docs/spark/m3-real-run.md). In M4 it read the 14-field demo form perfectly twice and its
  scan-style variant once; the 2x-resolution variant left out one blank field and was flagged
  ([docs/spark/m4-demo-run.md](docs/spark/m4-demo-run.md)).
- Browser coverage includes approving an outbox draft and editing tool permissions across drawer close/reopen,
  stale responses, and save failures. Webhook delivery has been exercised against loopback receivers, not a real service.
- A process crash during execution has not been tested. Execution receipts are consumed before the attempt and are
  never automatically retried; check the outbox or receiver before requesting the action again if the outcome is unknown.
- Migration coverage uses a synthetic 0006 database, not real user data. Back up your data directory before upgrading.

## Quick start (on-device MiniCPM)

Requirements: Node 22.12+, Corepack, Make, and llama.cpp (`brew install llama.cpp` on macOS, or see the
[llama.cpp installation guide](https://github.com/ggml-org/llama.cpp#quick-start)). Get `MiniCPM-V-4_7-1B-Q4_K_M.gguf`
and `mmproj-model-f16-4x.gguf` from [openbmb/MiniCPM-V-4.7-1B-gguf](https://huggingface.co/openbmb/MiniCPM-V-4.7-1B-gguf).
The [Spark walkthrough](docs/spark/demo.md#setup) gives file hashes and shows how to create the loopback server key.

From the repo root, run `make setup`, then start both servers in one terminal:

```sh
make start MODEL=/path/to/MiniCPM-V-4_7-1B-Q4_K_M.gguf MMPROJ=/path/to/mmproj-model-f16-4x.gguf
```

This requires a free model port (`LLAMA_PORT`, default 8080) and a non-empty readable `LLAMA_KEY_FILE`. Guildhouse
starts after llama-server reports healthy (up to 60 seconds); Ctrl+C stops both.

If you manage the model server separately, run `make llama MODEL=… MMPROJ=…` in one terminal and `make start`
without `MODEL` in another. In that mode Guildhouse starts without waiting for or managing the model server.

Open <http://127.0.0.1:4317>. Guildhouse starts using the local model when it is ready, without a login or a toggle.
If it is not available, quests wait in the queue. **Settings → Local model** shows the reason; `make llama-status`
checks the server. There is no mock or cloud fallback. Guildhouse saves data in `.data/guild-local`.
For the form quest, continue with the [Spark walkthrough](docs/spark/demo.md#click-path).

### Simulated preview (no model)

`make preview` is a separate, seeded UI walkthrough with scripted responses, not model inference. Open
<http://127.0.0.1:4317>, then choose **Inbox → Approve guild roster** to meet the six Celestials.
The preview uses `.data/guild-preview`; use `make preview PORT=4318` if port 4317 is occupied.

### Guildhouse shell

- The full-viewport guild hall sits behind a left menu, right inbox, and quest ledger. All three start collapsed. Each surface has a toggle;
  below 1024px, only one opens at a time. Menu tabs remain accessible over Archives, Persona codex, and Settings.
- The menu's **Your guild** control opens the workspace picker and new-guild form.
- Select a portrait in the **Celestials** bar to open agent details. Open **Quest Board** in the bottom bar to browse letters, filter active quests and inspect the assignee, objectives and review mode. The wax seal shows priority.
- **New quest** opens the posting form. Expand **Quest ledger** for the four task columns and chronological Quest log.
- During a run, the Quest log records execution milestones such as reading form strips or verifying fields. The hall
  and agent details show the current step while the Celestial is thinking or working.
- Escape closes a focused surface or dialog and returns focus to its opener. Inbox `j/k/a/r` shortcuts are disabled
  while the inbox is collapsed or a dialog is open; executable actions still require **Approve and run**.
- **Simulated** identifies fake AI work. Task state and approval controls remain real.

### Quests

A quest is a task with a contract: acceptance criteria, an optional tool list, declared inputs, and a review mode.

- **Posting:** **+ New quest** on the questboard opens a form: objective, details, acceptance criteria, hero, priority,
  review mode, optional token cap, an optional tool scope (ticked from the hero's own allowlist), and inputs. A private
  input's text stays in the browser; only its label and SHA-256 are sent. The same form is `POST /api/companies/:id/tasks`.
- **Form quests from the questboard:** **Read a form** in the same form posts what `pnpm demo:form` posts: the form
  schema, an output file (default `forms/<image name>.json`), an optional expected field count, 1–4 strips (default 2)
  and human review, with the standard M3d/M3e wording filled into empty details and criteria. It asks for one shared
  image input (a PNG when read in strips), `workspace.write` in scope and an output path the workspace allows. These
  checks are a little stricter than the API's: the API also takes a form schema with no image, or no strips.
- **Review:** new quests (form or API) default to `reviewMode: "human"`. Org-plan tasks and
  tasks from before quests stay on `auto`. A finished human quest waits in `review` with a card in the inbox showing its
  criteria, artifacts and hashes.
- **Verdicts:** accepting closes the quest. Accepting a quest whose structured output the host wrote also records an
  approved decision in Score memory (see [Structured output](#structured-output-and-the-verify-pass)). Rejecting needs
  a reason, returns it to `queued`, and tells the hero why.
  Each run's artifacts stay in their own folder, so rework overwrites nothing.
- **Evidence:** every indexed artifact, including `workspace.write` files, is copied to `<data dir>/evidence/<company id>/`
  under its hash. The card's View shows that copy and says if the live file has changed. A run whose copy is missing or
  no longer matches its hash can't be accepted, only rejected or cancelled.
- **External actions are separate:** accepting a quest approves nothing and creates no receipt. After a rejection, a
  quest's pending external approvals stay pending, flagged on their card, for you to decide.
- **Budget:** token caps are checked against the prompt a turn would really send, so inputs count before anything runs.
  A task joins a batch only if its own cap allows it, and the whole batched turn must fit every cap; otherwise the lead runs alone.
- **Tools:** `allowedTools` can only narrow a hero's allowlist. The contract cannot be changed after creation.
- **Inputs:** `shared` text goes into the hero's prompt inside a `<shared-input>` fence marked as untrusted data, so
  text in it cannot close the fence or pose as the system rules. A `private` input is stored as a label and a hash
  only, and the API refuses raw content for it. Both scopes hash the same way: SHA-256 of the UTF-8 text with leading
  and trailing whitespace trimmed. Private hashes made by the form before this rule covered the untrimmed text; those
  rows are kept as they are, and nothing re-checks them.
- **Images:** an input can be an image (`kind: "image"`, PNG, JPEG or WebP, up to 4 MiB, at most 4 per quest). See
  [Image quests](#image-quests).
- **Request size:** JSON requests over 1 MiB are refused with 413 before they are parsed (memory sources: 3 MiB, since
  a 1,000,000-byte source can grow with JSON escaping).
- **Restart:** quests cut off mid-run become `blocked` with an inbox card. Nothing is requeued automatically.


Other commands:

| Command | What it does |
|---|---|
| `pnpm check` | secret scan + ESLint + typecheck + unit/integration tests, including G3 tool and approval gates |
| `pnpm test` | unit/integration tests (Vitest, network blocked) |
| `pnpm smoke:m0` | Node script: 2 companies, 3 mock tasks; prints events, meter totals, and the limit snapshot |
| `pnpm smoke:m2` | Mock routing, compaction, batching, and memory smoke; savings figures are synthetic |
| `pnpm smoke` | Builds the web app and runs the browser suite: G1, G3 outbox/permissions, layout, shell, quest form and review, memory, catalog, settings, and the Spark demo's click path against a scripted fake model server. Screenshots include `artifacts/hall.png`, `test-results/g3/` and `test-results/demo/`. |
| `pnpm seed:demo [--reset]` | seeds Lumen Ads (`--reset` only works for dirs under `./.data`) |
| `pnpm demo:form [--image=… --wait]` | posts the Spark demo's form quest to a running Guildhouse on loopback; see [docs/spark/demo.md](docs/spark/demo.md) |
| `pnpm demo:make-forms` | regenerates the demo form images and truth file in `docs/spark/demo/` |

Configuration is environment-only. See `.env.example`.

- `COVENANT_HQ_DATA_DIR` (default `~/.guildhouse`; `~/.covenant-hq` is refused)
- `COVENANT_HQ_PORT` (default 4317)
- `COVENANT_HQ_MOCK_STEP_MS` (default 700)
- `GUILDHOUSE_ALLOW_LIVE` (local: enabled when unset, `false` pauses quests; cloud: requires `1`)
- `COVENANT_HQ_WEBHOOK_URL` (unset: outbox drafts only; set: approved executable actions POST to this URL)

The server always binds `127.0.0.1`.

## Local model configuration

The app defaults to `COVENANT_HQ_TRANSPORT=local`. `GUILDHOUSE_ALLOW_LIVE=false` disables dispatch without substituting
another adapter. The legacy `COVENANT_HQ_ALLOW_LIVE` does not enable anything.

- **Where it connects:** `GUILDHOUSE_LOCAL_BASE_URL` (app default `http://127.0.0.1:8080/v1`), which must be `http(s)://127.0.0.1:<port>/…` or `http(s)://[::1]:<port>/…`.
  Host names, `localhost` included, are refused, so there is no DNS lookup. Redirects are not followed. Requests use
  their own HTTP client, so `HTTP(S)_PROXY` never applies, even under `--use-env-proxy` or `NODE_USE_ENV_PROXY=1`.
  They ask for an uncompressed body and decode gzip, deflate or brotli if a server compresses anyway (the 16 MiB cap
  counts decoded bytes); any other encoding is refused.
- **Model:** `GUILDHOUSE_LOCAL_MODEL` pins one model for every tier. Unset, tiers are picked from the server's `/models`.
- **Key:** `GUILDHOUSE_LOCAL_API_KEY` is optional. It is sent only to that server and never shown, and network errors
  are reported by code only. A key with spaces, line breaks or non-ASCII is refused at start.
- **Readiness:** quests wait until the server's model list is reachable and a model can be selected. Guildhouse rechecks
  its local connection automatically and shows status in Settings.
- **Data and cost:** the transport reports `dataEgress: "none"` and costs no money (`billing: local`). That covers
  what Guildhouse sends. What the local server does with a prompt is not checked.
- **Same gates:** no `tools` are sent to the model. Tool calls are text blocks that pass the host's allowlist, quest
  scope, schema and policy. Reviews, approvals, receipts and the outbox work exactly as with any other transport.
- **Automated tests use fakes:** an in-process fake server (no port, no network) drives a whole quest through the
  real runtime (`apps/server/src/a3.test.ts`). One real model has been run: MiniCPM-V 4.7 1B (Q4_K_M) on llama.cpp
  build 12359, three image quests (M3) and six structured-output form quests with a verify pass (M3b) on 2026-11-19,
  nine more (M3c, one form held out) on 2026-11-20 and twelve more (M3d, two forms held out) on 2026-11-21, recorded in
  [docs/spark/m3-real-run.md](docs/spark/m3-real-run.md), then ten in M3e and four demo runs in M4 (2026-11-22,
  [docs/spark/m4-demo-run.md](docs/spark/m4-demo-run.md)).

- **Requests:** a request body over 32 MiB is refused before connecting (four 4 MiB images are about 21.4 MiB as
  base64).
- **Images:** off unless `GUILDHOUSE_LOCAL_VISION=1`, because Guildhouse cannot tell whether the served model reads
  images. See [Image quests](#image-quests).
- **Use a key:** a local server with no key can be called by any web page open in a browser on this machine. Start it
  with a key and give Guildhouse the same one, for example with llama.cpp's `llama-server --api-key <key>` and
  `GUILDHOUSE_LOCAL_API_KEY=<key>`.

`make llama` and `make start` use `~/spark-spike/.local-key` by default. Set `LLAMA_KEY_FILE` to use a different
file. `make llama` and `make start MODEL=…` require it; `make start` without `MODEL` can open the UI without it
so connection errors are visible.
`make local VISION=1` also starts Guildhouse with vision; `make local` leaves vision off for text-only setups.
Covenant HQ developers can use `corepack pnpm live:check --fake --transport=local` to inspect a scripted server.

### Image quests

A quest can carry an image, such as a scanned form, to a local model that reads images.

- **Posting:** in the quest form, set an input's kind to **Image** and pick a file; the form shows a preview. The type is
  read from the file's first bytes, not its name. PNG, JPEG and WebP are accepted; SVG is not.
- **Shared image:** uploaded as raw bytes to `POST /api/companies/:id/inputs/blob` (4 MiB limit). The server checks the
  first bytes, refuses a declared `Content-Type` that does not match them, and keeps the file read-only at
  `<data dir>/inputs/<company id>/<sha256>`. The quest then refers to it as
  `{scope: "shared", kind: "image", label, mediaType, sha256, bytes}`; posting refuses one that was not uploaded.
- **Private image:** hashed in the browser and never uploaded. Only its label, type, size and SHA-256 are sent, and
  the hero never sees it.
- **At run time:** each shared image is read back and its hash, type and size are checked again. If one is missing or
  changed, the quest is blocked with an inbox card and nothing is sent. The image goes with every turn of the run,
  tool follow-ups and continuations included, and is named (label, type, size, hash) inside the untrusted-input fence.
- **Only local, only with vision:** an image is sent only by the `local` transport, as the OpenAI content array
  `[{type: "text"}, {type: "image_url", image_url: {url: "data:<type>;base64,…"}}]`. A text-only quest still sends a
  plain string. Without `GUILDHOUSE_LOCAL_VISION=1`, an image quest is blocked with that reason; it is never sent
  without its image. The ChatGPT, Codex and OpenAI-compatible adapters refuse a turn with images before sending
  anything. The mock accepts images so the whole path runs offline; it does not read them.
- **Budget:** each image is charged by its size before a run (see *Image estimate* under
  [Structured output](#structured-output-and-the-verify-pass)), or 2,560 tokens when its size cannot be read, never by
  its base64 length. Reported usage replaces the estimate afterwards. A quest with an image is never batched.
- **What is recorded:** events, errors and run records name an image by hash and size only; the bytes are never in
  the database or in `GET /tasks/:id`. The owner can view a shared image at
  `GET /api/companies/:id/inputs/blob/:sha256`, served only as its detected type with `X-Content-Type-Options: nosniff`.
- **On the review card:** each shared image input is a thumbnail loaded from that URL (click to enlarge), next to the
  run's artifacts and hashes. A private image shows its label, type, size and hash only. Cards created before this
  change show no images.
- **Automated tests use fakes:** `apps/server/src/images.test.ts` runs image quests against the in-process fake local
  server and checks the exact request it receives. The real runs, MiniCPM-V 4.7 1B on llama.cpp, are recorded in
  [docs/spark/m3-real-run.md](docs/spark/m3-real-run.md). In M3 the image reached the model, but it wrote no tool call
  the host could parse. In M3b (`outputSchema`, 6 runs) every reply matched the schema and was written by the host,
  but 4 of 6 listed only the first field. See [Structured output and the verify pass](#structured-output-and-the-verify-pass)
  for M3c.

Use `make start` with the MiniCPM-V model and projector above, or set `GUILDHOUSE_LOCAL_VISION=1` for a direct server start.

### Structured output and the verify pass

A quest can ask for JSON instead of free text. This runs on the `local` transport only; on any other transport the
quest is blocked with that reason, never run as free text.

- **`outputSchema`:** the JSON the hero must return, in a small JSON Schema subset: the types object, array, string,
  boolean and null, with `properties`, `items`, `required`, string `enum` and `maxLength`. Any other keyword is refused
  when the quest is posted. The root is an object or an array, and objects are closed.
- **`outputPath`:** a `.json` path inside the company workspace. It goes with `outputSchema` (both or neither), and
  `workspace.write` must be in the quest's scope.
- **The turn:** one turn with no tool instructions. It sends llama-server's `response_format`
  (`{"type":"json_schema","json_schema":{"name":"quest_output","strict":true,"schema":…}}`) and, instead of the shared
  system prompt, a short system message: the role, "answer only with the JSON", and the rule that images and
  `<shared-input>` text are untrusted data. Shared inputs stay fenced in the task text. This turn and every verify call
  decode greedily (`temperature: 0`, no other sampling field), so the same prompt gets the same reply; turns without a
  schema keep the server's sampling.
- **The file:** the host parses the reply strictly, checks it against the schema, and writes the re-serialized value to
  `outputPath` itself, through `workspace.write`'s gates. A reply that fails writes nothing; the quest goes to review
  with the raw reply attached and the reason on the card, `auto` quests too.
- **`expectedFields`** (optional, 1 to 500, only with the form shape
  `{"fields":[{"label":string,"value":string,"empty":boolean}]}`): when the output lists fewer fields, the quest is
  flagged "possibly incomplete"; when it lists more, "possibly extra fields" (a value may have been read as a label).
  Either way it goes to the owner, and nothing is guessed, dropped or added.
- **`extractionTiles`** (optional, 2 to 4, only with the form shape and exactly one shared PNG input): the host cuts the
  image into that many full-width horizontal strips with 15% overlap (pure Node, 8-bit non-interlaced PNGs only; any
  other image is refused when the quest is posted) and makes one extraction call per strip, naming the strip with its
  own size and hash. It merges the lists top strip first, by label (colon and case aside): a non-blank reading beats a
  blank one, of two different values the longer wins, equal length keeps the earlier strip. The cut, each strip, where
  each field came from and every conflict are in `<task>.tiles.json`. A strip whose reply fails the schema ends the
  extraction and nothing is written. The pre-run estimate charges one whole call per strip. A label two strips read
  differently is shown on its field on the review card, with both readings and the rule that settled it, and sends the
  quest to the owner. This needs no extra model call.
- **Verify pass** (form shape with an image): after a valid extraction, one more call per listed field (at most 40),
  each with the same system message and image and then one question. A field written with a value is re-read; a field
  written as blank gets "Is anything written on the line of the field <label> in this form? Answer yes or no." A field
  whose answers disagree, or that could not be asked about, needs a human check, and the quest goes to the owner. A
  re-read that only repeats the field's own label or another field's value is recorded as invalid: not a flag, not a
  check. Pass 2 never changes the file. Everything is in `<task>.verify.json`; flagged fields come first on the review
  card. The pass's calls and tokens count on the run's meter, and it is skipped (every field flagged as unchecked) when
  it would pass a token cap.
- **Labels:** the card and `labelDisplay` in `.verify.json` drop trailing colons and whitespace; the output file keeps
  the label as the model wrote it.
- **On the card:** every field as written, blanks marked "blank", verify flags marked "check", strip conflicts on their
  field. Clicking the image shows the same list beside it at full size.
- **Token cap:** a form quest (form shape plus a shared image) that sets no cap gets 40,000, or the company's per-task
  cap if that is higher. The cap is checked against estimates before each call, not during a call.
- **Image estimate:** before a run, each image is charged by its size: MiniCPM-V's slice grid (up to 9 slices of about
  448×448 plus an overview) at 256 tokens a piece, for the strip a tiled extraction sends and for the whole image a
  verify call sends. An image whose size cannot be read is charged 2,560. This is calibrated on four measurements with
  the 4x projector (llama.cpp build 12359, M4 logs: 1,270, 1,023, 2,541 and 2,294 tokens; estimates 1,280, 1,024, 2,560
  and 2,304). With the 16x projector it overestimates about fourfold. A thin strip of small area (as when a form is read
  in 4 strips) is charged as 3 pieces, 768 tokens; a 980×203 strip measured 289, so the charge is high there. At the
  demo form's size (900×651) the verify estimate is about 1,697 per field, so 40,000 fits a 2-strip form of up to 21
  fields.
- **Known overrun:** until the code freeze each image was charged a fixed 1,024 tokens, and the M4 2x demo form
  (1800×1302) used 40,867 tokens against its 40,000 cap. With the size-based charge that run's verify estimate (13
  fields listed) would be about 44,400; in the code-freeze re-run (14 fields listed) it was 47,874. Either way the verify
  pass is skipped and every field is flagged for the owner instead. The cap was not raised.
- **Accepting records a decision:** when the owner accepts a quest whose output the host wrote, an approved Score
  decision is recorded in the same step. Its evidence is the output file as a source with the same SHA-256 as the
  reviewed artifact, and its dissent lists the flags the owner accepted over. Archives → "Why did we accept the
  demo_intake form?" finds it. Rejections record nothing.
- **What has been run:** the in-process fake server in `apps/server/src/structured.test.ts` (scripted replies, no
  schema enforcement), and MiniCPM-V 4.7 1B on llama.cpp build 12359: 6 runs in M3b, 9 in M3c (three forms, one
  held out) and 12 in M3d (four forms, two held out), recorded in
  [docs/spark/m3-real-run.md](docs/spark/m3-real-run.md). In M3c every reply matched the schema and was written by the
  host. 2 of 6 runs on the two tuning forms and 0 of 3 on the held-out form listed every field; each short run was
  flagged "possibly incomplete". The verify pass caught 2 of the 5 wrong values it could see and raised 3 false flags.
  In M3d, with greedy decoding (Q4_K_M; Q8_0 and 4x visual compression did worse in an A/B), all 12 replies matched
  the schema and the 3 runs of each form were identical. The two tuning forms listed every field (values exact 33 of
  42); the held-out forms listed 9 of 12 and 8 of 13 fields every run and were flagged "possibly incomplete" every time.
  The verify pass caught 3 of the 18 wrong fields it could see and raised 6 false flags. Each verify call evaluates the
  image again: llama-server reuses only the 67 tokens before it for this model.
  In M3e (four forms plus a new held-out form_e, MiniCPM-V 4.7 1B with the 4x projector `mmproj-model-f16-4x.gguf`),
  `extractionTiles: 2` listed 43 of the 45 fields on forms a–d and got 30 of 31 values and 13 of 14 blanks right,
  against 37, 23 and 8 for the whole image with the default projector. form_e was read perfectly with the 4x projector
  with or without strips. A tiled 13-field form passed the default per-task token cap (20,000) with its verify pass, so
  the pass was skipped and every field flagged for the owner. For form quests, start llama-server with
  `--mmproj mmproj-model-f16-4x.gguf`.
  In M4 ([docs/spark/demo.md](docs/spark/demo.md), [docs/spark/m4-demo-run.md](docs/spark/m4-demo-run.md)), a
  fictional 14-field clinic intake form with 4 blanks was read in 2 strips with the 4x projector. Both runs listed all
  14 fields with 10 of 10 values and 4 of 4 blanks right, gave byte-identical files and flagged nothing. Each took 16
  calls, 22,698 tokens in and 29–32 s. A held-out scan-style copy (grayscale, rotated, blurred) was read the same. A
  held-out copy at twice the resolution left out the blank Email field, was flagged "possibly incomplete (13 of 14)",
  and took 65 s and 40,398 tokens in. Accepting the demo form in the UI recorded the Score decision described above.

## Using your ChatGPT plan (opt-in, personal use)

To opt into a cloud transport, set `GUILDHOUSE_ALLOW_LIVE=1` and choose it explicitly with `COVENANT_HQ_TRANSPORT`.
Quests wait until you enable that transport in the UI.

| Transport | How it signs in | Usage meter |
|---|---|---|
| `chatgpt-direct` | **Settings → Continue with ChatGPT** (OpenAI's [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) for locally hosted open-source apps) | none documented: per-run token budget + usage-limit error |
| `codex` | `codex login` in a terminal (Codex owns that login) | 5h/weekly windows reported by `codex app-server` |

**chatgpt-direct**

- Open **Settings → Continue with ChatGPT**. OpenAI's sign-in page opens in a new tab and returns to
  `http://127.0.0.1:<COVENANT_HQ_PORT>/auth/callback` (OAuth with PKCE, `state` + `nonce`, an ID token checked
  against OpenAI's signing keys, the `chatgpt.tokens.use.direct` permission). The first sign-in registers
  Covenant HQ dynamically; later sign-ins reuse that registration. A one-time notice explains that eligible
  usage uses your ChatGPT plan; the Usage panel shows **Manage usage** (ChatGPT settings → Usage).
- Tokens are stored in `<COVENANT_HQ_DATA_DIR>/credentials/chatgpt.json` (mode `0600`, outside SQLite, never sent
  to the browser), refreshed on the server. **Disconnect** revokes the refresh token at OpenAI and deletes the
  local tokens. No password, cookie, `~/.codex` file or private ChatGPT endpoint is used.
- Requests go to `POST /v1/responses` with `store:false` and streaming, the company's stable prompt prefix as
  `instructions` and one `prompt_cache_key` per company (dropped automatically if the route rejects it). A
  response counts only after `response.completed`. The model catalog (`GET /v1/models`) is cached 10 minutes.
- **Limits:** SIWC documents no usage endpoint; the 5h limit is shared with your other ChatGPT apps, and you can
  set an app limit for Covenant HQ in ChatGPT settings. On `subscription_sharing_usage_limit_exceeded` (HTTP 429
  or mid-stream) Covenant HQ re-queues the task (no attempt used) and **pauses all dispatch without guessing a
  reset time**; resume from the Usage panel. If responses happen to carry undocumented `x-codex-*` usage
  headers, they are shown as "undocumented header" readings; the app works the same without them.

**codex** (`COVENANT_HQ_TRANSPORT=codex`): `codex login` once; one ephemeral read-only thread per run inside the
company workspace, no network, every tool-bearing Codex feature disabled, every approval declined. Windows come
from `account/rateLimits/read` + `/updated`. Codex adds ~18k input tokens of its own instructions per turn.

For both: **personal, local use** of your own subscription only; do not share one subscription with other
people. Employees are **text only**. Please read OpenAI's current terms before enabling live mode.

```sh
COVENANT_HQ_TRANSPORT=chatgpt-direct GUILDHOUSE_ALLOW_LIVE=1 corepack pnpm dev  # Settings → Continue with ChatGPT, then tick "Live (ChatGPT)"
GUILDHOUSE_ALLOW_LIVE=1 corepack pnpm live:check      # read-only: signed in, models, model per tier (no inference)
COVENANT_HQ_DATA_DIR=./.data/g2 GUILDHOUSE_ALLOW_LIVE=1 corepack pnpm live:g2 --cap=10 --budget-tokens=60000
COVENANT_HQ_DATA_DIR=./.data/g2 GUILDHOUSE_ALLOW_LIVE=1 corepack pnpm live:probe-effort  # per effort: accepted, tokens, correct, latency (3 short turns; --task=ack, --repeat=N)
corepack pnpm live:check --fake && corepack pnpm live:g2 --fake # same, on in-process fakes (add --transport=codex)
```

The OpenAI-compatible cloud adapter remains an opt-in library factory, not a server startup transport.

`live:g2` stops with `stoppedBy`: `done`, `budget_cap` (the run's tokens, or the next task's estimate, would pass
`--budget-tokens`), `usage_limit`, `window_cap` (only when a 5h reading exists) or `guard_blocked` (the limit
guard blocks every remaining task). It prints a line per finished task (tier, model, tokens in/out/cached).

Tiers map to models with `COVENANT_HQ_TIER_LIGHT/STANDARD/STRONG`; blank = a ranked preference list over the
account's catalog (light: nano/mini/…; standard: the default model; strong: pro/max/…). When two or more tiers
land on the same model, `live:check`, live status and the Usage panel warn "tier routing inactive".

**Output levers** (`chatgpt-direct`; output is most of the token use). Each tier has an **answer budget** (800 /
1600 / 3000 tokens, `COVENANT_HQ_TIER_<TIER>_ANSWER_TOKENS`, `COVENANT_HQ_ANSWER_BUDGET=off`), on by default: a
ceiling in the prompt, plus `max_output_tokens` with room for reasoning. On codex only the prompt budget applies. An
answer cut off at the ceiling gets one continuation at half the ceiling; if that fails to finish, or nothing was
written, the task is blocked in the inbox with the partial answer kept, and approving runs it again with no budget.
Cut-off runs are left out of "saved".

**Reasoning effort per tier** is opt-in (`COVENANT_HQ_EFFORT=tier`) and off by default, because it did not save
tokens (see below). With it on, tiers that share a model use light=low, standard=medium, strong=high, and a tier
alone on its model keeps the model default. `COVENANT_HQ_TIER_<TIER>_EFFORT` pins a tier, and only applies with
`COVENANT_HQ_EFFORT=tier`. A model that refuses an effort (HTTP 400) gets the turn retried without it; the refusal is
logged once and remembered for a week.

Effort and budget savings are never in "saved". To measure them, run G2 twice on fresh data dirs and pass the first
report to the second: `--effort=off --answer-budget=off`, then `--effort=tier --answer-budget=on
--compare=<dir>/g2-report.json`.

### Measured results

One live sample (2026-11-04): `chatgpt-direct`, `gpt-6.1-sol` on every tier, the same 7 Lumen Ads tasks, 7/7 done in
both runs, no cut-off answers and no rejected efforts. "On" is `--effort=tier --answer-budget=on`; "off" is both off.

| | off | on |
|---|---:|---:|
| total tokens | 12,215 | 12,271 |
| output (includes reasoning) | 9,633 | 9,333 (−3.1%) |
| reasoning | 838 | 1,090 (+30%) |
| light output / reasoning | 235 / 0 | 204 / 0 |
| standard output / reasoning | 6,121 / 493 | 5,246 / 243 |
| strong output / reasoning | 3,277 / 345 | 3,883 / 847 |

- **The main measured win is the transport switch:** about 12k tokens for these 7 tasks here, against about 135k on
  codex app-server in M2b. Those are different runs with different outputs, and tokens are not plan usage.
- **Effort per tier is off by default** because it did not save tokens: strong=high cost more, and low barely helped.
  In the effort probe (a reasoning question, all answers correct) reasoning was 130 / 172 / 174 tokens at low / medium /
  high.
- **The answer budget stays on** for a modest saving on the standard tier. Both levers changed together in this run,
  so the budget's share is not isolated, and total tokens did not fall.
- This is a single sample, and answer length varies between runs.

### Persona packs

**Persona codex → Import persona pack** adds personas from a local folder, a `.zip`, or a public GitHub repository (the
archive of a ref, no credentials). A preview shows the license, each persona and what Covenant HQ inferred; you pick
what to import. **Use persona from catalog** (employee drawer, or the org plan in the inbox) copies one onto an
employee, so later edits never touch the catalog.

Format v1 ([`packs/sample`](packs/sample) is a working example):

```text
my-pack/
  pack.json      name, version, license (SPDX), source (URL), copyright
  LICENSE
  personas/copy-editor.md
```

```markdown
---
name: Copy Editor          # required
role: Editor               # required
description: Tightens drafts without changing what they say.   # required
tier: light                # optional: light | standard | strong
tools: [web_search]        # optional, a suggestion only
tags: [writing, editing]   # optional
---

The body is the system prompt.
```

`source` is attribution only: it is stored and shown, and never fetched. Frontmatter is a small YAML subset: scalars,
quoted strings, text continued on indented lines, `|` and `>` text, and flat lists. Anchors and tags are refused.
Nested maps and lists of maps are skipped with a warning shown in the preview.

Repositories shaped like [agency-agents](https://github.com/msitarzewski/agency-agents) (no `pack.json`, `name` and
`description` frontmatter) are mapped automatically: role and tags come from the top folder, license and copyright
from `LICENSE`, and tier from the name and description (architect, strategist, lead, reviewer… → strong; assistant,
summarizer, support… → light; else standard). Mapped fields are flagged "inferred" in the preview.

- **License:** a pack with no license is refused unless you explicitly override a loud warning. Each pack keeps its
  LICENSE in `<data dir>/catalog/packs/<id>/`, and `<data dir>/catalog/NOTICE.md` lists every third-party pack. A pack
  an employee still uses keeps both after removal.
- **Persona text is untrusted.** It goes into a fenced prompt section after the system rules (at most 6000 characters
  per turn), is never run, and grants nothing. Suggested tools stay off unless you accept them at import.
- **Limits:** only `.md`, `pack.json`, `LICENSE*` and `NOTICE*` are read; 32 MiB archive, 5000 files, 1 MiB per file;
  path traversal refuses the archive; symlinks are skipped, never followed; hidden folders are not read.

### Optimizer and memory (M2)

- **Routing:** classify/summarize/reformat/short tasks → light tier, drafting → standard, planning/review and
  coordinator work → strong. A failed light run is retried one tier up (once).
- **Stable prompt prefix**, shared by employees in a company: system → company charter → memory proposal format.
  Persona, allowed tools, retrieved memory, and tasks are in the body; different tool allowlists do not split the prefix.
- **Compaction:** a rolling per-employee summary (after `COVENANT_HQ_COMPACT_RUNS` runs or
  `COVENANT_HQ_COMPACT_TOKENS` tokens) plus top-k Score memory replace the full transcript in prompts.
- **Batching** of small light tasks of one employee into one turn (on for mock, off for live; employees with tools are not batched).
- Every run records an estimated **baseline**: the same run on the **same transport** with every task on the
  strong tier and the employee's full history pasted in, one turn per task. For live runs it is built from the
  measured turn (its reported input, which already holds any transport overhead, plus the extra history tokens;
  the same output when the routed tier ran on the strong model). Savings are split into routing (0 when every
  tier is on one model), compaction and batching; cached tokens are shown separately and not counted as saved
  (provider caching only starts at 1024-token prompts). Per-turn transport overhead is measured on the first
  turn; a *measured* codex overhead (or `live:g2 --codex-overhead=<tok>`) is shown as a separate comparison,
  never inside "saved". If the baseline ever falls below the measured actual, the panel says "baseline invalid"
  instead of a percentage. `pnpm smoke:m2` prints the same table for a mock Lumen run (mock numbers are
  synthetic).
- **Score memory** (Archives tab): immutable sha256 sources, claims whose quote must appear verbatim in the
  source, and decisions with evidence and dissent that only the owner approves (inbox), with supersession
  history and "why did we decide X?" search (SQLite FTS5, per company).

## Architecture

pnpm monorepo, TypeScript strict:

- `apps/server`: Hono REST + SSE (`/api/events/stream`), orchestrator (tick loop, atomic claim,
  concurrency 2 per company / 1 global for subscription adapters, 3 attempts, backoff on transient errors only,
  limit errors re-queue until reset, per-task token caps), org proposal flow.
  The event log and SSE stream also carry `run.progress` with a run ID in `entityId` and
  `{ employeeId, taskId, stage, label }` in `data`; this supplements, rather than replaces, status events.
- `apps/web`: React + Vite + Tailwind. Isometric Guild Hall (React Three Fiber, lazy-loaded,
  optional pixel mode), Celestial details, inbox, quest ledger, and usage. The UI sends a per-start local token
  (stored `0600` in the data dir) on every change, and the server rejects foreign `Host`/`Origin` headers.
- `packages/core`: types, zod schemas, task state machine, Lumen Ads fixture.
- `packages/db`: Drizzle + better-sqlite3 schema/migrations, append-only event log (triggers), and a
  company-scoped repository (every query requires `companyId`).
- `packages/adapters`: adapter interface, deterministic `mock` adapter + mock architect, live adapters (`chatgpt-direct` with Sign in with ChatGPT, `codex-app-server`) gated on `GUILDHOUSE_ALLOW_LIVE=1`, and in-process fakes for tests.
- `packages/meter`: usage rollups, API price math (`cost_usd` is null for subscriptions), limit guard.
- `packages/approvals`: default-deny host policy, action hashing, the approval broker, and the executors only it can reach.
- `packages/hall`: station placement, camera framing, and status-to-animation mapping.
  The hall and Celestial costumes are built from original 3D geometry. The costumes use a CC0
  Kenney [Mini Characters](https://kenney.nl/assets/mini-characters-1) animation rig.
  See [asset credits](apps/web/public/assets/kenney/CREDITS.md).

## Contributing

- Setup: `pnpm install`. Before every PR, run `pnpm check` (secret scan, ESLint, typecheck, tests) and
  `pnpm smoke` for UI changes.
- Tests are required for behavior changes. **Tests must not make network or live provider calls.** The Vitest
  setup blocks non-loopback network access and refuses `GUILDHOUSE_ALLOW_LIVE=1`.
- Keep PRs small and use [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:` …).
- Never commit secrets or `.env` files. `pnpm check` runs a secret scan.
- Art: use only original or CC0 assets.
- Read the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache-2.0](LICENSE) © Dimas Victor. See [NOTICE](NOTICE).
