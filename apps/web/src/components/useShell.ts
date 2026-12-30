// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import type { Insets } from "@covenant-hq/hall";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";

export type Surface = "left" | "right" | "bottom";

/** Height of the strip that holds the menu and inbox toggles, the mock badge, and nothing of the room. */
export const TOP_STRIP = 56;
export const LEDGER_BAR = 52;
/** Clear space around every surface, so each floats over the scene as its own island. */
export const GAP = 12;
const LEDGER_HEIGHT = 232;

function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia(query);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    () => window.matchMedia(query).matches,
    () => true,
  );
}

export interface Shell {
  /** Wide: surfaces sit beside the scene and can all be open. Narrow: they float over it, one at a time. */
  wide: boolean;
  isOpen(s: Surface): boolean;
  set(s: Surface, open: boolean): void;
  /** Pixels of the viewport each edge's surface takes from the scene, counting the gaps around it. */
  insets: Insets;
  leftWidth: number;
  rightWidth: number;
  ledgerHeight: number;
}

/**
 * Which surfaces are open, and what that leaves of the scene. Wide and narrow keep separate state, so crossing the
 * 1024px line restores that layout's own choice, and narrow screens can never stack two surfaces over the scene.
 */
export function useShell(): Shell {
  const wide = useMedia("(min-width: 1024px)");
  const xl = useMedia("(min-width: 1280px)");
  const [wideOpen, setWideOpen] = useState<Record<Surface, boolean>>({ left: false, right: false, bottom: false });
  const [narrowOpen, setNarrowOpen] = useState<Surface | null>(null);

  const isOpen = useCallback((s: Surface) => (wide ? wideOpen[s] : narrowOpen === s), [wide, wideOpen, narrowOpen]);
  const set = useCallback(
    (s: Surface, open: boolean) => {
      if (wide) setWideOpen((o) => ({ ...o, [s]: open }));
      else setNarrowOpen((cur) => (open ? s : cur === s ? null : cur));
    },
    [wide],
  );

  const leftWidth = xl ? 240 : 200;
  const rightWidth = xl ? 320 : 280;
  const ledgerOpen = isOpen("bottom");
  const insets = useMemo<Insets>(
    () =>
      wide
        ? {
            left: GAP + (wideOpen.left ? leftWidth + GAP : 0),
            right: GAP + (wideOpen.right ? rightWidth + GAP : 0),
            top: TOP_STRIP,
            bottom: (ledgerOpen ? LEDGER_HEIGHT : LEDGER_BAR) + 2 * GAP,
          }
        : { left: GAP, right: GAP, top: TOP_STRIP, bottom: LEDGER_BAR + 2 * GAP },
    [wide, wideOpen.left, wideOpen.right, ledgerOpen, leftWidth, rightWidth],
  );
  return { wide, isOpen, set, insets, leftWidth, rightWidth, ledgerHeight: LEDGER_HEIGHT };
}
