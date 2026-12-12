/* ─────────────────────────────────────────────────────────────
   SENDWIZE: sw-connect.js v1.4  (browser)
   v1.3: plan tiers. Starter connects one platform; instead of "Connect
     another platform" it offers Pro (upgrade card from sw-auth.js).
   "Pull straight from Klaviyo, Mailchimp or HubSpot" panel for List health and
   Audience read. Connect once with a read-only API key; after that one
   click pulls the data in the same shape as the platform's CSV export,
   and the page carries on exactly as if a file had been dropped in.

     SWConnect.mount(el, { mode: 'contacts' | 'campaigns', userId, onData })
     onData({ headers, rows, name, truncated, total })   rows are objects

   v1.1: mode 'drafts' (Copy checker). Lists the emails not sent yet
   (drafts and scheduled) with the last Go / Fix first / Hold for each.
     SWConnect.mount(el, { mode: 'drafts', userId, onDraft, onOpen })
     onDraft({ provider, name, sourceRef, checkName, email })  email has
       subject, previewText, from, text, links, status, sendAt
     onOpen(checkId)   reopen the last check of an email
   mount() returns { refresh } so the page can update the list after a check.

   v1.2: drafts mode lists the unsent emails of every connected platform
   in one searchable list (?action=drafts-all), shows which platform each
   is from, and lets the member connect another platform. Picking an email
   loads it into the form; it no longer runs the check by itself.
     opts.onStatus(connections)  called once the connections are known

   v1.4: one-click fixes. A connection with changes allowed says so, with
   a link to switch them off. mount() also returns update(connection) so
   the page can pass on a change it made (?action=allow-write).
   ───────────────────────────────────────────────────────────── */
(function () {
  var API = 'https://sendwize-backend.vercel.app/api/connections';
  var NAMES = { klaviyo: 'Klaviyo', mailchimp: 'Mailchimp', hubspot: 'HubSpot' };
  var HINTS = {
    klaviyo: 'In Klaviyo: Settings → API keys → Create private API key. Choose <b>Read-only</b> access and paste the key (it starts pk_).',
    mailchimp: 'In Mailchimp: Profile → Extras → API keys → Create a key. Paste it here (it ends in something like -us21).',
    hubspot: 'In HubSpot: Settings → Integrations → Private apps → Create a private app. On Scopes tick <b>crm.objects.contacts.read</b>, <b>crm.lists.read</b> and <b>content</b> (for email results and checking emails before they send), create it, then copy the access token (it starts pat-).'
  };
  var CSS = '.swc{border:1px solid #e5e7eb;border-radius:12px;padding:16px 18px;margin:0 0 18px;background:#fff;font-family:inherit}' +
    '.swc-h{font-size:14px;font-weight:700;margin:0 0 4px;color:#111}.swc-s{font-size:13px;color:#6b7280;margin:0 0 12px;line-height:1.5}' +
    '.swc-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.swc-b{border:1px solid #d1d5db;background:#fff;border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit;color:#111}' +
    '.swc-b.pri{background:#111;color:#fff;border-color:#111}.swc-b:disabled{opacity:.5;cursor:not-allowed}.swc-in,.swc-sel{border:1px solid #d1d5db;border-radius:8px;padding:8px 10px;font-size:13px;font-family:inherit;min-width:0;flex:1 1 220px;max-width:100%}' +
    '.swc-d{display:flex;gap:12px;align-items:center;padding:10px 0;border-top:1px solid #f0efec}.swc-d:first-child{border-top:none}.swc-dm{flex:1;min-width:0}.swc-dn{font-size:13.5px;font-weight:600;color:#111;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.swc-ds{font-size:12px;color:#6b7280;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.swc-c{display:inline-block;font-size:11px;font-weight:700;border-radius:999px;padding:2px 8px;margin-right:6px;vertical-align:1px}.swc-c.go{background:#dcfce7;color:#166534}.swc-c.fix_first{background:#fef3c7;color:#92400e}.swc-c.hold{background:#fee2e2;color:#991b1b}.swc-c.none{background:#f3f4f6;color:#4b5563}.swc-c.sch{background:#eef2ff;color:#3730a3}' +
    '.swc-d.on{background:#fff7ef;margin:0 -12px;padding:10px 12px;border-radius:8px}.swc-dl{border:1px solid #f0efec;border-radius:10px;padding:2px 12px;margin-top:4px}@media(max-width:560px){.swc-d{flex-wrap:wrap}.swc-ds{white-space:normal;line-height:1.9}.swc-d .swc-b{width:100%}}' +
    '.swc-link{background:none;border:none;color:#6b7280;font-size:12px;text-decoration:underline;cursor:pointer;padding:0;font-family:inherit}.swc-msg{font-size:12px;margin-top:8px;color:#6b7280}.swc-msg.er{color:#b91c1c}.swc-ok{color:#15803d;font-weight:600}';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function f(url, opts) { return (window.swFetch || fetch)(url, opts).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); }); }
  function addCss() { if (document.getElementById('swc-css')) return; var s = document.createElement('style'); s.id = 'swc-css'; s.textContent = CSS; document.head.appendChild(s); }

  function mount(el, opts) {
    addCss();
    var st = { conns: [], picking: null, lists: null, busy: false, msg: '', err: false };
    var q = function (a) { return API + '?action=' + a + '&userId=' + encodeURIComponent(opts.userId || ''); };
    var post = function (a, body) { return f(q(a), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ userId: opts.userId }, body)) }); };
    var what = opts.mode === 'campaigns' ? 'campaign results' : 'contacts';
    var drafts = opts.mode === 'drafts';
    st.drafts = null; st.showAll = false;
    var CALLS = { go: 'Go', fix_first: 'Fix first', hold: 'Hold' };
    function when(s) { var d = new Date(s || ''); return isNaN(d) ? '' : d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }
    function ago(s) { var d = new Date(s || ''); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); }
    function matches(d) {
      var t = (st.search || '').toLowerCase().trim();
      if (!t) return true;
      return [d.name, d.subject, d.list, d.providerName].join(' ').toLowerCase().indexOf(t) !== -1;
    }
    function draftRows() {
      if (!st.drafts) return '<div class="swc-msg">Loading the emails you haven\'t sent yet…</div>';
      var many = st.conns.length > 1;
      if (!st.drafts.length) return '<div class="swc-msg">No drafts or scheduled emails in ' + esc(st.conns.map(function (c) { return c.name; }).join(' or ')) + ' right now. <button class="swc-link" data-act="reload">Look again</button></div>';
      var shown = st.drafts.map(function (d, i) { return { d: d, i: i }; }).filter(function (x) { return matches(x.d); });
      var h = st.drafts.length > 5 ? '<div class="swc-row" style="margin-bottom:6px"><input class="swc-in" id="swc-search" type="search" placeholder="Search ' + st.drafts.length + ' emails by name, subject or list" value="' + esc(st.search || '') + '" autocomplete="off"></div>' : '';
      if (!shown.length) return h + '<div class="swc-msg">No emails match "' + esc(st.search) + '".</div>';
      var list = st.showAll || st.search ? shown : shown.slice(0, 8);
      h += '<div class="swc-dl">' + list.map(function (x) {
        var d = x.d, i = x.i, lc = d.lastCheck;
        var badge = lc ? '<span class="swc-c ' + esc(lc.call) + '">' + esc(CALLS[lc.call] || lc.label) + '</span>' : '<span class="swc-c none">Not checked</span>';
        var status = d.status === 'scheduled' ? '<span class="swc-c sch">Sends ' + esc(when(d.sendAt) || 'soon') + '</span>' : '<span class="swc-c none">Draft</span>';
        var sub = [many ? d.providerName : '', d.subject && d.subject !== d.name ? d.subject : '', d.list].filter(Boolean).join(' · ');
        return '<div class="swc-d' + (st.chosen === i ? ' on' : '') + '"><div class="swc-dm"><div class="swc-dn">' + esc(d.name) + '</div><div class="swc-ds">' + status + badge + esc(sub) + (lc ? ' · <button class="swc-link" data-open="' + esc(lc.checkId) + '">Last check</button>' : '') + '</div></div>' +
          '<button class="swc-b' + (st.chosen === i ? '' : ' pri') + '" data-check="' + i + '"' + (st.busy ? ' disabled' : '') + '>' + (st.busy === 'd' + i ? 'Loading…' : st.chosen === i ? 'Loaded' : 'Choose') + '</button></div>';
      }).join('') + '</div>';
      if (!st.showAll && !st.search && shown.length > 8) h += '<div class="swc-msg"><button class="swc-link" data-act="all">Show all ' + shown.length + '</button></div>';
      return h;
    }
    function connectButtons(except) {
      return ['klaviyo', 'mailchimp', 'hubspot'].filter(function (p) { return (except || []).indexOf(p) === -1; })
        .map(function (p) { return '<button class="swc-b" data-pick="' + p + '">Connect ' + NAMES[p] + '</button>'; }).join('');
    }

    function say(m, err) { st.msg = m; st.err = !!err; render(); }

    function render() {
      var c = st.conns[0];
      var h = '<div class="swc"><div class="swc-h">' + (drafts ? 'Check an email before it sends' : 'Pull straight from your email platform') + '</div>';
      if (!c) {
        h += drafts
          ? '<div class="swc-s">Connect Klaviyo, Mailchimp or HubSpot and Sendwize lists the emails you haven\'t sent yet. Choose one and Sendwize checks the words, the list it goes to and the pages it links to. If one is scheduled to go out without a Go, we\'ll email you the morning before. Your key is stored encrypted and you can disconnect at any time.</div>'
          : '<div class="swc-s">No export needed. Connect once with a read-only key and Sendwize pulls your ' + what + ' whenever you ask. Your key is stored encrypted and you can disconnect at any time.</div>';
        if (!st.picking) {
          h += '<div class="swc-row"><button class="swc-b" data-pick="klaviyo">Connect Klaviyo</button><button class="swc-b" data-pick="mailchimp">Connect Mailchimp</button><button class="swc-b" data-pick="hubspot">Connect HubSpot</button></div>';
        } else {
          h += '<div class="swc-s" style="margin-bottom:8px">' + HINTS[st.picking] + '</div><div class="swc-row"><input class="swc-in" type="password" autocomplete="off" placeholder="Paste your ' + NAMES[st.picking] + ' API key" id="swc-key"><button class="swc-b pri" data-act="connect"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Checking…' : 'Connect') + '</button><button class="swc-link" data-act="cancel">Cancel</button></div>';
        }
      } else if (drafts) {
        var have = st.conns.map(function (x) { return x.provider; });
        h += '<div class="swc-s">' + st.conns.map(function (x) { return '<span class="swc-ok">✓ ' + esc(x.name) + '</span>' + (x.account ? ' · ' + esc(x.account) : '') + ' · <button class="swc-link" data-act="disconnect" data-prov="' + esc(x.provider) + '">Disconnect</button>' + (x.write ? ' · Changes allowed (<button class="swc-link" data-act="write-off" data-prov="' + esc(x.provider) + '">switch off</button>)' : ''); }).join('<br>') +
          (have.length < Math.min(3, st.cap || 3) && !st.picking ? '<br><button class="swc-link" data-act="more">Connect another platform</button>'
            : have.length < 3 && !st.picking ? '<br><span>Your plan connects ' + (st.cap || 1) + ' platform' + ((st.cap || 1) === 1 ? '' : 's') + '. <button class="swc-link" data-act="plan-more">Connect all three with Pro</button></span>' : '') + '</div>';
        if (st.picking) h += '<div class="swc-s" style="margin-bottom:8px">' + HINTS[st.picking] + '</div><div class="swc-row" style="margin-bottom:10px"><input class="swc-in" type="password" autocomplete="off" placeholder="Paste your ' + NAMES[st.picking] + ' API key" id="swc-key"><button class="swc-b pri" data-act="connect"' + (st.busy ? ' disabled' : '') + '>' + (st.busy === true ? 'Checking…' : 'Connect') + '</button><button class="swc-link" data-act="cancel">Cancel</button></div>';
        else if (st.more) h += '<div class="swc-row" style="margin-bottom:10px">' + connectButtons(have) + '<button class="swc-link" data-act="cancel">Cancel</button></div>';
        (st.errors || []).forEach(function (e) { h += '<div class="swc-msg er">' + esc(e.error) + '</div>'; });
        h += draftRows();
      } else {
        h += '<div class="swc-s"><span class="swc-ok">✓ Connected to ' + esc(c.name) + '</span>' + (c.account ? ' · ' + esc(c.account) : '') + ' · <button class="swc-link" data-act="disconnect">Disconnect</button></div>';
        if (opts.mode === 'campaigns') {
          h += '<div class="swc-row"><button class="swc-b pri" data-act="pull"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Pulling…' : 'Pull the last 12 months of campaigns') + '</button></div>';
        } else if (!st.lists) {
          h += '<div class="swc-msg">Loading your lists…</div>';
        } else if (!st.lists.length) {
          h += '<div class="swc-msg">No lists found in ' + esc(c.name) + '.</div>';
        } else {
          h += '<div class="swc-row"><select class="swc-sel" id="swc-list">' + st.lists.map(function (l) { return '<option value="' + esc(l.id) + '">' + esc(l.name) + (l.count != null ? ' (' + Number(l.count).toLocaleString() + ')' : '') + '</option>'; }).join('') + '</select><button class="swc-b pri" data-act="pull"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Pulling… this can take up to a minute' : 'Pull this list') + '</button></div>';
        }
      }
      if (st.msg) h += '<div class="swc-msg' + (st.err ? ' er' : '') + '">' + esc(st.msg) + '</div>';
      el.innerHTML = h + '</div>';
    }

    function loadDrafts() {
      if (!st.conns.length) return;
      f(q('drafts-all')).then(function (j) { st.drafts = j.drafts || []; st.errors = j.errors || []; render(); }).catch(function (e) { st.drafts = []; say(e.message, true); });
    }

    function loadLists() {
      var c = st.conns[0];
      if (drafts) return loadDrafts();
      if (!c || opts.mode === 'campaigns') return;
      f(q('lists') + '&provider=' + c.provider).then(function (j) { st.lists = j.lists || []; render(); }).catch(function (e) { st.lists = []; say(e.message, true); });
    }

    el.addEventListener('click', function (ev) {
      var t = ev.target.closest('[data-pick],[data-act],[data-check],[data-open]');
      if (!t || st.busy) return;
      if (t.dataset.open) { if (opts.onOpen) opts.onOpen(t.dataset.open); return; }
      if (t.dataset.check) {
        var idx = Number(t.dataset.check), d = st.drafts[idx], prov = d.provider || st.conns[0].provider;
        st.busy = 'd' + idx; st.msg = ''; render();
        post('draft', { provider: prov, id: d.id }).then(function (j) {
          st.busy = false; st.chosen = idx;
          say('Loaded "' + (j.email.name || d.name) + '" from ' + j.name + '. Look it over below, then run the check.');
          if (opts.onDraft) opts.onDraft(j, d);
        }).catch(function (e) { st.busy = false; say(e.message, true); });
        return;
      }
      if (t.dataset.act === 'more') { st.more = true; st.msg = ''; render(); return; }
      if (t.dataset.act === 'plan-more') {
        var p = window.SW && SW.plan ? SW.plan() : Promise.resolve(null);
        p.then(function (pl) { var i = (pl && pl.features && pl.features.connections) || {}; if (window.SW && SW.showUpgrade) SW.showUpgrade({ feature: 'connections', featureName: i.name, line: i.line, needs: i.needs, needsName: i.needsName, tierName: pl && pl.tierName }); });
        return;
      }
      if (t.dataset.act === 'reload') { st.drafts = null; st.msg = ''; render(); loadDrafts(); return; }
      if (t.dataset.act === 'all') { st.showAll = true; render(); return; }
      if (t.dataset.pick) { st.picking = t.dataset.pick; st.msg = ''; render(); var i = document.getElementById('swc-key'); if (i) i.focus(); return; }
      var act = t.dataset.act;
      if (act === 'cancel') { st.picking = null; st.more = false; st.msg = ''; render(); return; }
      if (act === 'connect') {
        var key = (document.getElementById('swc-key') || {}).value || '';
        if (!key.trim()) return say('Paste your API key first.', true);
        st.busy = true; render();
        post('connect', { provider: st.picking, apiKey: key.trim() }).then(function (j) {
          st.busy = false; st.picking = null; st.more = false;
          st.conns = drafts ? st.conns.filter(function (x) { return x.provider !== j.connection.provider; }).concat([j.connection]) : [j.connection];
          st.msg = ''; if (drafts) st.drafts = null; render(); loadLists();
          if (opts.onStatus) opts.onStatus(st.conns);
        }).catch(function (e) { st.busy = false; say(e.message, true); });
        return;
      }
      // One-click fixes: the member can stop Sendwize making changes at any time
      if (act === 'write-off') {
        var cw = st.conns.filter(function (x) { return x.provider === t.dataset.prov; })[0];
        if (!cw) return;
        st.busy = true; render();
        post('allow-write', { provider: cw.provider, allow: false }).then(function (j) {
          st.busy = false; setConn(j.connection);
          say('Sendwize can no longer make changes in ' + cw.name + '. It still reads your emails and lists.');
          if (opts.onStatus) opts.onStatus(st.conns);
        }).catch(function (e) { st.busy = false; say(e.message, true); });
        return;
      }
      if (act === 'disconnect') {
        var c = (t.dataset.prov && st.conns.filter(function (x) { return x.provider === t.dataset.prov; })[0]) || st.conns[0];
        st.busy = true; render();
        post('disconnect', { provider: c.provider }).then(function () {
          st.busy = false; st.conns = st.conns.filter(function (x) { return x.provider !== c.provider; }); st.lists = null; st.drafts = null; st.chosen = null;
          say('Disconnected ' + c.name + '. Your key has been deleted.');
          if (drafts && st.conns.length) loadDrafts();
          if (opts.onStatus) opts.onStatus(st.conns);
        }).catch(function (e) { st.busy = false; say(e.message, true); });
        return;
      }
      if (act === 'pull') {
        var c2 = st.conns[0], sel = document.getElementById('swc-list');
        var listName = sel ? sel.options[sel.selectedIndex].text.replace(/ \([\d,]+\)$/, '') : '';
        st.busy = true; st.msg = ''; render();
        var body = { provider: c2.provider };
        if (sel) body.listId = sel.value;
        post(opts.mode === 'campaigns' ? 'pull-campaigns' : 'pull-contacts', body).then(function (j) {
          st.busy = false;
          var rows = (j.rows || []).map(function (r) { var o = {}; j.headers.forEach(function (hh, i) { o[hh] = r[i] == null ? '' : String(r[i]); }); return o; });
          if (!rows.length) return say('Nothing came back from ' + c2.name + (opts.mode === 'campaigns' ? ' for sent campaigns in the last year.' : ' for that list.'), true);
          say(rows.length.toLocaleString() + ' ' + (opts.mode === 'campaigns' ? 'campaigns' : 'contacts') + ' pulled from ' + c2.name + (j.truncated ? '. That\'s the most we pull in one go; the rest of the list wasn\'t included.' : '.'));
          opts.onData({ headers: j.headers, rows: rows, name: listName || (c2.name + ' campaigns'), provider: c2.provider, truncated: !!j.truncated, total: j.total });
        }).catch(function (e) { st.busy = false; say(e.message, true); });
      }
    });

    // Typing in the search box filters without losing focus
    el.addEventListener('input', function (ev) {
      if (ev.target.id !== 'swc-search') return;
      st.search = ev.target.value; var pos = ev.target.selectionStart;
      render();
      var i = document.getElementById('swc-search'); if (i) { i.focus(); try { i.setSelectionRange(pos, pos); } catch (e) {} }
    });

    render();
    f(q('status')).then(function (j) {
      st.conns = j.connections || [];
      st.cap = j.cap || 3; // email platforms the member's plan connects at once
      if (j.setupRequired) { el.innerHTML = ''; if (opts.onStatus) opts.onStatus(null); return; }
      render(); loadLists();
      if (opts.onStatus) opts.onStatus(st.conns);
    }).catch(function () { el.innerHTML = ''; if (opts.onStatus) opts.onStatus(null); });
    function setConn(c) { st.conns = st.conns.map(function (x) { return x.provider === c.provider ? c : x; }); render(); }
    return {
      refresh: function () { if (drafts && st.conns[0]) { st.msg = ''; loadDrafts(); } },
      // A connection changed elsewhere on the page (changes allowed or not)
      update: function (c) { if (c && c.provider) setConn(c); },
      clearChoice: function () { st.chosen = null; st.msg = ''; render(); },
    };
  }

  window.SWConnect = { mount: mount };
})();
