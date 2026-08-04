/**
 * Enhetstester för main.js (#1904 — coverage för status-siten).
 *
 * Strategi: importera main.js i jsdom med riktig DOM från index.html och
 * driv logiken via window.__statusPageTestables. Alla fetch-anrop mockas —
 * testerna får ALDRIG anropa live Supabase (status-projektet cgmqwixncclmhflgqutf
 * eller prod api.hantverksavtal.se).
 *
 * DOMContentLoaded-bootstrappen (load-on-init, 30s-intervall, visibilitychange,
 * form-bindning) testas separat i tests/init.test.js — en import per fil, så
 * att inte ackumulerade event-listeners ger dubbla load()-anrop.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// import.meta.url är http-scheme under jsdom — läs via cwd istället.
const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
const bodyHtml = html.replace(/^[\s\S]*<body>/, "").replace(/<\/body>[\s\S]*$/, "");

const STATUS_ENDPOINT = "https://status.mock.test/health-status";
const SUBSCRIBE_ENDPOINT = "https://subscribe.mock.test/status-subscribe";

/** Flusha mikrotask-kedjor (load/subscribe returnerar inte sina promises). */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: () => Promise.resolve(body) };
}

/** Ladda sidan: färsk DOM + färsk modul-instans av main.js. */
async function loadPage({ endpoint = STATUS_ENDPOINT, subscribeEndpoint = SUBSCRIBE_ENDPOINT } = {}) {
  vi.resetModules();
  document.body.innerHTML = bodyHtml;
  delete window.__STATUS_ENDPOINT;
  delete window.__SUBSCRIBE_ENDPOINT;
  if (endpoint) window.__STATUS_ENDPOINT = endpoint;
  if (subscribeEndpoint) window.__SUBSCRIBE_ENDPOINT = subscribeEndpoint;
  await import("../main.js");
  return window.__statusPageTestables;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Rena helpers ─────────────────────────────────────────────────────────

describe("fmtDateTime", () => {
  it("formaterar ISO-timestamp som YYYY-MM-DD HH:MM (TZ=UTC i test)", async () => {
    const t = await loadPage();
    expect(t.fmtDateTime("2026-08-01T10:05:00Z")).toBe("2026-08-01 10:05");
  });

  it("VALIDATION — ogiltigt datum ger tankstreck, inte 'Invalid Date'", async () => {
    const t = await loadPage();
    expect(t.fmtDateTime("not-a-date")).toBe("—");
    expect(t.fmtDateTime(undefined)).toBe("—");
  });
});

describe("build30dDates + fmtDateOnly", () => {
  it("bygger exakt 30 sammanhängande UTC-datum som slutar på idag", async () => {
    const t = await loadPage();
    const dates = t.build30dDates();
    expect(dates).toHaveLength(30);
    for (const d of dates) expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    expect(dates[29]).toBe(t.fmtDateOnly(today));
    const first = new Date(today);
    first.setUTCDate(first.getUTCDate() - 29);
    expect(dates[0]).toBe(t.fmtDateOnly(first));
    // Inga dubbletter — gridens keys måste vara unika.
    expect(new Set(dates).size).toBe(30);
  });

  it("INTEGRITY — fmtDateOnly använder UTC-getters (Codex P2: väst-om-UTC-shift)", async () => {
    const t = await loadPage();
    // 23:30 UTC är föregående dag lokalt väster om UTC — UTC-gettern ska vinna.
    expect(t.fmtDateOnly(new Date("2026-08-01T23:30:00Z"))).toBe("2026-08-01");
  });
});

describe("uptimeStatusClass", () => {
  it("VALIDATION — klassificerar procentsatser med korrekta gränsvärden (MC/DC)", async () => {
    const t = await loadPage();
    expect(t.uptimeStatusClass(100)).toBe("operational");
    expect(t.uptimeStatusClass(99.5)).toBe("operational"); // gräns inkl.
    expect(t.uptimeStatusClass(99.49)).toBe("degraded");
    expect(t.uptimeStatusClass(95)).toBe("degraded"); // gräns inkl.
    expect(t.uptimeStatusClass(94.99)).toBe("down");
    expect(t.uptimeStatusClass(0)).toBe("down");
  });

  it("ROBUSTNESS — icke-numeriskt ger no-data", async () => {
    const t = await loadPage();
    expect(t.uptimeStatusClass(NaN)).toBe("no-data");
    expect(t.uptimeStatusClass("97")).toBe("no-data");
    expect(t.uptimeStatusClass(undefined)).toBe("no-data");
    expect(t.uptimeStatusClass(null)).toBe("no-data");
  });
});

describe("normalizeSeverity", () => {
  it("släpper igenom kända severities", async () => {
    const t = await loadPage();
    expect(t.normalizeSeverity("maintenance")).toBe("maintenance");
    expect(t.normalizeSeverity("degraded")).toBe("degraded");
    expect(t.normalizeSeverity("down")).toBe("down");
  });

  it("ROBUSTNESS — okänt värde mappas till down (operatören ska märka felet)", async () => {
    const t = await loadPage();
    expect(t.normalizeSeverity("kaboom")).toBe("down");
    expect(t.normalizeSeverity(undefined)).toBe("down");
  });
});

describe("formatIncidentRange", () => {
  it("pågående incident ⇒ 'Startade <start>'", async () => {
    const t = await loadPage();
    expect(t.formatIncidentRange("2026-08-01T10:00:00Z", null)).toBe("Startade 2026-08-01 10:00");
  });

  it("avslutad incident ⇒ '<start> – <end>'", async () => {
    const t = await loadPage();
    expect(t.formatIncidentRange("2026-08-01T10:00:00Z", "2026-08-01T11:30:00Z"))
      .toBe("2026-08-01 10:00 – 2026-08-01 11:30");
  });
});

describe("isValidEmail", () => {
  it("VALIDATION — accepterar rimliga adresser, avvisar trasiga (MC/DC)", async () => {
    const t = await loadPage();
    expect(t.isValidEmail("peter@hantverksavtal.se")).toBe(true);
    expect(t.isValidEmail("a@b.c")).toBe(true);
    expect(t.isValidEmail("a@b")).toBe(false); // ingen punkt efter @
    expect(t.isValidEmail("@b.se")).toBe(false); // tomt local-part
    expect(t.isValidEmail("a b@c.se")).toBe(false); // whitespace
    expect(t.isValidEmail("a@b .se")).toBe(false);
    expect(t.isValidEmail("")).toBe(false);
    expect(t.isValidEmail(42)).toBe(false); // icke-sträng
  });
});

// ── Render-funktioner ────────────────────────────────────────────────────

describe("renderOverall", () => {
  it("sätter dot, rubrik och undertext för känd status", async () => {
    const t = await loadPage();
    t.renderOverall("degraded");
    expect(document.getElementById("overallDot").getAttribute("data-status")).toBe("degraded");
    expect(document.getElementById("overall-heading").textContent)
      .toBe("Vissa system upplever försämrad prestanda");
    expect(document.getElementById("overallSub").textContent)
      .toBe("Tjänsten fungerar men kan kännas långsam. Vi undersöker.");
  });

  it("ROBUSTNESS — okänd status ger 'Status okänd'-fallback", async () => {
    const t = await loadPage();
    t.renderOverall("mystery");
    expect(document.getElementById("overall-heading").textContent).toBe("Status okänd");
    expect(document.getElementById("overallSub").textContent).toBe("Status okänd.");
  });
});

describe("renderComponents", () => {
  it("renderar komponenter med latency, status-badge och aria-busy=false", async () => {
    const t = await loadPage();
    t.renderComponents([
      { name: "Database", status: "operational", latency_ms: 42 },
      { name: "BankID", status: "weird", latency_ms: null },
    ]);
    const list = document.getElementById("componentList");
    expect(list.getAttribute("aria-busy")).toBe("false");
    const items = list.querySelectorAll("li.component");
    expect(items).toHaveLength(2);
    expect(items[0].getAttribute("data-status")).toBe("operational");
    expect(items[0].querySelector(".component-meta").textContent).toBe("Svarstid: 42 ms");
    expect(items[0].querySelector(".component-badge").textContent).toBe("Operativ");
    // EDGE — null-latency ⇒ tankstreck, okänd status ⇒ rå status-text.
    expect(items[1].querySelector(".component-meta").textContent).toBe("Svarstid: —");
    expect(items[1].querySelector(".component-badge").textContent).toBe("weird");
  });
});

describe("renderUptimeGrid", () => {
  it("renderar 4 komponentrader × 30 barer med status per datum", async () => {
    const t = await loadPage();
    const dates = t.build30dDates();
    t.renderUptimeGrid([
      { component: "database", date: dates[29], uptime_pct: "100" },
      { component: "database", date: dates[28], uptime_pct: 96 },
      { component: "api", date: dates[29], uptime_pct: 42 },
      // ROBUSTNESS — okänd komponent kraschar inte (dynamisk byComp-init).
      { component: "mystery", date: dates[29], uptime_pct: 50 },
    ]);
    const rows = document.querySelectorAll("#uptimeGrid .uptime-row");
    expect(rows).toHaveLength(4);
    const dbBars = rows[0].querySelectorAll(".uptime-bar");
    expect(dbBars).toHaveLength(30);
    expect(dbBars[29].getAttribute("data-status")).toBe("operational");
    expect(dbBars[29].getAttribute("title")).toBe(dates[29] + " — 100.00 % uptime");
    expect(dbBars[28].getAttribute("data-status")).toBe("degraded");
    expect(dbBars[27].getAttribute("data-status")).toBe("no-data");
    expect(dbBars[27].getAttribute("title")).toBe(dates[27] + " — Ingen data");
    // API-raden är index 3 (database, auth, bankid, api).
    const apiBars = rows[3].querySelectorAll(".uptime-bar");
    expect(apiBars[29].getAttribute("data-status")).toBe("down");
    expect(document.getElementById("uptimeSection").hidden).toBe(false);
  });

  it("ROBUSTNESS — saknad container ⇒ tyst no-op", async () => {
    const t = await loadPage();
    document.getElementById("uptimeGrid").remove();
    expect(() => t.renderUptimeGrid([])).not.toThrow();
  });
});

describe("renderIncidentBanner", () => {
  it("tom lista ⇒ bannern döljs och töms", async () => {
    const t = await loadPage();
    const banner = document.getElementById("incidentBanner");
    t.renderIncidentBanner([{ severity: "down", title: "X", started_at: "2026-08-01T10:00:00Z" }]);
    expect(banner.hidden).toBe(false);
    t.renderIncidentBanner([]);
    expect(banner.hidden).toBe(true);
    expect(banner.innerHTML).toBe("");
    expect(banner.hasAttribute("data-severity")).toBe(false);
  });

  it("ROBUSTNESS — null/undefined behandlas som tom lista", async () => {
    const t = await loadPage();
    t.renderIncidentBanner(null);
    expect(document.getElementById("incidentBanner").hidden).toBe(true);
  });

  it("högsta severity styr banner-färgen (down > degraded > maintenance)", async () => {
    const t = await loadPage();
    const banner = document.getElementById("incidentBanner");
    t.renderIncidentBanner([
      { severity: "maintenance", title: "Planerat underhåll", started_at: "2026-08-01T08:00:00Z" },
      { severity: "down", title: "DB nere", description: "Vi felsöker.", started_at: "2026-08-01T10:00:00Z" },
      { severity: "degraded", title: "Långsamt", started_at: "2026-08-01T09:00:00Z" },
    ]);
    expect(banner.getAttribute("data-severity")).toBe("down");
    const items = banner.querySelectorAll(".incident-banner-item");
    expect(items).toHaveLength(3);
    expect(items[0].querySelector(".incident-severity-badge").textContent).toBe("Underhåll");
    expect(items[1].querySelector(".incident-severity-badge").textContent).toBe("Driftstörning");
    expect(items[1].querySelector(".incident-banner-desc").textContent).toBe("Vi felsöker.");
    expect(items[1].querySelector(".incident-banner-time").textContent).toBe("Startade 2026-08-01 10:00");
    // EDGE — incident utan description får ingen desc-nod.
    expect(items[0].querySelector(".incident-banner-desc")).toBeNull();
  });

  it("ROBUSTNESS — okänd severity + saknad titel får down-badge + fallback-titel", async () => {
    const t = await loadPage();
    t.renderIncidentBanner([{ severity: "kaboom", started_at: "2026-08-01T10:00:00Z" }]);
    const banner = document.getElementById("incidentBanner");
    expect(banner.getAttribute("data-severity")).toBe("down");
    expect(banner.querySelector(".incident-banner-title").textContent).toBe("Pågående incident");
  });

  it("ROBUSTNESS — saknat banner-element ⇒ tyst no-op", async () => {
    const t = await loadPage();
    document.getElementById("incidentBanner").remove();
    expect(() => t.renderIncidentBanner([{ severity: "down" }])).not.toThrow();
  });
});

describe("renderIncidentHistory", () => {
  it("tom historik ⇒ empty-state synlig, sektionen visas", async () => {
    const t = await loadPage();
    t.renderIncidentHistory([]);
    expect(document.getElementById("incidentHistorySection").hidden).toBe(false);
    expect(document.getElementById("incidentHistoryEmpty").hidden).toBe(false);
    expect(document.getElementById("incidentHistoryList").children).toHaveLength(0);
  });

  it("renderar avslutade + pågående incidenter med intervall och fallback-titel", async () => {
    const t = await loadPage();
    t.renderIncidentHistory([
      {
        id: 7,
        severity: "degraded",
        started_at: "2026-07-30T10:00:00Z",
        ended_at: "2026-07-30T12:00:00Z",
        description: "Långsam API.",
      },
      { id: 8, severity: "down", title: "DB-avbrott", started_at: "2026-07-31T10:00:00Z", ended_at: null },
    ]);
    expect(document.getElementById("incidentHistoryEmpty").hidden).toBe(true);
    const items = document.querySelectorAll("#incidentHistoryList .incident-history-item");
    expect(items).toHaveLength(2);
    // EDGE — utan titel ⇒ "Incident #<id>".
    expect(items[0].querySelector(".incident-history-title-text").textContent).toBe("Incident #7");
    expect(items[0].querySelector(".incident-history-range").textContent)
      .toBe("2026-07-30 10:00 – 2026-07-30 12:00");
    expect(items[0].querySelector(".incident-history-desc").textContent).toBe("Långsam API.");
    expect(items[1].querySelector(".incident-history-title-text").textContent).toBe("DB-avbrott");
    expect(items[1].querySelector(".incident-history-range").textContent).toBe("Startade 2026-07-31 10:00");
    expect(items[1].querySelector(".incident-history-desc")).toBeNull();
  });

  it("ROBUSTNESS — saknade element ⇒ tyst no-op", async () => {
    const t = await loadPage();
    document.getElementById("incidentHistoryList").remove();
    expect(() => t.renderIncidentHistory([{ id: 1 }])).not.toThrow();
  });
});

describe("renderError", () => {
  it("visar felrubrik + retry-text och rensar komponenter/incidenter (Codex P2: ingen stale banner)", async () => {
    const t = await loadPage();
    // Sätt upp state som felet ska rensa.
    t.renderIncidentBanner([{ severity: "down", title: "Gammal", started_at: "2026-08-01T10:00:00Z" }]);
    document.getElementById("componentList").innerHTML = "<li>stale</li>";
    t.renderError(new Error("boom"));
    expect(document.getElementById("overall-heading").textContent).toBe("Kunde inte hämta driftstatus");
    expect(document.getElementById("overallSub").textContent).toContain("boom");
    expect(document.getElementById("overallDot").getAttribute("data-status")).toBe("down");
    expect(document.getElementById("componentList").children).toHaveLength(0);
    expect(document.getElementById("componentList").getAttribute("aria-busy")).toBe("false");
    expect(document.getElementById("incidentBanner").hidden).toBe(true);
    expect(document.getElementById("incidentHistoryEmpty").hidden).toBe(false);
  });

  it("ROBUSTNESS — fel utan message ⇒ 'okänt fel'", async () => {
    const t = await loadPage();
    t.renderError(undefined);
    expect(document.getElementById("overallSub").textContent).toContain("okänt fel");
  });
});

// ── load() — fetch + rendering end-to-end (mockad fetch) ─────────────────

describe("load", () => {
  const fullBody = {
    overall: "degraded",
    checked_at: "2026-08-03T12:00:00Z",
    components: [
      { name: "Database", status: "operational", latency_ms: 12 },
      { name: "API", status: "degraded", latency_ms: 480 },
    ],
    uptime_30d: [],
    active_incidents: [{ severity: "degraded", title: "Segt", started_at: "2026-08-03T11:00:00Z" }],
    incident_history: [{ id: 1, severity: "down", title: "Historisk", started_at: "2026-08-01T10:00:00Z", ended_at: "2026-08-01T11:00:00Z" }],
  };

  it("happy path — renderar overall, komponenter, uptime, incidenter och checked_at", async () => {
    const t = await loadPage();
    fetchMock.mockResolvedValue(jsonResponse(fullBody));
    t.load();
    await flush();
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toMatch(new RegExp("^" + STATUS_ENDPOINT + "\\?t=\\d+$"));
    expect(opts).toEqual({ method: "GET", credentials: "omit" });
    expect(document.getElementById("overall-heading").textContent)
      .toBe("Vissa system upplever försämrad prestanda");
    expect(document.querySelectorAll("#componentList li")).toHaveLength(2);
    expect(document.getElementById("uptimeSection").hidden).toBe(false);
    expect(document.getElementById("incidentBanner").hidden).toBe(false);
    expect(document.querySelectorAll("#incidentHistoryList li")).toHaveLength(1);
    expect(document.getElementById("checkedAt").textContent).toBe("2026-08-03 12:00");
  });

  it("EDGE — tom-state: inga incidenter, defaultar overall till operational", async () => {
    const t = await loadPage();
    fetchMock.mockResolvedValue(jsonResponse({ components: [] }));
    t.load();
    await flush();
    expect(document.getElementById("overall-heading").textContent).toBe("Alla system fungerar normalt");
    // Utan uptime_30d-array förblir uptime-sektionen dold.
    expect(document.getElementById("uptimeSection").hidden).toBe(true);
    expect(document.getElementById("incidentBanner").hidden).toBe(true);
    expect(document.getElementById("incidentHistoryEmpty").hidden).toBe(false);
  });

  it("ROBUSTNESS — HTTP-fel ⇒ renderError med statuskod", async () => {
    const t = await loadPage();
    fetchMock.mockResolvedValue(jsonResponse({}, { ok: false, status: 503 }));
    t.load();
    await flush();
    expect(document.getElementById("overall-heading").textContent).toBe("Kunde inte hämta driftstatus");
    expect(document.getElementById("overallSub").textContent).toContain("HTTP 503");
  });

  it("VALIDATION — svar utan components-array ⇒ 'Felaktigt svar'", async () => {
    const t = await loadPage();
    fetchMock.mockResolvedValue(jsonResponse({ components: "nope" }));
    t.load();
    await flush();
    expect(document.getElementById("overallSub").textContent).toContain("Felaktigt svar");
  });

  it("ROBUSTNESS — nätverksfel ⇒ renderError", async () => {
    const t = await loadPage();
    fetchMock.mockRejectedValue(new Error("nätet dog"));
    t.load();
    await flush();
    expect(document.getElementById("overall-heading").textContent).toBe("Kunde inte hämta driftstatus");
    expect(document.getElementById("overallSub").textContent).toContain("nätet dog");
  });

  it("EDGE — endpoint som redan har query-string får &t= (inte ?t=)", async () => {
    const t = await loadPage({ endpoint: "https://status.mock.test/health?x=1" });
    fetchMock.mockResolvedValue(jsonResponse({ components: [] }));
    t.load();
    await flush();
    expect(fetchMock.mock.calls[0][0]).toMatch(/^https:\/\/status\.mock\.test\/health\?x=1&t=\d+$/);
  });

  it("INTEGRITY — utan override används status-projektets default-endpoint (fetch mockad)", async () => {
    const t = await loadPage({ endpoint: null });
    fetchMock.mockResolvedValue(jsonResponse({ components: [] }));
    t.load();
    await flush();
    expect(fetchMock.mock.calls[0][0])
      .toMatch(/^https:\/\/cgmqwixncclmhflgqutf\.supabase\.co\/functions\/v1\/health-status\?t=\d+$/);
  });
});

// ── Subscribe-flödet ─────────────────────────────────────────────────────

describe("subscribe-flödet", () => {
  function submitEvent(form) {
    return { preventDefault: vi.fn(), currentTarget: form };
  }

  it("VALIDATION — ogiltig e-post ⇒ felmeddelande, ingen fetch, fokus på input", async () => {
    const t = await loadPage();
    const input = document.getElementById("subscribeEmail");
    input.value = "inte-en-mail";
    const ev = submitEvent(document.getElementById("subscribeForm"));
    t.handleSubscribeSubmit(ev);
    expect(ev.preventDefault).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    const status = document.getElementById("subscribeStatus");
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("Ange en giltig e-postadress.");
    expect(status.getAttribute("data-kind")).toBe("error");
    expect(document.activeElement).toBe(input);
  });

  it("happy path — POST:ar mail, visar server-meddelande, tömmer fält, återaktiverar knapp", async () => {
    const t = await loadPage();
    const input = document.getElementById("subscribeEmail");
    const button = document.getElementById("subscribeButton");
    input.value = "  peter@hantverksavtal.se  "; // trimmas
    fetchMock.mockResolvedValue(jsonResponse({ message: "Kolla inkorgen!" }));
    t.handleSubscribeSubmit(submitEvent(document.getElementById("subscribeForm")));
    // Under pågående anrop: knappen disabled + "Skickar…".
    expect(button.disabled).toBe(true);
    expect(document.getElementById("subscribeStatus").textContent).toBe("Skickar…");
    await flush();
    expect(fetchMock).toHaveBeenCalledWith(SUBSCRIBE_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "peter@hantverksavtal.se" }),
    });
    const status = document.getElementById("subscribeStatus");
    expect(status.textContent).toBe("Kolla inkorgen!");
    expect(status.getAttribute("data-kind")).toBe("success");
    expect(input.value).toBe("");
    expect(button.disabled).toBe(false);
  });

  it("EDGE — ok-svar utan message ⇒ default-tacktext", async () => {
    const t = await loadPage();
    document.getElementById("subscribeEmail").value = "a@b.se";
    fetchMock.mockResolvedValue(jsonResponse({}));
    t.handleSubscribeSubmit(submitEvent(document.getElementById("subscribeForm")));
    await flush();
    expect(document.getElementById("subscribeStatus").textContent)
      .toBe("Tack! Kolla din e-post för att bekräfta prenumerationen.");
  });

  it("ROBUSTNESS — 429 ⇒ rate-limit-meddelande", async () => {
    const t = await loadPage();
    document.getElementById("subscribeEmail").value = "a@b.se";
    fetchMock.mockResolvedValue(jsonResponse({}, { ok: false, status: 429 }));
    t.handleSubscribeSubmit(submitEvent(document.getElementById("subscribeForm")));
    await flush();
    const status = document.getElementById("subscribeStatus");
    expect(status.textContent).toBe("För många försök just nu, vänta en stund och försök igen.");
    expect(status.getAttribute("data-kind")).toBe("error");
    expect(document.getElementById("subscribeButton").disabled).toBe(false);
  });

  it("ROBUSTNESS — serverfel med error-fält visas, utan fält ⇒ default", async () => {
    const t = await loadPage();
    document.getElementById("subscribeEmail").value = "a@b.se";
    fetchMock.mockResolvedValue(jsonResponse({ error: "Ogiltig domän." }, { ok: false, status: 400 }));
    t.handleSubscribeSubmit(submitEvent(document.getElementById("subscribeForm")));
    await flush();
    expect(document.getElementById("subscribeStatus").textContent).toBe("Ogiltig domän.");

    // ROBUSTNESS — res.json() kastar ⇒ tom body ⇒ default-feltext.
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: () => Promise.reject(new Error("bad json")) });
    document.getElementById("subscribeEmail").value = "a@b.se";
    t.handleSubscribeSubmit(submitEvent(document.getElementById("subscribeForm")));
    await flush();
    expect(document.getElementById("subscribeStatus").textContent).toBe("Något gick fel, försök igen senare.");
  });

  it("ROBUSTNESS — nätverksfel ⇒ nätverksmeddelande + knapp återaktiverad", async () => {
    const t = await loadPage();
    document.getElementById("subscribeEmail").value = "a@b.se";
    fetchMock.mockRejectedValue(new Error("offline"));
    t.handleSubscribeSubmit(submitEvent(document.getElementById("subscribeForm")));
    await flush();
    expect(document.getElementById("subscribeStatus").textContent)
      .toBe("Nätverksfel — kontrollera anslutningen och försök igen.");
    expect(document.getElementById("subscribeButton").disabled).toBe(false);
  });

  it("EDGE — ev.currentTarget saknas ⇒ formuläret slås upp via id", async () => {
    const t = await loadPage();
    document.getElementById("subscribeEmail").value = "a@b.se";
    fetchMock.mockResolvedValue(jsonResponse({}));
    t.handleSubscribeSubmit({ preventDefault: vi.fn(), currentTarget: null });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ROBUSTNESS — saknat formulär/input ⇒ tyst no-op utan fetch", async () => {
    const t = await loadPage();
    document.getElementById("subscribeForm").remove();
    t.handleSubscribeSubmit({ preventDefault: vi.fn(), currentTarget: null });
    expect(fetchMock).not.toHaveBeenCalled();

    const t2 = await loadPage();
    document.getElementById("subscribeEmail").remove();
    t2.handleSubscribeSubmit(submitEvent(document.getElementById("subscribeForm")));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ROBUSTNESS — showSubscribeStatus utan status-element ⇒ tyst no-op", async () => {
    const t = await loadPage();
    document.getElementById("subscribeStatus").remove();
    expect(() => t.showSubscribeStatus("x", "success")).not.toThrow();
  });
});
