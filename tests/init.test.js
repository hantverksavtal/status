/**
 * Bootstrap-test för main.js (#1904): DOMContentLoaded-wiring.
 *
 * Egen testfil med EXAKT en import av main.js — varje import registrerar
 * document-lyssnare som inte kan tas bort, så flera importer + ett
 * DOMContentLoaded-dispatch skulle ge dubbla load()-anrop och flakiga
 * räknare. Fake timers installeras FÖRE importen så att setInterval
 * hamnar på den fejkade klockan.
 *
 * Verifierar att:
 *   1. load() körs direkt vid DOMContentLoaded.
 *   2. 30s-intervallet pollar igen.
 *   3. visibilitychange → visible pollar igen; hidden gör det inte.
 *   4. subscribe-formuläret är bundet till submit-handlern.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// import.meta.url är http-scheme under jsdom — läs via cwd istället.
const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
const bodyHtml = html.replace(/^[\s\S]*<body>/, "").replace(/<\/body>[\s\S]*$/, "");

const STATUS_ENDPOINT = "https://status.mock.test/health-status";
const SUBSCRIBE_ENDPOINT = "https://subscribe.mock.test/status-subscribe";

const fetchMock = vi.fn();

function statusCalls() {
  return fetchMock.mock.calls.filter(([url]) => String(url).startsWith(STATUS_ENDPOINT)).length;
}

function setVisibility(state) {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
}

beforeAll(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ overall: "operational", components: [] }),
  });
  document.body.innerHTML = bodyHtml;
  window.__STATUS_ENDPOINT = STATUS_ENDPOINT;
  window.__SUBSCRIBE_ENDPOINT = SUBSCRIBE_ENDPOINT;
  await import("../main.js");
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("DOMContentLoaded-bootstrap", () => {
  it("kör load() direkt, pollar var 30:e sekund och vid flik-återkomst", async () => {
    expect(statusCalls()).toBe(0);
    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(statusCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById("overall-heading").textContent).toBe("Alla system fungerar normalt");

    // 30s-intervall ⇒ ny poll.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(statusCalls()).toBe(2);

    // Återkomst till fliken ⇒ omedelbar poll.
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(statusCalls()).toBe(3);

    // Dold flik ⇒ ingen extra poll.
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(statusCalls()).toBe(3);
  });

  it("binder subscribe-formuläret till submit-handlern", async () => {
    const input = document.getElementById("subscribeEmail");
    input.value = "peter@hantverksavtal.se";
    const before = fetchMock.mock.calls.length;
    document.getElementById("subscribeForm")
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    const subscribeCalls = fetchMock.mock.calls
      .slice(before)
      .filter(([url]) => url === SUBSCRIBE_ENDPOINT);
    expect(subscribeCalls).toHaveLength(1);
    expect(JSON.parse(subscribeCalls[0][1].body)).toEqual({ email: "peter@hantverksavtal.se" });
    expect(document.getElementById("subscribeStatus").hidden).toBe(false);
  });
});
