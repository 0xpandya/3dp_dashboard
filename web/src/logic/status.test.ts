import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { bridgeOnline, canTransition, printerTone, standbyBridge, TRANSITIONS } from "./status";

describe("request state machine", () => {
  it("allows the happy path", () => {
    expect(canTransition("pending", "approved")).toBe(true);
    expect(canTransition("approved", "printing")).toBe(true);
    expect(canTransition("printing", "done")).toBe(true);
  });
  it("blocks illegal moves", () => {
    expect(canTransition("pending", "printing")).toBe(false);
    expect(canTransition("done", "pending")).toBe(false);
    expect(canTransition("printing", "approved")).toBe(false);
  });
  it("matches the SQL definition exactly", () => {
    const sql = readFileSync(new URL("../../../supabase/schema.sql", import.meta.url), "utf8");
    const start = sql.indexOf("request_transition_allowed");
    const body = sql.slice(start, sql.indexOf("$$;", start));
    const pairs = new Set([...body.matchAll(/\('(\w+)','(\w+)'\)/g)].map((m) => `${m[1]}>${m[2]}`));
    const ts = new Set(Object.entries(TRANSITIONS).flatMap(([a, bs]) => bs.map((b) => `${a}>${b}`)));
    expect([...ts].sort()).toEqual([...pairs].sort());
  });
});

describe("helpers", () => {
  it("bridge offline after 45 s", () => {
    const now = Date.parse("2026-01-01T00:01:00Z");
    expect(bridgeOnline("2026-01-01T00:00:30Z", now)).toBe(true);
    expect(bridgeOnline("2026-01-01T00:00:00Z", now)).toBe(false);
    expect(bridgeOnline(null, now)).toBe(false);
  });
  it("standby bridge only counts when it reported recently and isn't the active one", () => {
    const now = Date.parse("2026-01-01T00:01:00Z");
    expect(standbyBridge({ host: "pi", standby_host: "pc", standby_seen: "2026-01-01T00:00:50Z" }, now)).toBe("pc");
    expect(standbyBridge({ host: "pi", standby_host: "pc", standby_seen: "2026-01-01T00:00:00Z" }, now)).toBe(null);
    expect(standbyBridge({ host: "pc", standby_host: "pc", standby_seen: "2026-01-01T00:00:50Z" }, now)).toBe(null);
    expect(standbyBridge(null, now)).toBe(null);
  });
  it("printer tone", () => {
    expect(printerTone("idle", true)).toBe("warn");
    expect(printerTone("idle", false)).toBe("ok");
    expect(printerTone("offline", false)).toBe("danger");
  });
});
