import { assertEquals } from "jsr:@std/assert@1";
import { type Deps, handle } from "./index.ts";

const ENV: Record<string, string> = {
  SUPABASE_URL: "https://status.example",
  SUPABASE_ANON_KEY: "status-nyckel",
  PROD_SUPABASE_URL: "https://app.example",
  PROD_ANON_KEY: "app-nyckel",
};
const incident = { id: 1, title: "Signering nere", severity: "down", started_at: "2026-12-25T00:00:00Z", ended_at: null };
const uptime = { date: "2026-12-25", component: "database", uptime_pct: 99.93 };

function setup(over: { app?: (path: string) => Response | Promise<Response>; own?: () => Response; bankid?: () => Promise<Response> } = {}) {
  const urls: string[] = [];
  const deps: Deps = {
    env: (name) => ENV[name],
    fetch: ((input: string) => {
      urls.push(input);
      if (input.startsWith(ENV.SUPABASE_URL)) {
        return Promise.resolve(over.own?.() ?? Response.json(
          input.includes("ended_at=is.null") ? [incident] : input.includes("/daily_uptime?") ? [uptime] : [],
        ));
      }
      return Promise.resolve(over.app?.(input.slice(ENV.PROD_SUPABASE_URL.length)) ?? Response.json([]));
    }) as typeof fetch,
    fetchBankid: () => over.bankid?.() ?? Promise.resolve(new Response(null, { status: 403 })),
  };
  return { deps, urls };
}
const get = async (deps: Deps) => (await handle(new Request("https://x/"), deps)).json();
const statusOf = (body: { components: Array<{ name: string; status: string }> }) =>
  Object.fromEntries(body.components.map((c) => [c.name, c.status]));

Deno.test("INTEGRITY — alla mätningar går mot appen, aldrig mot statusprojektets egen databas", async () => {
  const { deps, urls } = setup();
  const body = await get(deps);
  assertEquals(body.overall, "operational");
  assertEquals(urls.filter((u) => u.startsWith(ENV.PROD_SUPABASE_URL)).length, 3);
  assertEquals(urls.filter((u) => u.startsWith(ENV.SUPABASE_URL)).every((u) => /\/(incidents|daily_uptime)\?/.test(u)), true);
});

Deno.test("ROBUSTNESS — statusprojektets databas ligger nere: appen visas ändå som frisk", async () => {
  const { deps } = setup({ own: () => new Response("upstream connect error", { status: 503 }) });
  const body = await get(deps);
  assertEquals([body.overall, body.active_incidents, body.incident_history], ["operational", [], []]);
});

Deno.test("INTEGRITY — bara det som är nere visas som nere", async () => {
  const { deps } = setup({ app: (path) => path.startsWith("/rest") ? new Response("", { status: 503 }) : Response.json({}) });
  const body = await get(deps);
  assertEquals(body.overall, "down");
  assertEquals(statusOf(body), { Database: "down", Authentication: "operational", BankID: "operational", API: "operational" });
});

Deno.test("INTEGRITY — BankID är nere när servern inte går att nå eller svarar 5xx", async () => {
  for (const bankid of [() => Promise.reject(new Error("dns error")), () => Promise.resolve(new Response("", { status: 502 }))]) {
    assertEquals(statusOf(await get(setup({ bankid }).deps)).BankID, "down");
  }
});

Deno.test("INTEGRITY — långsamt svar visas som försämrat", async () => {
  const { deps } = setup({
    app: async (path) => {
      if (path.startsWith("/auth")) await new Promise((r) => setTimeout(r, 1600));
      return Response.json({});
    },
  });
  const body = await get(deps);
  assertEquals([body.overall, statusOf(body).Authentication], ["degraded", "degraded"]);
});

Deno.test("SECURITY — felorsaken lämnas inte ut", async () => {
  const { deps } = setup({ bankid: () => Promise.reject(new Error("hemlig orsak")) });
  assertEquals(JSON.stringify(await get(deps)).includes("hemlig"), false);
});

Deno.test("VALIDATION — pågående störningar följer med, och bara läsning tillåts", async () => {
  const { deps } = setup();
  assertEquals((await get(deps)).active_incidents, [incident]);
  assertEquals((await handle(new Request("https://x/", { method: "POST" }), deps)).status, 405);
  assertEquals((await handle(new Request("https://x/", { method: "OPTIONS" }), deps)).status, 204);
});

Deno.test("ROBUSTNESS — saknas statusprojektets inställningar visas appen ändå", async () => {
  const { deps } = setup();
  const body = await get({ ...deps, env: (n) => (n.startsWith("SUPABASE") ? undefined : ENV[n]) });
  assertEquals([body.overall, body.active_incidents], ["operational", []]);
});

Deno.test("INTEGRITY — drifttiden följer med när den finns och utelämnas annars, så att sidan inte visar ett tomt diagram", async () => {
  assertEquals((await get(setup().deps)).uptime_30d, [uptime]);
  assertEquals("uptime_30d" in await get(setup({ own: () => Response.json([]) }).deps), false);
  assertEquals("uptime_30d" in await get(setup({ own: () => new Response("", { status: 503 }) }).deps), false);
});
