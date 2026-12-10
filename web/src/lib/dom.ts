// Tiny DOM helpers: escaped HTML templates + event delegation. No framework.

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (v: unknown): string => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

/** Marks a string as already-safe HTML so `html` doesn't escape it. */
export class Raw { constructor(public value: string) {} toString() { return this.value; } }
export const raw = (s: string) => new Raw(s);

/** Tagged template: interpolations are escaped unless they are Raw (or arrays of Raw). */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0];
  values.forEach((v, i) => {
    if (v instanceof Raw) out += v.value;
    else if (Array.isArray(v)) out += v.map((x) => (x instanceof Raw ? x.value : esc(x))).join("");
    else if (v === false || v == null) out += "";
    else out += esc(v);
    out += strings[i + 1];
  });
  return new Raw(out);
}

export function $(sel: string, root: ParentNode = document): HTMLElement | null {
  return root.querySelector(sel);
}

/** Delegate clicks on [data-action] inside root to handlers[action](el, event). */
export function onAction(root: HTMLElement, handlers: Record<string, (el: HTMLElement, e: Event) => void>) {
  const listener = (e: Event) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!el || !root.contains(el)) return;
    const fn = handlers[el.dataset.action!];
    if (fn) {
      if (!(el instanceof HTMLInputElement)) e.preventDefault();   // let checkboxes toggle natively
      fn(el, e);
    }
  };
  root.addEventListener("click", listener);
  return () => root.removeEventListener("click", listener);
}

/** Resolve a thumbnail URL: absolute URLs as-is, relative ones against the app's base path. */
export function assetUrl(u: string | null | undefined): string {
  if (!u) return "";
  if (/^(https?:|data:|blob:)/.test(u)) return u;
  return import.meta.env.BASE_URL + u.replace(/^\//, "");
}

export function debounce<T extends (...a: any[]) => void>(fn: T, ms: number): T {
  let t: ReturnType<typeof setTimeout> | undefined;
  return ((...a: any[]) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }) as T;
}
