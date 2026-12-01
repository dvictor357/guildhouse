// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Spawn function that starts the scripted fake app-server instead of the real `codex` (tests, smoke, live:g2 --fake).
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { fileURLToPath } from "node:url";

export const FAKE_APP_SERVER = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url));

export function fakeAppServerSpawn(): (command: string, args: readonly string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams {
  return (_command, args, options) => spawn(process.execPath, [FAKE_APP_SERVER, ...args], options);
}
