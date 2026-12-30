// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { Page } from "@playwright/test";

/** Restore the expanded desktop workspace for tests that interact with its panels. */
export async function openPanels(page: Page) {
  for (const id of ["menu-toggle", "inbox-toggle", "ledger-toggle"]) {
    await page.getByTestId(id).click();
  }
}
