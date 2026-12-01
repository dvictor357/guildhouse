// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Open dialogs, newest last. Only the newest handles keys, so one Esc over the hero drawer closes one dialog, not both. */
const open: object[] = [];

/** Modal dialog behaviour: takes focus on open, keeps Tab inside, closes on Esc, and hands focus back on close. */
export function useDialog(ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const self = {};
    open.push(self);
    ref.current?.focus();
    const onKey = (ev: KeyboardEvent) => {
      const el = ref.current;
      if (!el || open.at(-1) !== self) return;
      if (ev.key === "Escape") {
        if (CSS.supports("selector(select:open)") && el.querySelector("select:open")) return;
        ev.preventDefault();
        closeRef.current();
        return;
      }
      if (ev.key !== "Tab" || !el.contains(document.activeElement)) return;
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
      if (items.length === 0) return ev.preventDefault();
      const [first, last] = [items[0]!, items[items.length - 1]!];
      if (ev.shiftKey && (document.activeElement === first || document.activeElement === el)) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      open.splice(open.indexOf(self), 1);
      if (prev?.isConnected) prev.focus();
    };
  }, [ref]);
}
