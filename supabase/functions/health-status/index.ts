// Driftstatus för status.hantverksavtal.se.
//
// Körs i statusprojektet (cgmqwixncclmhflgqutf) men mäter APPENS projekt utifrån.
// Mät aldrig SUPABASE_URL här: det är statusprojektets egen adress, och då säger
// sidan "Driftstörning pågår" när appen fungerar (hände 2026-08-30 till 2026-12-25,
// när en kopia avsedd för appens projekt lades ut här).
//
// Svaret är publikt: bara status och svarstid, aldrig felorsaker.

type Status = "operational" | "degraded" | "down";
export interface Component {
  name: string;
  status: Status;
  latency_ms: number;
}
export interface Deps {
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
  /** Når BankID:s server med BankID:s egen rot som enda betrodda utfärdare. */
  fetchBankid: (url: string, init: RequestInit) => Promise<Response>;
}

const TIMEOUT_MS = 4000;
const DEGRADED_MS = 1500;
const BANKID_URL = "https://appapi2.bankid.com/rp/v6.0/";
const APP_URL = "https://bdyxxiyaplzdkhkferup.supabase.co";
const ORIGIN = "https://status.hantverksavtal.se";

async function measure(name: string, probe: (signal: AbortSignal) => Promise<boolean>): Promise<Component> {
  const started = performance.now();
  let ok = false;
  try {
    ok = await probe(AbortSignal.timeout(TIMEOUT_MS));
  } catch (error) {
    console.error(JSON.stringify({ fn: "health-status", name, error: String(error) }));
  }
  const latency = Math.round(performance.now() - started);
  return { name, status: !ok ? "down" : latency >= DEGRADED_MS ? "degraded" : "operational", latency_ms: latency };
}

/** Driftstörningar och drifttid ur statusprojektets egen databas. */
async function history(deps: Deps): Promise<Record<string, unknown[]>> {
  const url = deps.env("SUPABASE_URL");
  const key = deps.env("SUPABASE_ANON_KEY");
  const read = async (query: string): Promise<unknown[] | null> => {
    if (!url || !key) return null;
    try {
      const res = await deps.fetch(`${url}/rest/v1/${query}`, {
        headers: { apikey: key },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`${res.status}`);
      return await res.json();
    } catch (error) {
      // Statusprojektets egen databas får aldrig avgöra vad sidan säger om appen.
      console.error(JSON.stringify({ fn: "health-status", name: "history", error: String(error) }));
      return null;
    }
  };
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const incidents = "incidents?select=id,title,description,severity,started_at,ended_at&order=started_at.desc&limit=10";
  const [active, ended, uptime] = await Promise.all([
    read(`${incidents}&ended_at=is.null`),
    read(`${incidents}&ended_at=gte.${since}`),
    read(`daily_uptime?select=date,component,uptime_pct&date=gt.${since.slice(0, 10)}&order=date`),
  ]);
  // Utan mätningar utelämnas uptime_30d, och då döljer sidan diagrammet.
  return { active_incidents: active ?? [], incident_history: ended ?? [], ...(uptime?.length ? { uptime_30d: uptime } : {}) };
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const headers = {
    "Access-Control-Allow-Origin": ORIGIN,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Content-Type": "application/json",
  };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers });
  }

  const app = deps.env("PROD_SUPABASE_URL") ?? APP_URL;
  const apikey = deps.env("PROD_ANON_KEY") ?? "";
  const get = async (path: string, signal: AbortSignal) => {
    const res = await deps.fetch(`${app}${path}`, { headers: { apikey }, signal });
    await res.body?.cancel();
    return res.ok;
  };
  const [components, historyData] = await Promise.all([
    Promise.all([
      // En rad ur en tabell som alla får läsa: svaret kräver en riktig databasfråga.
      measure("Database", (s) => get("/rest/v1/pilot_trial_counter?select=*&limit=1", s)),
      measure("Authentication", (s) => get("/auth/v1/health", s)),
      // Utan appens klientcertifikat svarar BankID 403. Det räcker: servern är uppe.
      measure("BankID", async (signal) => {
        const res = await deps.fetchBankid(BANKID_URL, { signal });
        await res.body?.cancel();
        return res.status < 500;
      }),
      // En öppen servertjänst i appen, alltså samma väg som appens egna anrop.
      measure("API", (s) => get("/functions/v1/mcp-manifest", s)),
    ]),
    history(deps),
  ]);
  const overall: Status = components.some((c) => c.status === "down")
    ? "down"
    : components.some((c) => c.status === "degraded") ? "degraded" : "operational";

  return new Response(
    JSON.stringify({ overall, components, checked_at: new Date().toISOString(), uptime_percent_24h: null, ...historyData }),
    { status: 200, headers: { ...headers, "Cache-Control": "public, max-age=30, s-maxage=30" } },
  );
}

// BankID SSL Root CA v1, offentligt certifikat.
const BANKID_ROOT_CA = `-----BEGIN CERTIFICATE-----
MIIFvjCCA6agAwIBAgIITyTh/u1bExowDQYJKoZIhvcNAQENBQAwYjEkMCIGA1UE
CgwbRmluYW5zaWVsbCBJRC1UZWtuaWsgQklEIEFCMRowGAYDVQQLDBFJbmZyYXN0
cnVjdHVyZSBDQTEeMBwGA1UEAwwVQmFua0lEIFNTTCBSb290IENBIHYxMB4XDTEx
MTIwNzEyMzQwN1oXDTM0MTIzMTEyMzQwN1owYjEkMCIGA1UECgwbRmluYW5zaWVs
bCBJRC1UZWtuaWsgQklEIEFCMRowGAYDVQQLDBFJbmZyYXN0cnVjdHVyZSBDQTEe
MBwGA1UEAwwVQmFua0lEIFNTTCBSb290IENBIHYxMIICIjANBgkqhkiG9w0BAQEF
AAOCAg8AMIICCgKCAgEAwVA4snZiSFI3r64LvYu4mOsI42A9aLKEQGq4IZo257iq
vPH82SMvgBJgE52kCx7gQMmZ7iSm39CEA19hlILh8JEJNTyJNxMxVDN6cfJP1jMH
JeTES1TmVbWUqGyLpyT8LCJhC9Vq4W3t/O1svGJNOUQIQL4eAHSvWTVoalxzomJh
On97ENjXAt4BLb6sHfVBvmB5ReK0UfwpNACFM1RN8btEaDdWC4PfA72yzV3wK/cY
5h2k1RM1s19PjoxnpJqrmn4qZmP4tN/nk2d7c4FErJAP0pnNsll1+JfkdMfiPD35
+qcclpspzP2LpauQVyPbO21Nh+EPtr7+Iic2tkgz0g1kK0IL/foFrJ0Ievyr3Drm
2uRnA0esZ45GOmZhE22mycEX9l7w9jrdsKtqs7N/T46hil4xBiGblXkqKNG6TvAR
k6XqOp3RtUvGGaKZnGllsgTvP38/nrSMlszNojrlbDnm16GGoRTQnwr8l+Yvbz/e
v/e6wVFDjb52ZB0Z/KTfjXOl5cAJ7OCbODMWf8Na56OTlIkrk5NyU/uGzJFUQSvG
dLHUipJ/sTZCbqNSZUwboI0oQNO/Ygez2J6zgWXGpDWiN4LGLDmBhB3T8CMQu9J/
BcFvgjnUyhyim35kDpjVPC8nrSir5OkaYgGdYWdDuv1456lFNPNNQcdZdt5fcmMC
AwEAAaN4MHYwHQYDVR0OBBYEFPgqsux5RtcrIhAVeuLBSgBuRDFVMA8GA1UdEwEB
/wQFMAMBAf8wHwYDVR0jBBgwFoAU+Cqy7HlG1ysiEBV64sFKAG5EMVUwEwYDVR0g
BAwwCjAIBgYqhXBOAQQwDgYDVR0PAQH/BAQDAgEGMA0GCSqGSIb3DQEBDQUAA4IC
AQAJOjUOS2GJPNrrrqf539aN1/EbUj5ZVRjG4wzVtX5yVqPGcRZjUQlNTcfOpwPo
czKBnNX2OMF+Qm94bb+xXc/08AERqJJ3FPKu8oDNeK+Rv1X4nh95J4RHZcvl4AGh
ECmGMyhyCea0qZBFBsBqQR7oC9afYOxsSovaPqX31QMLULWUYoBKWWHLVVIoHjAm
GtAzMkLwe0/lrVyApr9iyXWhVr+qYGmFGw1+rwmvDmmSLWNWawYgH4NYxTf8z5hB
iDOdAgilvyiAF8Yl0kCKUB2fAPhRNYlEcN+UP/KL24h/pB+hZ9mvR0tM6nW3HVZa
DrvRz4VihZ8vRi3fYnOAkNE6kZdrrdO7LdBc9yYkfQdTcy0N+Aw7q4TkQ8npomrV
mTKaPhtGhA7VICyRNBVcvyoxr+CY7aRQyHn/C7n/jRsQYxs7uc+msq6jRS4HPK8o
lnF9usWZX6KY+8mweJiTE4uN4ZUUBUtt8WcXXDiK/bxEG2amjPcZ/b4LXwGCJb+a
NWP4+iY6kBKrMANs01pLvtVjUS9RtRrY3cNEOhmKhO0qJSDXhsTcVtpbDr37UTSq
QVw83dReiARPwGdURmmkaheH6z4k6qEUSXuFch0w53UAc+1aBXR1bgyFqMdy7Yxi
b2AYu7wnrHioDWqP6DTkUSUeMB/zqWPM/qx6QNNOcaOcjA==
-----END CERTIFICATE-----`;

if (import.meta.main) {
  const client = Deno.createHttpClient({ caCerts: [BANKID_ROOT_CA] });
  const deps: Deps = {
    env: (name) => Deno.env.get(name),
    fetch,
    fetchBankid: (url, init) => fetch(url, { ...init, client } as RequestInit),
  };
  Deno.serve((req) => handle(req, deps));
}
