import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const scan = (root: string) => spawnSync(process.execPath, [join(import.meta.dirname, "secret-scan.mjs")], { env: { ...process.env, SECRET_SCAN_ROOT: root }, encoding: "utf8" });

describe("secret scan", () => {
  it("passes a clean tree", () => {
    const d = mkdtempSync(join(tmpdir(), "scan-ok-"));
    writeFileSync(join(d, "a.ts"), "export const x = 1;\n");
    writeFileSync(join(d, ".env.example"), "COVENANT_HQ_ALLOW_LIVE=false\nCOVENANT_HQ_PORT=\n");
    expect(scan(d).status).toBe(0);
  });
  it("flags keys, .env files and non-blank .env.example values", () => {
    const d = mkdtempSync(join(tmpdir(), "scan-bad-"));
    writeFileSync(join(d, "a.ts"), `const k = "${"sk-" + "A".repeat(32)}";\n`);
    writeFileSync(join(d, ".env"), "X=1\n");
    writeFileSync(join(d, ".env.example"), "COVENANT_HQ_ALLOW_LIVE=1\n");
    const r = scan(d);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/OpenAI-style key/);
    expect(r.stderr).toMatch(/\.env files must not be in the repo/);
    expect(r.stderr).toMatch(/must be blank or false/);
  });
});
