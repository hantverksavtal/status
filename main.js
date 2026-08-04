/* status.hantverksavtal.se — frontend logic.
 * Anropar /functions/v1/health-status (publik) och renderar status-kort
 * + 30-dagars uptime-grid per komponent.
 * Inga build-steg, inga beroenden — bara vanilla JS.
 *
 * Hostas mot ett separat Supabase-projekt (status-hantverksavtal) så att
 * status-sidan inte är en SPOF med prod-projektet — om prod-DB är nere
 * måste denna sida fortfarande svara med "down".
 */
(function () {
  "use strict";

  // Status-projektets URL (separat från prod). Override för dev via
  // window.__STATUS_ENDPOINT (sätt i konsolen vid utveckling).
  var DEFAULT_ENDPOINT = "https://cgmqwixncclmhflgqutf.supabase.co/functions/v1/health-status";
  var ENDPOINT = (typeof window !== "undefined" && window.__STATUS_ENDPOINT) || DEFAULT_ENDPOINT;
  // Subscribe-endpoint pekar mot PROD-projektet (#1506 Tier 3). subscribe har
  // tabellen status_subscribers i status-projektet men edge-funktionen som
  // hanterar double-opt-in-mail bor i prod (Resend redan konfigurerat där).
  var DEFAULT_SUBSCRIBE_ENDPOINT = "https://api.hantverksavtal.se/functions/v1/status-subscribe";
  var SUBSCRIBE_ENDPOINT = (typeof window !== "undefined" && window.__SUBSCRIBE_ENDPOINT) || DEFAULT_SUBSCRIBE_ENDPOINT;
  var REFRESH_MS = 30_000;

  var STATUS_LABEL = {
    operational: "Operativ",
    degraded: "Försämrad",
    down: "Otillgänglig",
  };

  var OVERALL_TITLE = {
    operational: "Alla system fungerar normalt",
    degraded: "Vissa system upplever försämrad prestanda",
    down: "Driftstörning pågår",
  };

  var OVERALL_SUB = {
    operational: "Inga kända problem just nu.",
    degraded: "Tjänsten fungerar men kan kännas långsam. Vi undersöker.",
    down: "En eller flera komponenter är otillgängliga. Vi arbetar på en lösning.",
  };

  // Severity-labels för incident-banner + historik (#1506 Tier 1).
  // Visuella färger sätts via [data-severity] i style.css.
  var SEVERITY_LABEL = {
    maintenance: "Underhåll",
    degraded: "Försämrad",
    down: "Driftstörning",
  };

  // Mappning från komponentnamn (display) → component_key (DB).
  var NAME_TO_KEY = {
    "Database": "database",
    "Authentication": "auth",
    "BankID": "bankid",
    "API": "api",
  };

  function $(id) { return document.getElementById(id); }

  function fmtDateTime(iso) {
    try {
      var d = new Date(iso);
      if (isNaN(d.getTime())) return "—";
      var pad = function (n) { return String(n).padStart(2, "0"); };
      return (
        d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
        " " + pad(d.getHours()) + ":" + pad(d.getMinutes())
      );
    } catch (_e) {
      return "—";
    }
  }

  function fmtDateOnly(d) {
    // Använd UTC-getters: build30dDates() bygger datum vid UTC-midnatt,
    // och daily_uptime.date i backend är UTC-dagar. Local getters skulle
    // shifta varje key till föregående dag för besökare väst om UTC, så
    // att 30d-griden visar "Ingen data" för alla rader. Se Codex P2.
    var pad = function (n) { return String(n).padStart(2, "0"); };
    return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
  }

  // Bygg en sammanhängande 30-dagars-array (datum-sträng YYYY-MM-DD) bakåt
  // från dagens datum (UTC), så att grid:en alltid har 30 fält även om
  // dagar saknas i datan.
  function build30dDates() {
    var dates = [];
    var today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    for (var i = 29; i >= 0; i--) {
      var d = new Date(today);
      d.setUTCDate(d.getUTCDate() - i);
      dates.push(fmtDateOnly(d));
    }
    return dates;
  }

  // Klassificera uptime-procent till status-färg.
  function uptimeStatusClass(pct) {
    if (typeof pct !== "number" || isNaN(pct)) return "no-data";
    if (pct >= 99.5) return "operational";
    if (pct >= 95) return "degraded";
    return "down";
  }

  function renderUptimeGrid(uptime30d) {
    var container = $("uptimeGrid");
    if (!container) return;
    container.innerHTML = "";

    // Indexera uptime-data per komponent → datum → pct.
    var byComp = { database: {}, auth: {}, bankid: {}, api: {} };
    (uptime30d || []).forEach(function (row) {
      if (!byComp[row.component]) byComp[row.component] = {};
      byComp[row.component][row.date] = Number(row.uptime_pct);
    });

    var dates = build30dDates();
    var components = [
      { key: "database", name: "Database" },
      { key: "auth",     name: "Authentication" },
      { key: "bankid",   name: "BankID" },
      { key: "api",      name: "API" },
    ];

    components.forEach(function (comp) {
      var row = document.createElement("div");
      row.className = "uptime-row";

      var label = document.createElement("div");
      label.className = "uptime-label";
      label.textContent = comp.name;

      var grid = document.createElement("div");
      grid.className = "uptime-bars";

      dates.forEach(function (date) {
        var bar = document.createElement("span");
        bar.className = "uptime-bar";
        var pct = byComp[comp.key] ? byComp[comp.key][date] : undefined;
        bar.setAttribute("data-status", uptimeStatusClass(pct));
        var tooltip = date + " — " + (typeof pct === "number" && !isNaN(pct)
          ? pct.toFixed(2) + " % uptime"
          : "Ingen data");
        bar.setAttribute("title", tooltip);
        bar.setAttribute("aria-label", comp.name + " " + tooltip);
        grid.appendChild(bar);
      });

      row.appendChild(label);
      row.appendChild(grid);
      container.appendChild(row);
    });

    var section = $("uptimeSection");
    if (section) section.hidden = false;
  }

  // ── Incident-rendering (#1506 Tier 1) ──────────────────────────────────

  // Normalisera severity → en av maintenance/degraded/down. Okända värden
  // mappas till "down" (säkrast — operatören märker direkt om felaktigt
  // severity-värde insättes i DB).
  function normalizeSeverity(sev) {
    if (sev === "maintenance" || sev === "degraded" || sev === "down") return sev;
    return "down";
  }

  // Formatera tidsintervall för incident-historik. Returnerar "Startade ..."
  // för pågående och "<start> – <end>" för resolved.
  function formatIncidentRange(startedAt, endedAt) {
    var start = fmtDateTime(startedAt);
    if (!endedAt) return "Startade " + start;
    var end = fmtDateTime(endedAt);
    return start + " – " + end;
  }

  function renderIncidentBanner(activeIncidents) {
    var banner = $("incidentBanner");
    if (!banner) return;
    var list = activeIncidents || [];
    if (list.length === 0) {
      banner.innerHTML = "";
      banner.hidden = true;
      banner.removeAttribute("data-severity");
      return;
    }
    banner.innerHTML = "";
    banner.hidden = false;

    // Högsta severity styr banner-färgen — down > degraded > maintenance.
    var priority = { maintenance: 1, degraded: 2, down: 3 };
    var maxSev = list.reduce(function (acc, inc) {
      var sev = normalizeSeverity(inc.severity);
      return priority[sev] > priority[acc] ? sev : acc;
    }, "maintenance");
    banner.setAttribute("data-severity", maxSev);

    list.forEach(function (inc) {
      var sev = normalizeSeverity(inc.severity);
      var item = document.createElement("article");
      item.className = "incident-banner-item";
      item.setAttribute("data-severity", sev);

      var header = document.createElement("div");
      header.className = "incident-banner-header";

      var badge = document.createElement("span");
      badge.className = "incident-severity-badge";
      badge.setAttribute("data-severity", sev);
      badge.textContent = SEVERITY_LABEL[sev] || sev;
      header.appendChild(badge);

      var title = document.createElement("h2");
      title.className = "incident-banner-title";
      title.textContent = inc.title || "Pågående incident";
      header.appendChild(title);

      item.appendChild(header);

      if (inc.description) {
        var desc = document.createElement("p");
        desc.className = "incident-banner-desc";
        desc.textContent = inc.description;
        item.appendChild(desc);
      }

      var time = document.createElement("p");
      time.className = "incident-banner-time";
      time.textContent = "Startade " + fmtDateTime(inc.started_at);
      item.appendChild(time);

      banner.appendChild(item);
    });
  }

  function renderIncidentHistory(history) {
    var section = $("incidentHistorySection");
    var list = $("incidentHistoryList");
    var empty = $("incidentHistoryEmpty");
    if (!section || !list || !empty) return;
    section.hidden = false;
    list.innerHTML = "";

    if (!history || history.length === 0) {
      empty.hidden = false;
      return;
    }
    empty.hidden = true;

    history.forEach(function (inc) {
      var sev = normalizeSeverity(inc.severity);
      var li = document.createElement("li");
      li.className = "incident-history-item";
      li.setAttribute("data-severity", sev);

      var head = document.createElement("div");
      head.className = "incident-history-head";

      var badge = document.createElement("span");
      badge.className = "incident-severity-badge";
      badge.setAttribute("data-severity", sev);
      badge.textContent = SEVERITY_LABEL[sev] || sev;
      head.appendChild(badge);

      var title = document.createElement("span");
      title.className = "incident-history-title-text";
      title.textContent = inc.title || "Incident #" + inc.id;
      head.appendChild(title);

      li.appendChild(head);

      var range = document.createElement("p");
      range.className = "incident-history-range";
      range.textContent = formatIncidentRange(inc.started_at, inc.ended_at);
      li.appendChild(range);

      if (inc.description) {
        var desc = document.createElement("p");
        desc.className = "incident-history-desc";
        desc.textContent = inc.description;
        li.appendChild(desc);
      }

      list.appendChild(li);
    });
  }

  function renderComponents(components) {
    var list = $("componentList");
    if (!list) return;
    list.setAttribute("aria-busy", "false");
    list.innerHTML = "";
    components.forEach(function (c) {
      var li = document.createElement("li");
      li.className = "component";
      li.setAttribute("data-status", c.status);

      var dot = document.createElement("span");
      dot.className = "component-dot";
      dot.setAttribute("aria-hidden", "true");

      var info = document.createElement("div");
      var name = document.createElement("div");
      name.className = "component-name";
      name.textContent = c.name;
      var meta = document.createElement("div");
      meta.className = "component-meta";
      var latency = typeof c.latency_ms === "number" ? c.latency_ms + " ms" : "—";
      meta.textContent = "Svarstid: " + latency;
      info.appendChild(name);
      info.appendChild(meta);

      var badge = document.createElement("span");
      badge.className = "component-badge";
      badge.textContent = STATUS_LABEL[c.status] || c.status;

      li.appendChild(dot);
      li.appendChild(info);
      li.appendChild(badge);
      list.appendChild(li);
    });
  }

  function renderOverall(status) {
    var dot = $("overallDot");
    var title = $("overall-heading");
    var sub = $("overallSub");
    if (dot) dot.setAttribute("data-status", status);
    if (title) title.textContent = OVERALL_TITLE[status] || "Status okänd";
    if (sub) sub.textContent = OVERALL_SUB[status] || "Status okänd.";
  }

  function renderError(err) {
    renderOverall("down");
    var title = $("overall-heading");
    var sub = $("overallSub");
    if (title) title.textContent = "Kunde inte hämta driftstatus";
    if (sub) sub.textContent = "Försöker igen om 30 sekunder. (" + (err && err.message ? err.message : "okänt fel") + ")";
    var list = $("componentList");
    if (list) { list.innerHTML = ""; list.setAttribute("aria-busy", "false"); }
    // Codex P2 #1506: rensa incident-sektioner vid fetch-fel så att stale
    // banner/historik inte hänger kvar och vilseleder besökare. Empty arrays
    // → banner döljs, historiken visar empty-state ("Inga incidenter…").
    renderIncidentBanner([]);
    renderIncidentHistory([]);
  }

  function load() {
    // Lägg på en cache-buster så vi inte fastnar på stale browser-cache,
    // men CDN-cachen (30s s-maxage) ger fortfarande skydd mot DB-spam.
    var url = ENDPOINT + (ENDPOINT.indexOf("?") === -1 ? "?" : "&") + "t=" + Math.floor(Date.now() / 30000);
    fetch(url, { method: "GET", credentials: "omit" })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (body) {
        if (!body || !Array.isArray(body.components)) {
          throw new Error("Felaktigt svar");
        }
        renderOverall(body.overall || "operational");
        renderComponents(body.components);
        // uptime_30d är nya formatet (rader per dag/komponent). Använd det
        // om det finns, annars behåll bakåtkompatibilitet med uptime_percent_24h.
        if (Array.isArray(body.uptime_30d)) {
          renderUptimeGrid(body.uptime_30d);
        }
        // Incident-banner (aktiva) + historik (senaste 10) — #1506 Tier 1.
        // Bakåtkompatibelt: om edge-funktionen inte returnerar fälten
        // gömmer vi sektionerna istället för att krascha.
        renderIncidentBanner(Array.isArray(body.active_incidents) ? body.active_incidents : []);
        renderIncidentHistory(Array.isArray(body.incident_history) ? body.incident_history : []);
        var checked = $("checkedAt");
        if (checked) checked.textContent = fmtDateTime(body.checked_at);
        // Indicera att NAME_TO_KEY-mappningen används (tyst keep — ESLint).
        void NAME_TO_KEY;
      })
      .catch(function (err) {
        renderError(err);
      });
  }

  // ── Subscribe-form (#1506 Tier 3) ──────────────────────────────────────
  function showSubscribeStatus(message, kind) {
    var el = $("subscribeStatus");
    if (!el) return;
    el.textContent = message;
    el.setAttribute("data-kind", kind);
    el.hidden = false;
  }

  function isValidEmail(s) {
    return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  }

  function handleSubscribeSubmit(ev) {
    ev.preventDefault();
    var form = ev.currentTarget || $("subscribeForm");
    if (!form) return;
    var input = $("subscribeEmail");
    var button = $("subscribeButton");
    if (!input || !button) return;
    var email = (input.value || "").trim();
    if (!isValidEmail(email)) {
      showSubscribeStatus("Ange en giltig e-postadress.", "error");
      input.focus();
      return;
    }
    button.disabled = true;
    showSubscribeStatus("Skickar…", "success");
    fetch(SUBSCRIBE_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: email }),
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          return { ok: res.ok, status: res.status, body: body };
        });
      })
      .then(function (r) {
        if (r.ok) {
          showSubscribeStatus(
            r.body.message || "Tack! Kolla din e-post för att bekräfta prenumerationen.",
            "success",
          );
          input.value = "";
        } else if (r.status === 429) {
          showSubscribeStatus("För många försök just nu, vänta en stund och försök igen.", "error");
        } else {
          showSubscribeStatus(r.body.error || "Något gick fel, försök igen senare.", "error");
        }
      })
      .catch(function () {
        showSubscribeStatus("Nätverksfel — kontrollera anslutningen och försök igen.", "error");
      })
      .then(function () {
        button.disabled = false;
      });
  }

  // Kör direkt + var 30:e sekund, plus omedelbart vid återkomst till fliken.
  document.addEventListener("DOMContentLoaded", function () {
    load();
    setInterval(load, REFRESH_MS);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") load();
    });
    var form = $("subscribeForm");
    if (form) form.addEventListener("submit", handleSubscribeSubmit);
  });

  // Exponera rena helpers på window för enhetstester (vitest+jsdom).
  // Inga sidor utanför testmiljön rör dessa — de är read-only references.
  if (typeof window !== "undefined") {
    window.__statusPageTestables = {
      normalizeSeverity: normalizeSeverity,
      formatIncidentRange: formatIncidentRange,
      fmtDateTime: fmtDateTime,
      fmtDateOnly: fmtDateOnly,
      build30dDates: build30dDates,
      uptimeStatusClass: uptimeStatusClass,
      renderUptimeGrid: renderUptimeGrid,
      renderIncidentBanner: renderIncidentBanner,
      renderIncidentHistory: renderIncidentHistory,
      renderComponents: renderComponents,
      renderOverall: renderOverall,
      renderError: renderError,
      load: load,
      showSubscribeStatus: showSubscribeStatus,
      SEVERITY_LABEL: SEVERITY_LABEL,
      isValidEmail: isValidEmail,
      handleSubscribeSubmit: handleSubscribeSubmit,
    };
  }
})();
