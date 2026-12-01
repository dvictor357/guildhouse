// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// Image inputs on disk. A shared image is uploaded once and kept under its hash in <data dir>/inputs/<company id>/, outside
// anything a tool writes to, the same way evidence is kept. A private image is never uploaded: only its label, hash, type
// and size reach the host. Bytes are read back only to be re-checked and sent to a local model, or shown to the owner.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detectImageType, type ImageMediaType } from "@covenant-hq/core";
import type { CompanyRepo, StoredQuestInput } from "@covenant-hq/db";
import { inputsRoot } from "./sandbox.js";

const SHA256 = /^[a-f0-9]{64}$/;

const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** What the upload route and a quest refer to. Never the bytes. */
export interface StoredImage {
  sha256: string;
  bytes: number;
  mediaType: ImageMediaType;
}

export class ImageInputError extends Error {}

/**
 * Keep an uploaded image under its hash. The bytes must really be a PNG, JPEG or WebP, and the declared type must be the
 * type they are. The rename is atomic and the file read-only, so a crash leaves the old copy or the new one, never half.
 */
export function storeImage(dataDir: string, companyId: string, bytes: Uint8Array, declared: string | undefined): { image: StoredImage; created: boolean } {
  const mediaType = detectImageType(bytes);
  if (!mediaType) throw new ImageInputError("Not a PNG, JPEG or WebP image (checked from its first bytes). SVG and other types are refused.");
  const said = (declared ?? "").split(";")[0]!.trim().toLowerCase();
  if (said !== mediaType) throw new ImageInputError(`Declared type "${said.slice(0, 60) || "none"}" does not match the bytes, which are ${mediaType}.`);
  const sha256 = hashOf(bytes);
  const image = { sha256, bytes: bytes.byteLength, mediaType };
  const dir = inputsRoot(dataDir, companyId);
  if (readImage(dataDir, companyId, sha256)) return { image, created: false };
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, bytes, { mode: 0o400 });
    renameSync(tmp, join(dir, sha256));
  } finally {
    rmSync(tmp, { force: true });
  }
  return { image, created: true };
}

/** The stored bytes and their real type, or null when the copy is gone, is not an image, or no longer matches its hash. */
export function readImage(dataDir: string, companyId: string, sha256: string): { data: Buffer; mediaType: ImageMediaType } | null {
  if (!SHA256.test(sha256)) return null;
  let data: Buffer;
  try {
    data = readFileSync(join(inputsRoot(dataDir, companyId), sha256));
  } catch {
    return null;
  }
  const mediaType = detectImageType(data);
  return mediaType && hashOf(data) === sha256 ? { data, mediaType } : null;
}

/** Shared image inputs of a quest: the only images a hero is ever sent. */
export const sharedImages = (repo: CompanyRepo, taskId: string): StoredQuestInput[] => repo.listInputs(taskId).filter((i) => i.scope === "shared" && i.kind === "image");

/** Inputs of any scope that are images. A quest with one is never batched. */
export const hasImages = (repo: CompanyRepo, taskId: string): boolean => repo.listInputs(taskId).some((i) => i.kind === "image");
