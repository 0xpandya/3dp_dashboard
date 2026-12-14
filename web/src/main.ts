// App entry: picks the data layer (Supabase or demo), renders the shell and routes.
// Routing uses the URL hash (#/designs, #/admin, ...) so GitHub Pages needs no
// server-side rewrites.
import "./tokens.css";
import "./app.css";
import type { Api } from "./api/api";
import type { Session } from "./types";
import { html, raw } from "./lib/dom";
import { icons } from "./lib/ui";
import { mountJoin, mountCatalog, mountMyPrint } from "./views/maker";
import { mountAdminLogin, mountRequests, mountPrinters, mountSettings } from "./views/admin";
import { mountAdminCatalog } from "./views/catalog";
import { mountHistory } from "./views/history";
import { mountConfig } from "./views/config";
import { applyTheme, mountThemeToggle, watchDevice } from "./lib/theme";

declare global {
  interface Window { QUICKPRINT_CONFIG?: { supabaseUrl?: string; supabaseAnonKey?: string; eventName?: string } }
}

export interface Ctx {
  api: Api;
  session: Session | null;
  main: HTMLElement;
  go: (hash: string) => void;
  refreshSession: () => Promise<void>;
  setNavBadge: (route: string, count: number) => void;
}

type Mount = (ctx: Ctx) => (() => void) | void | Promise<(() => void) | void>;

interface Route { mount: Mount; area: "public" | "maker" | "admin"; title: string }
const ROUTES: Record<string, Route> = {
  "/": { mount: mountJoin, area: "public", title: "Welcome" },
  "/designs": { mount: mountCatalog, area: "maker", title: "Designs" },
  "/my": { mount: mountMyPrint, area: "maker", title: "My print" },
  "/admin/login": { mount: mountAdminLogin, area: "public", title: "Team login" },
  "/admin": { mount: mountRequests, area: "admin", title: "Requests" },
  "/admin/printers": { mount: mountPrinters, area: "admin", title: "Printers" },
  "/admin/history": { mount: mountHistory, area: "admin", title: "History" },
  "/admin/catalog": { mount: mountAdminCatalog, area: "admin", title: "Catalog" },
  "/admin/settings": { mount: mountSettings, area: "admin", title: "Settings" },
  "/admin/config": { mount: mountConfig, area: "admin", title: "Configuration" },
};

const MAKER_NAV = [
  { route: "/designs", label: "Designs", icon: icons.grid },
  { route: "/my", label: "My print", icon: icons.print },
];
const ADMIN_NAV = [
  { route: "/admin", label: "Requests", icon: icons.inbox },
  { route: "/admin/printers", label: "Printers", icon: icons.printer },
  { route: "/admin/history", label: "History", icon: icons.chart },
  { route: "/admin/catalog", label: "Catalog", icon: icons.box },
  { route: "/admin/config", label: "Config", icon: icons.sliders },
  { route: "/admin/settings", label: "Settings", icon: icons.cog },
];

async function createApi(): Promise<Api> {
  // runtime config (public/config.js) wins; build-time VITE_* variables are the fallback
  const rc = window.QUICKPRINT_CONFIG ?? {};
  const cfg = {
    supabaseUrl: rc.supabaseUrl || (import.meta.env.VITE_SUPABASE_URL as string | undefined),
    supabaseAnonKey: rc.supabaseAnonKey || (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined),
  };
  // ?demo in the URL forces the in-browser demo, even when Supabase is configured
  const forceDemo = new URLSearchParams(location.search).has("demo");
  if (cfg.supabaseUrl && cfg.supabaseAnonKey && !forceDemo) {
    // loaded on demand so demo mode doesn't download supabase-js
    const { SupabaseApi } = await import("./api/supabase");
    return new SupabaseApi(cfg.supabaseUrl, cfg.supabaseAnonKey);
  }
  const { DemoApi } = await import("./api/demo");
  return new DemoApi();
}

async function boot() {
  const app = document.getElementById("app")!;
  const api = await createApi();
  let session = await api.getSession().catch(() => null);
  let cleanup: (() => void) | void;
  const badges: Record<string, number> = {};

  app.innerHTML = `
    <aside id="banners" aria-label="Notices"></aside>
    <header class="topbar">
      <img class="logo" src="${import.meta.env.BASE_URL}icons/ma-symbol.png" alt="Maker's Asylum">
      <span class="divider" aria-hidden="true"></span>
      <div class="title" id="title"></div>
      <div class="who" id="who"></div>
      <button type="button" class="theme-toggle" id="theme"></button>
    </header>
    <main id="main" tabindex="-1"></main>
    <nav class="bottomnav" id="nav" aria-label="Main"></nav>`;
  const main = document.getElementById("main")!;
  applyTheme();
  watchDevice();
  mountThemeToggle(document.getElementById("theme") as HTMLButtonElement);

  const renderBanners = () => {
    const b: string[] = [];
    if (api.mode === "demo") b.push(`<div class="banner demo">Demo mode: everything is simulated in this browser. Event code: <b>MAKE2026</b>. <a href="#" data-reset style="color:inherit">Reset demo</a></div>`);
    if (!navigator.onLine) b.push(`<div class="banner offline" role="alert">You're offline. Changes will show when the connection is back.</div>`);
    document.getElementById("banners")!.innerHTML = b.join("");
    document.querySelector<HTMLAnchorElement>("[data-reset]")?.addEventListener("click", (e) => {
      e.preventDefault();
      if (confirm("Reset the demo data?")) { (api as any).reset?.(); location.hash = "#/"; location.reload(); }
    });
  };
  window.addEventListener("online", renderBanners);
  window.addEventListener("offline", renderBanners);
  renderBanners();

  const renderNav = (path: string, area: Route["area"]) => {
    const items = area === "admin" ? ADMIN_NAV : area === "maker" ? MAKER_NAV : [];
    const nav = document.getElementById("nav")!;
    nav.hidden = items.length === 0;
    nav.innerHTML = items.map((i) => html`<a href="#${i.route}" ${raw(path === i.route ? 'aria-current="page"' : "")}>
        ${i.icon}<span>${i.label}</span>${badges[i.route] ? html`<span class="badge" aria-label="${badges[i.route]} new">${badges[i.route]}</span>` : ""}
      </a>`.value).join("");
  };

  const ctx: Ctx = {
    api, session, main,
    go: (hash) => { if (location.hash === hash) void route(); else location.hash = hash; },
    refreshSession: async () => { session = await api.getSession().catch(() => null); ctx.session = session; },
    setNavBadge: (r, n) => { badges[r] = n; renderNav(currentPath(), ROUTES[currentPath()]?.area ?? "public"); },
  };

  const currentPath = () => location.hash.replace(/^#/, "").split("?")[0] || "/";

  async function route() {
    const path = currentPath();
    const r = ROUTES[path] ?? ROUTES["/"];
    // magic-link return: send admins to the dashboard
    if (localStorage.getItem("qp_admin_login") && session) {
      localStorage.removeItem("qp_admin_login");
      if (session.role === "admin" && !path.startsWith("/admin")) return ctx.go("#/admin");
    }
    if (r.area === "admin" && session?.role !== "admin") return ctx.go("#/admin/login");
    if (r.area === "maker" && !(session?.joined || session?.role === "admin")) return ctx.go("#/");
    if (path === "/" && session?.joined && session.role === "maker") return ctx.go("#/designs");

    if (typeof cleanup === "function") cleanup();
    cleanup = undefined;
    document.getElementById("title")!.textContent = r.title;
    document.getElementById("who")!.textContent = session?.joined || session?.role === "admin"
      ? `${session.displayName}${session.role === "admin" ? " (admin)" : ""}` : "";
    document.title = `${r.title} · Quick Print`;
    renderNav(path, r.area);
    main.innerHTML = "";
    main.focus({ preventScroll: true });
    window.scrollTo(0, 0);
    try {
      cleanup = await r.mount(ctx);
    } catch (e) {
      main.innerHTML = html`<div class="empty-state"><div class="icon">😵</div><p>Something went wrong loading this page.</p>
        <p class="small">${String((e as Error)?.message ?? e)}</p><button class="btn" onclick="location.reload()">Reload</button></div>`.value;
    }
  }

  api.onAuthChange(async () => { await ctx.refreshSession(); void route(); });
  window.addEventListener("hashchange", () => void route());
  await route();

  if ("serviceWorker" in navigator && import.meta.env.PROD) {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {});
  }
}

void boot();
