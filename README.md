# status.hantverksavtal.se

Standalone driftstatussida för Hantverksavtal.

Statisk site (HTML/CSS/JS, inga build-steg) som deployas på eget Netlify-site
separat från app-repot. Sidan hämtar realtidsdata via Supabase Edge Function
`health-status` och visar komponentstatus + 30 dagars uptime-grid.

Att den körs på fristående infrastruktur är hela poängen — statussidan ska
fungera även om app-plattformen har en driftstörning.

## Struktur

- `index.html` — sidans markup
- `main.js` — frontend-logik (fetchar `/functions/v1/health-status`)
- `style.css` — styling
- `favicon.png`, `logo.svg` — assets
- `netlify.toml` — publish-config + security headers + cache-policies

- `supabase/functions/health-status/` — kontrollen som sidan läser. Den mäter
  **appens** projekt, inte statusprojektets.
- `supabase/migrations/` — databasjobben som sparar en mätning i minuten till
  diagrammet. Körs för hand mot statusprojektet.

## Deploy

Deploy sker automatiskt när PR mergas till `main`. Netlify-sitet är
kopplat till detta repo i Netlify-dashboarden (separat från app-sitet).

DNS för `status.hantverksavtal.se` pekar på Netlify-sitet via CNAME.

Kontrollen `health-status` följer **inte** med i Netlify-deployen. Den läggs ut
för sig till Supabase-projektet `cgmqwixncclmhflgqutf`, alltid härifrån.

## Bakgrund

Tidigare låg statussidan som inline-HTML i app-repots
`netlify/edge-functions/canonical-host-redirect.ts` — en workaround för
Netlify Edge runtime loopback-skydd. Flyttad till eget repo per issue
[#1598](https://github.com/hantverksavtal/app.hantverksavtal.se/issues/1598)
för oberoende deploys och ren separation.
