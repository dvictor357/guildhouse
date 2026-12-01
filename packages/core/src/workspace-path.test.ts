// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { describe, expect, it } from "vitest";
import { formOutputPath, workspacePathRefusal } from "./workspace-path.js";

describe("workspacePathRefusal", () => {
  it("allows relative paths of letters, digits, dot, dash, underscore and space", () => {
    for (const p of ["forms/demo_intake.json", "a/b c/d-e.f_g.json", "x.json"]) expect(workspacePathRefusal(p)).toBeNull();
  });
  it("refuses what the server's sandbox refuses", () => {
    expect(workspacePathRefusal("")).toMatch(/1 to 255/);
    expect(workspacePathRefusal("a".repeat(256))).toMatch(/1 to 255/);
    expect(workspacePathRefusal("/etc/x.json")).toBe("absolute paths are refused");
    expect(workspacePathRefusal("a/b/c/d/e/f/g/h/i.json")).toMatch(/deeper than 8/);
    for (const p of ["forms/_draft.json", "forms/-scan.json", "../x.json", "forms//x.json", "forms/intake (1).json", "a\\b.json", "forms/ü.json", "forms/x.", "forms/x "]) expect(workspacePathRefusal(p), p).toMatch(/refused segment/);
  });
});

describe("formOutputPath", () => {
  it("names the output after the image, within the path rule", () => {
    expect(formOutputPath("demo_intake.png")).toBe("forms/demo_intake.json");
    expect(formOutputPath("-scan.png")).toBe("forms/scan.json");
    expect(formOutputPath("_draft copy (1).PNG")).toBe("forms/draft_copy_1.json");
    expect(formOutputPath("ü.png")).toBe("forms/form.json");
    expect(formOutputPath("")).toBe("forms/form.json");
    for (const l of ["demo_intake.png", "-scan.png", ".hidden.png", "a b.c.png", "x".repeat(300)]) expect(workspacePathRefusal(formOutputPath(l)), l).toBeNull();
  });
});
