// Light / dark mode. Default follows the device (prefers-color-scheme);
// the top-bar toggle cycles Auto -> Light -> Dark and remembers the choice.
// index.html runs the same resolve step inline before first paint (no flash).
export type ThemePref = "auto" | "light" | "dark";
const KEY = "qp_theme";
const mq = window.matchMedia?.("(prefers-color-scheme: dark)");

export function getPref(): ThemePref {
  const v = localStorage.getItem(KEY);
  return v === "light" || v === "dark" ? v : "auto";
}

export function resolved(pref = getPref()): "light" | "dark" {
  return pref === "auto" ? (mq?.matches ? "dark" : "light") : pref;
}

export function applyTheme(pref = getPref()) {
  const t = resolved(pref);
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "dark" ? "#191617" : "#ffffff");
}

export function setPref(p: ThemePref) {
  if (p === "auto") localStorage.removeItem(KEY); else localStorage.setItem(KEY, p);
  applyTheme(p);
}

export function nextPref(p: ThemePref): ThemePref {
  return p === "auto" ? "light" : p === "light" ? "dark" : "auto";
}

/** Keep "auto" in sync when the device switches between light and dark. */
export function watchDevice(onChange?: () => void) {
  mq?.addEventListener?.("change", () => { if (getPref() === "auto") { applyTheme(); onChange?.(); } });
}

const ICONS: Record<ThemePref, string> = {
  auto: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/></svg>`,
  light: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`,
  dark: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`,
};
const LABEL: Record<ThemePref, string> = { auto: "Theme: device", light: "Theme: light", dark: "Theme: dark" };

/** Wire a <button> as the theme toggle. */
export function mountThemeToggle(btn: HTMLButtonElement) {
  const paint = () => {
    const p = getPref();
    btn.innerHTML = ICONS[p];
    btn.title = `${LABEL[p]} (tap to change)`;
    btn.setAttribute("aria-label", `${LABEL[p]}. Change theme`);
  };
  btn.addEventListener("click", () => { setPref(nextPref(getPref())); paint(); });
  paint();
}
