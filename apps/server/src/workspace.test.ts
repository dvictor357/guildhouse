// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveDataDir } from "./workspace.js";

describe("resolveDataDir never opens the original Covenant HQ data", () => {
  let home: string;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "guildhouse-home-")));
    mkdirSync(join(home, ".covenant-hq", "credentials"), { recursive: true });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("defaults to ~/.guildhouse even when ~/.covenant-hq exists", () => {
    expect(resolveDataDir({}, home)).toBe(join(home, ".guildhouse"));
  });

  it.each([
    ["the directory", (h: string) => join(h, ".covenant-hq")],
    ["a trailing slash", (h: string) => `${join(h, ".covenant-hq")}/`],
    ["a dot segment", (h: string) => join(h, "x") + "/../.covenant-hq"],
    ["a folder inside it", (h: string) => join(h, ".covenant-hq", "credentials")],
    ["a new folder inside it", (h: string) => join(h, ".covenant-hq", "new", "deep")],
  ])("refuses %s", (_name, path) => {
    expect(() => resolveDataDir({ COVENANT_HQ_DATA_DIR: path(home) }, home)).toThrow(/Refusing data dir/);
  });

  it("refuses a relative path that lands on it", () => {
    expect(() => resolveDataDir({ COVENANT_HQ_DATA_DIR: ".covenant-hq", INIT_CWD: home }, home)).toThrow(/Refusing data dir/);
  });

  it("refuses a symlink to it, and a new folder through that symlink", () => {
    symlinkSync(join(home, ".covenant-hq"), join(home, "link"));
    expect(() => resolveDataDir({ COVENANT_HQ_DATA_DIR: join(home, "link") }, home)).toThrow(/Refusing data dir/);
    expect(() => resolveDataDir({ COVENANT_HQ_DATA_DIR: join(home, "link", "new") }, home)).toThrow(/Refusing data dir/);
  });

  it("refuses a path inside the original even when a symlink points outside it", () => {
    const outside = join(home, "external");
    mkdirSync(outside);
    const link = join(home, ".covenant-hq", "linked");
    symlinkSync(outside, link);
    expect(() => resolveDataDir({ COVENANT_HQ_DATA_DIR: link }, home)).toThrow(/Refusing data dir/);
    expect(() => resolveDataDir({ COVENANT_HQ_DATA_DIR: join(link, "new") }, home)).toThrow(/Refusing data dir/);
  });

  it("allows a sibling whose name only starts the same", () => {
    const dir = join(home, ".covenant-hq-copy");
    expect(resolveDataDir({ COVENANT_HQ_DATA_DIR: dir }, home)).toBe(dir);
  });
});
