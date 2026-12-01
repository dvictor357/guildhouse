// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// `node scripts/make-demo-forms.mjs [out dir]` (default docs/spark/demo): the M4 demo form and two harder variants of it.
// A fictional clinic's new-patient intake form, 14 fields, 4 of them blank. Every name, number and place is made up; phone
// numbers use the fictional 555-01xx range and the email domain is example.test. Rendered by the Chromium that
// @playwright/test already installs, so no new tool is needed:
//
//   demo_intake.png        the demo form, 900 px wide (deviceScaleFactor 1)
//   demo_intake_2x.png     the same page at deviceScaleFactor 2 (held out)
//   demo_intake_scan.png   scan-style: grayscale, rotated 1.5 degrees, a light blur and light noise (held out)
//   demo_intake.truth.json label -> value, or "EMPTY" for a blank field (the same truth for all three)
//
// The forms were made once, before any model saw them, and are not changed to suit a model's results.
import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const OUT = resolve(process.argv[2] ?? "docs/spark/demo");
mkdirSync(OUT, { recursive: true });

/** Sections of rows; each row has one or two fields: [label, value | null]. */
const SECTIONS = [
  ["Patient", [[["Patient Name", "Imogen Vasquez-Hale"]], [["Date of Birth", "1987-03-22"], ["Phone", "555-0187"]]]],
  ["Contact", [[["Email", null], ["Home Address", "14 Larkspur Row, Eastmere"]], [["Emergency Contact", "Daniel Hale"], ["Emergency Phone", "555-0144"]]]],
  ["Insurance", [[["Insurance Provider", "Meridian Mutual"], ["Policy Number", null]]]],
  ["Clinical", [[["Primary Physician", "Dr. A. Okonjo"], ["Referring Physician", null]], [["Allergies", "Penicillin"], ["Current Medications", null]], [["Reason for Visit", "Persistent lower back pain"]]]],
];
const FIELDS = SECTIONS.flatMap(([, rows]) => rows.flat());

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const box = ([label, value]) => `<div class="f"><div class="l">${esc(label)}</div><div class="v">${value ? esc(value) : "&nbsp;"}</div></div>`;
const body = SECTIONS.map(([name, rows]) => `<div class="sec">${esc(name)}</div>${rows.map((r) => `<div class="row c${r.length}">${r.map(box).join("")}</div>`).join("")}`).join("\n");

const html = (scan) => `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;background:${scan ? "#e9e9e6" : "#ffffff"}}
.page{${scan ? "padding:34px 40px;" : ""}display:inline-block}
.sheet{width:900px;box-sizing:border-box;padding:26px 34px 22px;background:#fbfcfd;font-family:Helvetica,Arial,sans-serif;color:#1d2733;border:1px solid #c9d3dc;
  ${scan ? "transform:rotate(1.5deg);filter:grayscale(1) blur(0.55px) contrast(1.08);box-shadow:0 0 3px rgba(0,0,0,.25);" : ""}position:relative}
.hd{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:3px solid #2b6c8f;padding-bottom:8px;margin-bottom:4px}
.hd h1{margin:0;font-size:22px;letter-spacing:.3px}
.hd .sub{font-size:12px;color:#55636f}
.hd .code{font-size:11px;color:#55636f;text-align:right}
.note{font-size:11px;color:#6b7780;margin:6px 0 2px}
.sec{margin:14px 0 4px;font-size:12px;font-weight:bold;letter-spacing:1.5px;text-transform:uppercase;color:#2b6c8f}
.row{display:grid;column-gap:16px;margin:6px 0}
.c1{grid-template-columns:1fr}.c2{grid-template-columns:1fr 1fr}
.l{font-size:11px;font-weight:bold;color:#3d4a55;margin-bottom:2px}
.v{border:1.2px solid #8a98a5;border-radius:2px;min-height:26px;padding:4px 8px;box-sizing:border-box;font-family:'Courier New',Courier,monospace;font-size:16px;color:#173a7a;background:#fff}
.foot{display:flex;justify-content:space-between;font-size:10px;color:#8a949c;margin-top:16px}
.noise{position:absolute;inset:0;pointer-events:none;opacity:.16;mix-blend-mode:multiply}
</style></head><body><div class="page"><div class="sheet">
<div class="hd"><div><h1>Harbourline Family Clinic</h1><div class="sub">New Patient Intake</div></div><div class="code">Form HFC-NP-2<br>Page 1 of 1</div></div>
<p class="note">Synthetic demo form. All names, numbers and addresses are fictional.</p>
${body}
<div class="foot"><span>Front desk use only: file with the patient record.</span><span>HFC-NP-2 · rev 3</span></div>
${scan ? '<svg class="noise" xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter><rect width="100%" height="100%" filter="url(#n)"/></svg>' : ""}
</div></div></body></html>`;

const browser = await chromium.launch();
try {
  for (const [name, scale, scan] of [["demo_intake", 1, false], ["demo_intake_2x", 2, false], ["demo_intake_scan", 1, true]]) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 1000 }, deviceScaleFactor: scale });
    await page.setContent(html(scan));
    await page.locator(scan ? ".page" : ".sheet").screenshot({ path: resolve(OUT, `${name}.png`) });
    await page.close();
  }
} finally {
  await browser.close();
}
writeFileSync(resolve(OUT, "demo_intake.truth.json"), `${JSON.stringify(Object.fromEntries(FIELDS.map(([l, v]) => [l, v ?? "EMPTY"])), null, 2)}\n`);
console.log(`made ${OUT}: ${FIELDS.length} fields, ${FIELDS.filter(([, v]) => !v).length} blank`);
