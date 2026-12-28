const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'textarea:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export interface FocusTrapMove {
  preventDefault: boolean;
  targetIndex: number | null;
}

/**
 * Decide whether a Tab/Shift+Tab press needs to be intercepted so focus
 * stays inside the dialog. Returns preventDefault=false when the browser's
 * native tab order already moves between elements inside the container.
 */
export function resolveFocusTrapMove(
  focusableCount: number,
  activeIndex: number,
  shiftKey: boolean
): FocusTrapMove {
  if (focusableCount === 0) {
    return { preventDefault: true, targetIndex: null };
  }
  if (activeIndex < 0 || activeIndex >= focusableCount) {
    // Focus is on the document body, outside the dialog, or on a
    // non-tab-order element inside it (e.g. a result anchor with tabIndex=-1).
    return {
      preventDefault: true,
      targetIndex: shiftKey ? focusableCount - 1 : 0,
    };
  }
  if (shiftKey && activeIndex === 0) {
    return { preventDefault: true, targetIndex: focusableCount - 1 };
  }
  if (!shiftKey && activeIndex === focusableCount - 1) {
    return { preventDefault: true, targetIndex: 0 };
  }
  return { preventDefault: false, targetIndex: null };
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => {
      if (element.tabIndex < 0) return false;
      if (element.getAttribute('aria-hidden') === 'true') return false;
      return (
        element.getClientRects().length > 0 ||
        element.offsetWidth > 0 ||
        element.offsetHeight > 0
      );
    }
  );
}

export function getFocusTrapDestination(
  container: HTMLElement,
  active: Element | null,
  shiftKey: boolean
): { preventDefault: boolean; target: HTMLElement | null } {
  const focusable = getFocusableElements(container);
  const activeIndex =
    active && container.contains(active) ? focusable.indexOf(active as HTMLElement) : -1;
  const move = resolveFocusTrapMove(focusable.length, activeIndex, shiftKey);
  return {
    preventDefault: move.preventDefault,
    target: move.targetIndex === null ? null : focusable[move.targetIndex],
  };
}
