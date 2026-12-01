// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Owner-only JSON file for Sign in with ChatGPT credentials. It lives outside SQLite
// (<DATA_DIR>/credentials/chatgpt.json), so database backups and exports never carry tokens.
// Every write replaces the file atomically with mode 0600 in a 0700 dir.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface ChatgptTokens {
  access: string;
  refresh: string | null;
  idToken: string | null;
  expiresAt: number;
  earliestRefreshAt: number | null;
}

export interface ChatgptCredentials {
  hostId?: string;
  clientId?: string;
  account?: { sub: string; email: string | null; name: string | null } | null;
  tokens?: ChatgptTokens | null;
  scopes?: string[];
  planNoticeSeen?: boolean;
}

export interface CredentialStore {
  load(): Promise<ChatgptCredentials>;
  /** Drop the cache and read the file again (another process may have rotated the refresh token). */
  reload(): Promise<ChatgptCredentials>;
  save(next: ChatgptCredentials): Promise<ChatgptCredentials>;
  update(change: (s: ChatgptCredentials) => ChatgptCredentials): Promise<ChatgptCredentials>;
  peek(): ChatgptCredentials | undefined;
  readonly path: string;
}

export const chatgptCredentialsPath = (dataDir: string): string => join(dataDir, "credentials", "chatgpt.json");

export function credentialStore(path: string): CredentialStore {
  let cache: ChatgptCredentials | undefined;
  const load = async (): Promise<ChatgptCredentials> => {
    if (cache) return cache;
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Cannot read ChatGPT credentials at ${path}: ${(e as NodeJS.ErrnoException).code ?? "read failed"}`, { cause: e });
      return (cache = {});
    }
    const parsed = ((): ChatgptCredentials | null => {
      try {
        return JSON.parse(raw) as ChatgptCredentials;
      } catch {
        return null; // the parser's message can quote file content (tokens): never surface it
      }
    })();
    if (!parsed) throw new Error(`ChatGPT credentials at ${path} are not valid JSON. Disconnect, delete the file and sign in again.`);
    return (cache = parsed);
  };
  const save = async (next: ChatgptCredentials): Promise<ChatgptCredentials> => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await chmod(dirname(path), 0o700);
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(next, null, 1), { mode: 0o600 });
    await rename(temp, path);
    cache = next;
    return next;
  };
  return {
    path,
    load,
    reload: () => {
      cache = undefined;
      return load();
    },
    save,
    update: async (change) => save(change(structuredClone(await load()))),
    peek: () => cache,
  };
}
