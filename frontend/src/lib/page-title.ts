import { useEffect } from 'react';

export const PRODUCT_NAME = 'Loxo';

/** The browser tab title for a page: its own name first, then the product. */
export function pageTitle(title?: string | null): string {
  const own = title?.trim();
  return own ? `${own} · ${PRODUCT_NAME}` : PRODUCT_NAME;
}

/**
 * Names the browser tab after the calling page while it is mounted. Pass null
 * until the page knows its name (for example while a task loads).
 */
export function usePageTitle(title: string | null | undefined): void {
  useEffect(() => {
    const wanted = pageTitle(title);
    const apply = () => {
      if (document.title !== wanted) document.title = wanted;
    };
    apply();
    // Re-rendering the root layout's head (hot reload, for one) puts back its static <title>.
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      document.title = PRODUCT_NAME;
    };
  }, [title]);
}
