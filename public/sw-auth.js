/* ─────────────────────────────────────────────────────────────
   SENDWIZE: sw-auth.js v1.2  (browser)
   Sends the signed-in member's Memberstack token with every API call,
   so the backend knows who is calling instead of trusting ?userId=.

   1. On every tool page (campaign-defence.html, site-sweep.html,
      ai-checker.html, dashboard embed, etc.):
        <script src="https://sendwize-backend.vercel.app/sw-auth.js"></script>
      then use swFetch(...) instead of fetch(...) for /api calls.

   2. On Webflow, paste the same script tag ONCE in Site settings → Custom code → HEAD code (not footer, so it loads before the dashboard embed).
      Links to the tools on sendwize-backend.vercel.app automatically
      carry the token in the URL #fragment (never sent to servers or
      logs). The tool page stores it for that tab and removes it from
      the address bar.

   Where the token comes from, in order: Memberstack on this page →
   #swt= fragment → this tab's sessionStorage.

   v1.1: client workspaces (agency plan). SW.setWorkspace(id) picks the
   client every API call is about (X-Sendwize-Workspace header). Links
   into the tools carry it as #sww=, like the token. '' = own account.

   v1.2: plan tiers. When the API answers 403 upgrade_required, an upgrade
   card names the plan that includes the tool (SW.showUpgrade). A Pro tool
   page opened on Starter shows the card over the page straight away.
   SW.plan() → { tier, locked[], features{} } from /api/profile?action=plan.
   ───────────────────────────────────────────────────────────── */
(function () {
  var KEY = 'sw_token';
  var BACKEND = /^https:\/\/sendwize-backend\.vercel\.app\//;
  // The one place the dashboard URL lives: every tool page's Dashboard link
  // and back button follow it. Change STAGING_DASHBOARD's replacement here
  // (or set window.SW_DASHBOARD_URL before this script) when the live URL moves.
  var STAGING_DASHBOARD = 'https://new-mvp-v2.webflow.io/flow-templates/dashboard-templates/dashboard-template/dashboard-1-copy';
  var DASHBOARD = window.SW_DASHBOARD_URL || STAGING_DASHBOARD;
  var cached = null;
  var WS_KEY = 'sw_ws';
  var ON_BACKEND = BACKEND.test(location.href);
  // The dashboard (Webflow) remembers the open client; tool pages keep it per tab
  function wsStore() { try { return ON_BACKEND ? sessionStorage : localStorage; } catch (e) { return null; } }
  var workspace = (function () { var st = wsStore(); try { return (st && st.getItem(WS_KEY)) || ''; } catch (e) { return ''; } })();
  function setWorkspace(id) {
    workspace = /^ws[a-z0-9]{10}$/.test(id || '') ? id : '';
    var st = wsStore();
    try { if (st) { if (workspace) st.setItem(WS_KEY, workspace); else st.removeItem(WS_KEY); } } catch (e) {}
    return workspace;
  }

  // Token handed over in the URL fragment by a Webflow link
  (function readFragment() {
    var w = location.hash.match(/[#&]sww=([^&]*)/);
    if (w) {
      setWorkspace(decodeURIComponent(w[1]));
      var restW = location.hash.replace(/[#&]sww=[^&]*/, '').replace(/^&/, '#');
      try { history.replaceState(null, '', location.pathname + location.search + (restW === '#' ? '' : restW)); } catch (e) {}
    }
    var m = location.hash.match(/[#&]swt=([^&]+)/);
    if (!m) return;
    cached = decodeURIComponent(m[1]);
    try { sessionStorage.setItem(KEY, cached); } catch (e) {}
    var rest = location.hash.replace(/[#&]swt=[^&]+/, '').replace(/^&/, '#');
    try { history.replaceState(null, '', location.pathname + location.search + (rest === '#' ? '' : rest)); } catch (e) {}
  })();

  async function fromMemberstack() {
    var ms = window.$memberstackDom;
    if (!ms || typeof ms.getMemberCookie !== 'function') return null;
    try { return (await ms.getMemberCookie()) || null; } catch (e) { return null; }
  }

  async function getToken() {
    var t = await fromMemberstack();
    if (t) { cached = t; return t; }
    if (cached) return cached;
    try { cached = sessionStorage.getItem(KEY); } catch (e) {}
    return cached;
  }

  function showExpired() {
    if (document.getElementById('sw-auth-banner')) return;
    var d = document.createElement('div');
    d.id = 'sw-auth-banner';
    d.setAttribute('role', 'alert');
    d.style.cssText = 'position:fixed;left:16px;right:16px;bottom:16px;z-index:9999;max-width:560px;margin:0 auto;background:#0f0f0d;color:#fff;padding:14px 18px;border-radius:10px;font:500 14px/1.5 "DM Sans",-apple-system,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,.2)';
    d.innerHTML = 'Your session has expired. <a href="' + DASHBOARD + '" style="color:#EA7317;font-weight:600">Return to your dashboard</a> and open this tool again.';
    (document.body || document.documentElement).appendChild(d);
  }

  // Shown when the member has no active paid plan (API returns 402)
  var PRICING = window.SW_PRICING_URL || 'https://new-mvp-v2.webflow.io/marketing-templates/marketing-template-1/pricing-1';
  function showPlanRequired() {
    if (document.getElementById('sw-plan-banner')) return;
    var d = document.createElement('div');
    d.id = 'sw-plan-banner';
    d.setAttribute('role', 'alert');
    d.style.cssText = 'position:fixed;left:16px;right:16px;bottom:16px;z-index:9999;max-width:560px;margin:0 auto;background:#0f0f0d;color:#fff;padding:14px 18px;border-radius:10px;font:500 14px/1.5 "DM Sans",-apple-system,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,.2)';
    d.innerHTML = 'Your Sendwize plan isn\'t active. <a href="' + PRICING + '" style="color:#EA7317;font-weight:600">Choose a plan</a> to keep using the tools.';
    (document.body || document.documentElement).appendChild(d);
  }

  // ── Upgrade card: a tool the member's plan doesn't include ──
  // PRICING is the plans page; the card links there with the plan named.
  function el(tag, css, text) { var e = document.createElement(tag); if (css) e.style.cssText = css; if (text != null) e.textContent = text; return e; }
  function showUpgrade(info, opts) {
    info = info || {};
    opts = opts || {};
    if (document.getElementById('sw-upgrade')) return;
    var font = '"DM Sans",-apple-system,sans-serif';
    var wrap = el('div', opts.page
      ? 'position:fixed;inset:0;z-index:9998;background:rgba(250,248,244,.94);display:flex;align-items:center;justify-content:center;padding:20px'
      : 'position:fixed;inset:0;z-index:9998;background:rgba(15,15,13,.35);display:flex;align-items:center;justify-content:center;padding:20px');
    wrap.id = 'sw-upgrade';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    var card = el('div', 'max-width:440px;width:100%;background:#fff;border:1px solid #e6e1d8;border-radius:14px;padding:26px 26px 22px;box-shadow:0 16px 48px rgba(0,0,0,.14);font:400 15px/1.55 ' + font + ';color:#0f0f0d');
    var needs = info.needsName || 'Pro';
    card.appendChild(el('div', 'display:inline-block;font:600 12px/1 ' + font + ';letter-spacing:.04em;text-transform:uppercase;color:#EA7317;background:#fdf1e7;border-radius:99px;padding:6px 10px;margin-bottom:14px', needs + (needs === 'Agency' ? ' plan' : ' and Agency')));
    var h = el('div', 'font:700 20px/1.3 ' + font + ';margin-bottom:8px', info.featureName || 'This tool');
    h.id = 'sw-upgrade-h';
    wrap.setAttribute('aria-labelledby', h.id);
    card.appendChild(h);
    if (info.line) card.appendChild(el('p', 'margin:0 0 10px', info.line));
    card.appendChild(el('p', 'margin:0 0 18px;color:#5c5a54', (info.tierName ? 'Your ' + info.tierName + ' plan' : 'Your plan') + ' doesn\'t include this. ' + (needs === 'Agency' ? 'It comes with the Agency plan.' : 'It comes with Pro and Agency.')));
    var row = el('div', 'display:flex;gap:10px;flex-wrap:wrap;align-items:center');
    var go = el('a', 'background:#EA7317;color:#fff;text-decoration:none;font:600 15px/1 ' + font + ';padding:12px 18px;border-radius:9px', 'See ' + needs + ' →');
    go.href = PRICING + (PRICING.indexOf('?') === -1 ? '?' : '&') + 'plan=' + encodeURIComponent(info.needs || 'pro');
    go.target = '_top';
    row.appendChild(go);
    var back = el(opts.page ? 'a' : 'button', 'background:none;border:0;color:#5c5a54;font:500 14px/1 ' + font + ';cursor:pointer;padding:12px 6px;text-decoration:underline', opts.page ? 'Back to your dashboard' : 'Not now');
    if (opts.page) { back.href = DASHBOARD; back.target = '_top'; }
    else {
      back.type = 'button';
      back.onclick = function () { wrap.remove(); };
      wrap.addEventListener('click', function (e) { if (e.target === wrap) wrap.remove(); });
      document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { wrap.remove(); document.removeEventListener('keydown', esc); } });
    }
    row.appendChild(back);
    card.appendChild(row);
    wrap.appendChild(card);
    (document.body || document.documentElement).appendChild(wrap);
    try { go.focus(); } catch (e) {}
  }

  // The member's plan (cached for the page). null if it can't be read.
  var planPromise = null;
  function plan() {
    if (!planPromise) {
      planPromise = (async function () {
        try {
          var r = await swFetch('https://sendwize-backend.vercel.app/api/profile?action=plan', { swQuiet: true });
          if (!r.ok) return null;
          var j = await r.json();
          return j && j.plan || null;
        } catch (e) { return null; }
      })();
    }
    return planPromise;
  }

  // Pro tool pages: the feature each one is part of (see api/_plans.js)
  var PAGE_FEATURE = {
    '/vendor-checker.html': 'third_parties',
    '/ico-simulator.html': 'rehearsal',
    '/campaign-defence.html': 'campaign_defence',
    '/campaign-claims.html': 'claims_watch',
  };
  function lockPage() {
    var f = PAGE_FEATURE[location.pathname];
    if (!f || !ON_BACKEND) return;
    plan().then(function (p) {
      if (!p || !p.tiersOn || (p.locked || []).indexOf(f) === -1) return;
      var info = (p.features || {})[f] || {};
      showUpgrade({ feature: f, featureName: info.name, line: info.line, needs: info.needs, needsName: info.needsName, tierName: p.tierName }, { page: true });
    });
  }

  async function swFetch(url, opts) {
    opts = opts || {};
    var headers = new Headers(opts.headers || {});
    // Only ever send the login to Sendwize's own API, never to other sites
    var target = new URL(typeof url === 'string' ? url : url.url, location.href);
    var ours = target.origin === 'https://sendwize-backend.vercel.app' || target.origin === location.origin && /^\/api\//.test(target.pathname);
    var t = ours ? await getToken() : null;
    if (t && !headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + t);
    if (ours && workspace && !headers.has('X-Sendwize-Workspace')) headers.set('X-Sendwize-Workspace', workspace);
    var quiet = !!opts.swQuiet;
    var fetchOpts = Object.assign({}, opts, { headers: headers });
    delete fetchOpts.swQuiet;
    var res = await fetch(url, fetchOpts);
    if (res.status === 401) showExpired();
    if (res.status === 403 && workspace) {
      // The client was archived or isn't on this account: go back to the member's own
      var body = await res.clone().json().catch(function () { return {}; });
      if (body && body.code === 'workspace_not_found') { setWorkspace(''); location.reload(); }
    }
    if (res.status === 402 && !quiet) showPlanRequired();
    if (res.status === 403 && ours && !quiet) {
      var up = await res.clone().json().catch(function () { return {}; });
      if (up && up.code === 'upgrade_required') showUpgrade(up);
    }
    return res;
  }

  // Webflow side: add the token to links into the tools
  function decorateLinks() {
    // Keep the cache warm so the click handler can stay synchronous.
    // Memberstack may load after this script, so retry quickly at first,
    // then refresh every minute (tokens expire).
    var tries = 0;
    (function warm() {
      getToken().then(function (t) {
        tries++;
        setTimeout(warm, t ? 60000 : (tries < 40 ? 250 : 5000));
      });
    })();
    document.addEventListener('pointerdown', function () { getToken(); }, true);
    document.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a || !BACKEND.test(a.href) || !cached) return;
      var base = a.href.replace(/#.*$/, '');
      var hash = a.hash ? a.hash.slice(1).replace(/(^|&)(swt|sww)=[^&]*/g, '').replace(/^&/, '') : '';
      a.href = base + '#' + (hash ? hash + '&' : '') + 'sww=' + encodeURIComponent(workspace) + '&swt=' + encodeURIComponent(cached);
    }, true);
  }

  window.swFetch = swFetch;
  // For code that navigates with location.href instead of a link
  // (e.g. the dashboard's tool buttons): adds the login to a tool URL.
  function withToken(u) {
    var abs;
    try { abs = new URL(u, location.href).href; } catch (e) { return u; }
    if (!cached || !BACKEND.test(abs)) return u;
    var hashAt = abs.indexOf('#');
    var base = hashAt === -1 ? abs : abs.slice(0, hashAt);
    var hash = hashAt === -1 ? '' : abs.slice(hashAt + 1).replace(/(^|&)(swt|sww)=[^&]*/g, '').replace(/^&/, '');
    return base + '#' + (hash ? hash + '&' : '') + 'sww=' + encodeURIComponent(workspace) + '&swt=' + encodeURIComponent(cached);
  }

  window.SW = { getToken: getToken, fetch: swFetch, decorateLinks: decorateLinks, withToken: withToken, dashboard: DASHBOARD,
    workspace: function () { return workspace; }, setWorkspace: setWorkspace, plan: plan, showUpgrade: showUpgrade, pricing: PRICING };

  // Tool pages: point hard-coded dashboard links at DASHBOARD
  function retargetDashboardLinks() {
    if (DASHBOARD === STAGING_DASHBOARD) return;
    var links = document.querySelectorAll('a[href^="' + STAGING_DASHBOARD + '"]');
    for (var i = 0; i < links.length; i++) links[i].setAttribute('href', DASHBOARD + links[i].getAttribute('href').slice(STAGING_DASHBOARD.length));
  }
  if (BACKEND.test(location.href)) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { retargetDashboardLinks(); lockPage(); });
    else { retargetDashboardLinks(); lockPage(); }
  }

  // Auto-enable link decoration on pages that are not the backend itself
  if (!BACKEND.test(location.href)) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decorateLinks);
    else decorateLinks();
  }
})();
