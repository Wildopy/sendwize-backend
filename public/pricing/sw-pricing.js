/* ─────────────────────────────────────────────────────────────
   SENDWIZE: sw-pricing.js v1.0  (browser)
   The pricing page: Starter, Pro and Agency, monthly or annual, the
   founding offer, a savings estimate, the plan table and questions.
   Each plan button opens Stripe checkout through Memberstack.

   Paste into ONE Webflow Code Embed on the pricing page (the page needs
   the Memberstack script, which the whole site already has):

     <link rel="stylesheet" href="https://sendwize-backend.vercel.app/pricing/sw-pricing.css">
     <div id="sw-pricing"></div>
     <script>
       window.SW_DEMO_URL = 'https://…';   // your booking link (Calendly etc.)
       window.SW_TERMS_URL = '/terms';     // your terms page
     </script>
     <script src="https://sendwize-backend.vercel.app/pricing/sw-pricing.js" defer></script>

   Optional, before the script:
     window.SW_FOUNDING_OPEN = false   closes the founding offer early (e.g. at 50 accounts)
     window.SW_SHOW_VAT_NOTE = true    shows "Prices exclude VAT" (only once VAT registered)
     window.SW_DASHBOARD_URL           where people land after paying

   Buying: signed-in members go straight to checkout. A visitor signs up
   in Memberstack's sign-up box first, then goes to checkout. Before
   checkout a confirm box shows the 12-month term and what it totals,
   and the visitor ticks that they agree to the terms.

   Prices are shown as founding and standard side by side, with no
   "was" or strikethrough price: the standard price hasn't been charged
   yet, so a "was" price wouldn't be a genuine one.
   ───────────────────────────────────────────────────────────── */
(function () {
  var root = document.getElementById('sw-pricing');
  if (!root || root.getAttribute('data-swp-ready')) return;
  root.setAttribute('data-swp-ready', '1');

  // ── Plans and prices (Memberstack ids are public: they go on buttons) ──
  // Keep in step with api/_plans.js and the launch plan.
  var PLANS = [
    {
      k: 'starter', name: 'Starter', who: 'A small brand with one list and one email platform',
      price: { monthly: 119, annual: 1190, foundingMonthly: 79, foundingAnnual: 790 },
      ids: {
        monthly: ['prc_starter-monthly-is25l00em', 'pln_starter-monthly-0z1oo0vs2'],
        annual: ['prc_starter-annual-c925k00y3', 'pln_starter-annual-gb1om0vkz'],
        foundingMonthly: ['prc_starter-founding-monthly-ws25o0010', 'pln_starter-founding-monthly-tq1j30e4e'],
        foundingAnnual: ['prc_starter-founding-annual-it1oq0va4', 'pln_starter-founding-annual-521j40es6'],
      },
      lead: 'Everything you need to check each email before it sends.',
      items: ['Pre-send check: the words, the list and the linked pages', '1 email platform connected (Klaviyo, Mailchimp or HubSpot)', 'Copy Checker with rewrites, house rules and document uploads', 'List health and the £ a month you could save', 'Dashboard, fix list and £ exposure, tied to real cases', 'Evidence vault', 'Fair-use limits about a third of Pro'],
    },
    {
      k: 'pro', name: 'Pro', who: 'An ecommerce brand that sends every week and sells online', rec: true,
      price: { monthly: 299, annual: 2990, foundingMonthly: 199, foundingAnnual: 1990 },
      ids: {
        monthly: ['prc_pro-monthly-fy1j70exb', 'pln_pro-monthly-841os0vac'],
        annual: ['prc_pro-annual-hh25u00q1', 'pln_pro-annual-1j1ot0v0f'],
        foundingMonthly: ['prc_pro-founding-monthly-il1ow0v55', 'pln_pro-founding-monthly-0s25w007u'],
        foundingAnnual: ['prc_pro-founding-annual-ta1j90e3s', 'pln_pro-founding-annual-o525x009g'],
      },
      lead: 'Everything in Starter, plus:',
      items: ['All 3 email platforms connected', 'One-click defence pack if a regulator writes', 'Site Sweep and Site guard: cookies, terms, pricing', 'Campaign Defence with named sign-off', 'Claims watch against new rulings', 'Third parties and Regulator rehearsal', 'Full fair-use limits'],
    },
    {
      k: 'agency', name: 'Agency', who: 'An agency running email for several clients',
      price: { monthly: 599, annual: 5990, foundingMonthly: 449, foundingAnnual: 4490 },
      ids: {
        monthly: ['prc_agency-monthly-611oz0v7p', 'pln_agency-monthly-ti1ja0efq'],
        annual: ['prc_agency-annual-m925z00ry', 'pln_agency-annual-2f25y00t3'],
        foundingMonthly: ['prc_agency-founding-monthly-wf1jc0ey9', 'pln_agency-founding-monthly-a826100lt'],
        foundingAnnual: ['prc_agency-founding-annual-om1je0eab', 'pln_agency-founding-annual-ul1jd0en9'],
      },
      lead: 'Everything in Pro, for each client:',
      items: ['10 client workspaces included', 'Each with the client\'s logo and colours', 'All 3 email platforms per client', 'Full fair-use limits per client', 'Switch clients from one login'],
    },
  ];
  // The founding offer: first 50 accounts, until 28 February 2027
  var FOUNDING_ENDS = new Date('2027-03-01T00:00:00Z');
  var foundingOpen = window.SW_FOUNDING_OPEN !== false && Date.now() < FOUNDING_ENDS.getTime();
  var DEMO = window.SW_DEMO_URL || '';
  var TERMS = window.SW_TERMS_URL || '';
  var DASHBOARD = window.SW_DASHBOARD_URL || (window.SW && SW.dashboard) || 'https://new-mvp-v2.webflow.io/flow-templates/dashboard-templates/dashboard-template/dashboard-1-copy';
  // Off until confirmed: "+ VAT" is only true once Sendwize is VAT registered
  var VAT_NOTE = window.SW_SHOW_VAT_NOTE === true;
  // Email platform cost used for the savings estimate (api/_esp-cost.js default)
  var ESP_PER_1000 = 10;

  var st = { billing: 'monthly', currentPlanIds: [], busy: '', contacts: 40000, deadPct: 25 };

  // ── helpers ──
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function gbp(n) { return '£' + Math.round(n).toLocaleString('en-GB'); }
  function key(founding) { return (founding ? 'founding' : '') + (founding ? (st.billing === 'annual' ? 'Annual' : 'Monthly') : st.billing); }
  function ms() { return window.$memberstackDom || null; }
  function tierOfPlanIds(ids) {
    var best = -1;
    PLANS.forEach(function (p, i) { Object.keys(p.ids).forEach(function (k) { if (ids.indexOf(p.ids[k][1]) !== -1) best = Math.max(best, i); }); });
    return best === -1 ? null : PLANS[best].k;
  }

  // ── render ──
  function priceBlock(p) {
    var annual = st.billing === 'annual';
    var f = foundingOpen, kF = key(true), kS = key(false);
    var main = f ? p.price[kF] : p.price[kS];
    var perMonth = annual ? main / 12 : main;
    var h = '<div class="swp-price"><span class="swp-amt">' + gbp(main) + '</span><span class="swp-per">' + (annual ? '/year' : '/month') + '</span></div>';
    var sub = annual
      ? 'Paid upfront for 12 months. That\'s ' + gbp(perMonth) + ' a month, two months free.'
      : 'Billed monthly on a 12-month term.';
    h += '<div class="swp-bill">' + esc(sub) + '</div>';
    if (f) h += '<div class="swp-std">Founding price, kept for as long as you subscribe. Standard price ' + gbp(p.price[kS]) + (annual ? ' a year.' : ' a month.') + '</div>';
    return h;
  }

  function button(p) {
    var current = st.currentTier === p.k;
    if (current) return '<button class="swp-btn swp-btn-cur" disabled>Your current plan</button>';
    if (st.currentTier) {
      return DEMO ? '<a class="swp-btn swp-btn-o" href="' + esc(DEMO) + '" target="_blank" rel="noopener">Talk to us about ' + esc(p.name) + '</a>' : '<button class="swp-btn swp-btn-o" disabled>Ask us to switch plans</button>';
    }
    var busy = st.busy === p.k;
    return '<button class="swp-btn' + (p.rec ? '' : ' swp-btn-o') + '" data-act="buy" data-k="' + p.k + '"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Opening checkout…' : 'Choose ' + esc(p.name)) + '</button>';
  }

  function cards() {
    return '<div class="swp-cards">' + PLANS.map(function (p) {
      return '<section class="swp-card' + (p.rec ? ' swp-rec' : '') + '" aria-labelledby="swp-h-' + p.k + '">' +
        (p.rec ? '<div class="swp-flag">Our pick for most brands</div>' : '') +
        '<h3 class="swp-name" id="swp-h-' + p.k + '">' + esc(p.name) + '</h3>' +
        '<p class="swp-who">' + esc(p.who) + '</p>' +
        priceBlock(p) + button(p) +
        '<p class="swp-lead">' + esc(p.lead) + '</p>' +
        '<ul class="swp-list">' + p.items.map(function (i) { return '<li>' + esc(i) + '</li>'; }).join('') + '</ul>' +
        '</section>';
    }).join('') + '</div>';
  }

  function toggle() {
    var b = st.billing;
    return '<div class="swp-tog" role="group" aria-label="Billing">' +
      '<button data-act="bill" data-v="monthly" aria-pressed="' + (b === 'monthly') + '">Monthly</button>' +
      '<button data-act="bill" data-v="annual" aria-pressed="' + (b === 'annual') + '">Annual <span class="swp-save">2 months free</span></button>' +
      '</div>';
  }

  function founding() {
    if (!foundingOpen) return '';
    return '<div class="swp-found"><b>Founding offer.</b> About a third off, for as long as you subscribe. For the first 50 accounts, until 28 February 2027.</div>';
  }

  function saving() {
    var dead = Math.round(st.contacts * st.deadPct / 100);
    var month = dead / 1000 * ESP_PER_1000;
    var starter = foundingOpen ? PLANS[0].price.foundingMonthly : PLANS[0].price.monthly;
    var covers = month >= starter ? 'That covers Starter on its own.' : 'That\'s ' + Math.round(month / starter * 100) + '% of Starter.';
    return '<section class="swp-calc" aria-labelledby="swp-calc-h">' +
      '<div class="swp-calc-l"><h2 id="swp-calc-h">What dropping dead contacts could save</h2>' +
      '<p>Email platforms charge by list size. List health finds the contacts who never open, so you can stop paying to mail them.</p>' +
      '<label for="swp-c">Contacts on your list</label><input id="swp-c" type="number" min="0" step="1000" inputmode="numeric" value="' + st.contacts + '" data-in="contacts">' +
      '<label for="swp-d">Share who never engage: <b id="swp-dv">' + st.deadPct + '%</b></label><input id="swp-d" type="range" min="0" max="60" step="5" value="' + st.deadPct + '" data-in="dead">' +
      '</div>' +
      '<div class="swp-calc-r" aria-live="polite"><div class="swp-calc-n" id="swp-cn">' + gbp(month) + '</div><div class="swp-calc-u">a month, estimated</div>' +
      '<div class="swp-calc-s" id="swp-cs">' + dead.toLocaleString('en-GB') + ' contacts at about £' + ESP_PER_1000 + ' per 1,000 a month. ' + esc(covers) + '</div></div>' +
      '</section>';
  }

  var ROWS = [
    ['Check an email before it sends: words, list and page', 'Yes', 'Yes', 'Yes'],
    ['Email platforms connected', '1', 'All 3', 'All 3, per client'],
    ['Copy Checker, rewrites, house rules, document uploads', 'Yes', 'Yes', 'Yes'],
    ['List health and "£ a month saved"', 'Yes', 'Yes', 'Yes'],
    ['Dashboard, fix list and £ exposure with the real case', 'Yes', 'Yes', 'Yes'],
    ['Evidence vault', 'Yes', 'Yes', 'Yes'],
    ['One-click defence pack', '', 'Yes', 'Yes'],
    ['Site Sweep and Site guard (website, cookies, terms, pricing)', 'A one-off sweep', 'Yes', 'Yes'],
    ['Campaign Defence with named sign-off', '', 'Yes', 'Yes'],
    ['Claims watch against new rulings', '', 'Yes', 'Yes'],
    ['Third parties and Regulator rehearsal', '', 'Yes', 'Yes'],
    ['Client workspaces with the client\'s logo and colours', '', '', '10 included'],
    ['Fair-use limits', 'About a third of Pro', 'Full', 'Full, per client'],
  ];
  function table() {
    function cell(v) { return v === 'Yes' ? '<td><span class="swp-yes" aria-label="Included">✓</span></td>' : v ? '<td>' + esc(v) + '</td>' : '<td><span class="swp-no" aria-label="Not included">–</span></td>'; }
    return '<section class="swp-tbl-w" aria-labelledby="swp-tbl-h"><h2 id="swp-tbl-h">Compare plans</h2><div class="swp-scroll"><table class="swp-tbl"><thead><tr><th scope="col"><span class="swp-vh">Feature</span></th>' +
      PLANS.map(function (p) { return '<th scope="col">' + esc(p.name) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      ROWS.map(function (r) { return '<tr><th scope="row">' + esc(r[0]) + '</th>' + cell(r[1]) + cell(r[2]) + cell(r[3]) + '</tr>'; }).join('') +
      '</tbody></table></div></section>';
  }

  var FAQ = [
    ['How does the 12-month term work?', 'Every plan runs for 12 months and then renews for another 12 unless you cancel before the renewal date. On monthly billing you pay each month across the 12 months. On annual billing you pay once, upfront, and get two months free.'],
    ['Can I cancel?', 'Yes, by emailing us at any time. Your plan then stops at the end of your current 12-month term and doesn\'t renew. Payments for the rest of the term are still due.'],
    ['Is there a free trial?', 'No. Instead, book a 20-minute demo and we\'ll run a real pre-send check on one of your own emails, so you see what Sendwize finds before you pay. You can also try the free check on our home page.'],
    ['What is the founding price?', 'About a third off, for the first 50 accounts or until 28 February 2027, whichever comes first. You keep it for as long as you stay subscribed.'],
    ['Can I change plans later?', 'Yes. Get in touch and we\'ll move you to the plan that fits.'],
    ['Is Sendwize legal advice?', 'No. Sendwize shows what a regulator has done in similar published cases and what to fix. For advice on your own situation, speak to a qualified lawyer.'],
  ];
  function faq() {
    return '<section class="swp-faq" aria-labelledby="swp-faq-h"><h2 id="swp-faq-h">Questions</h2>' +
      FAQ.map(function (q) { return '<details><summary>' + esc(q[0]) + '</summary><p>' + esc(q[1]) + '</p></details>'; }).join('') + '</section>';
  }

  function render() {
    root.innerHTML = '<div class="swp">' +
      '<header class="swp-hero"><div class="swp-kick">Pricing</div>' +
      '<h1>Check every email before it sends</h1>' +
      '<p class="swp-sub">The words, the people on the list and the page it links to, with what a problem could cost tied to a real regulator case. Every plan runs on a 12-month term, with no setup fee.</p>' +
      (DEMO ? '<p class="swp-demo-l">Not sure which plan? <a href="' + esc(DEMO) + '" target="_blank" rel="noopener">Book a 20-minute demo</a> and see it on one of your own emails.</p>' : '') +
      '</header>' +
      founding() + toggle() + cards() +
      (VAT_NOTE ? '<p class="swp-vat">Prices exclude VAT.</p>' : '') +
      saving() + table() + faq() +
      (DEMO ? '<section class="swp-end"><h2>See it on your own email first</h2><p>In 20 minutes we connect your email platform, check one of your scheduled emails live and show you both numbers: what it could cost and what you could save.</p><a class="swp-btn" href="' + esc(DEMO) + '" target="_blank" rel="noopener">Book a demo</a></section>' : '') +
      '<div class="swp-msg" id="swp-msg" role="status" aria-live="polite"></div>' +
      '</div>';
  }

  function updateCalc() {
    var dead = Math.round(st.contacts * st.deadPct / 100);
    var month = dead / 1000 * ESP_PER_1000;
    var starter = foundingOpen ? PLANS[0].price.foundingMonthly : PLANS[0].price.monthly;
    var covers = month >= starter ? 'That covers Starter on its own.' : 'That\'s ' + Math.round(month / starter * 100) + '% of Starter.';
    var n = document.getElementById('swp-cn'), s = document.getElementById('swp-cs'), dv = document.getElementById('swp-dv');
    if (n) n.textContent = gbp(month);
    if (s) s.textContent = dead.toLocaleString('en-GB') + ' contacts at about £' + ESP_PER_1000 + ' per 1,000 a month. ' + covers;
    if (dv) dv.textContent = st.deadPct + '%';
  }

  function say(text, bad) {
    var m = document.getElementById('swp-msg');
    if (!m) return;
    m.className = 'swp-msg' + (text ? ' on' : '') + (bad ? ' bad' : '');
    m.textContent = text || '';
    clearTimeout(say.t);
    if (text) say.t = setTimeout(function () { say(''); }, 8000);
  }

  // ── Confirm box: the 12-month term, in numbers, before checkout ──
  function confirmBox(p) {
    var f = foundingOpen, annual = st.billing === 'annual';
    var amt = p.price[key(f)];
    var total = annual ? amt : amt * 12;
    var wrap = document.createElement('div');
    wrap.className = 'swp-ov';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'swp-cf-h');
    wrap.innerHTML = '<div class="swp-cf">' +
      '<h2 id="swp-cf-h">' + esc(p.name) + (f ? ', founding price' : '') + '</h2>' +
      '<dl class="swp-cf-dl">' +
      '<dt>You pay</dt><dd>' + gbp(amt) + (annual ? ' now, for 12 months' : ' a month') + (VAT_NOTE ? ' + VAT' : '') + '</dd>' +
      '<dt>Term</dt><dd>12 months from today' + (annual ? '' : ', ' + gbp(total) + (VAT_NOTE ? ' + VAT' : '') + ' in total') + '</dd>' +
      '<dt>Renewal</dt><dd>Renews for another 12 months unless you cancel before the renewal date.</dd>' +
      '</dl>' +
      '<label class="swp-agree"><input type="checkbox" id="swp-ag"> <span>I agree to the ' + (TERMS ? '<a href="' + esc(TERMS) + '" target="_blank" rel="noopener">terms of service</a>' : 'terms of service') + ', including the 12-month term that renews unless cancelled.</span></label>' +
      '<div class="swp-cf-row"><button class="swp-btn" id="swp-go" disabled>Continue to payment</button><button class="swp-x" id="swp-cancel">Cancel</button></div>' +
      '<p class="swp-cf-s">Payment is taken securely by Stripe.</p>' +
      '</div>';
    document.body.appendChild(wrap);
    var ag = wrap.querySelector('#swp-ag'), go = wrap.querySelector('#swp-go');
    function close() { wrap.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    ag.addEventListener('change', function () { go.disabled = !ag.checked; });
    wrap.querySelector('#swp-cancel').addEventListener('click', close);
    wrap.addEventListener('click', function (e) { if (e.target === wrap) close(); });
    go.addEventListener('click', function () { close(); checkout(p); });
    try { ag.focus(); } catch (e) {}
  }

  async function checkout(p) {
    var m = ms();
    if (!m) { say('Checkout opens on the live Sendwize site. Please try again in a moment.', true); return; }
    var priceId = p.ids[key(foundingOpen)][0];
    st.busy = p.k; render();
    try {
      var cur = null;
      try { cur = (await m.getCurrentMember()).data; } catch (e) {}
      if (!cur) {
        // New visitors make an account first, then go to checkout
        var r = await m.openModal('SIGNUP');
        try { m.hideModal(); } catch (e) {}
        if (!r || r.type === 'CLOSED') { st.busy = ''; render(); return; }
      }
      var c = await m.purchasePlansWithCheckout({
        priceId: priceId, successUrl: DASHBOARD, cancelUrl: location.href.replace(/#.*$/, ''), autoRedirect: false,
        metadata: { term: '12 months', termsAccepted: new Date().toISOString() },
      });
      location.href = c.data.url;
    } catch (e) {
      st.busy = ''; render();
      // Memberstack allows one checkout every 5 seconds and rejects with a plain string
      say(typeof e === 'string' && /429|rate/i.test(e) ? 'One moment, then press the button again.' : 'Checkout didn\'t open. Please try again, or book a demo and we\'ll set you up.', true);
    }
  }

  // ── events ──
  root.addEventListener('click', function (ev) {
    var t = ev.target.closest('[data-act]');
    if (!t) return;
    var a = t.getAttribute('data-act');
    if (a === 'bill') { st.billing = t.getAttribute('data-v'); render(); return; }
    if (a === 'buy') {
      var p = PLANS.filter(function (x) { return x.k === t.getAttribute('data-k'); })[0];
      if (p) confirmBox(p);
    }
  });
  root.addEventListener('input', function (ev) {
    var t = ev.target, k = t.getAttribute && t.getAttribute('data-in');
    if (k === 'contacts') st.contacts = Math.max(0, Math.min(10000000, parseInt(t.value, 10) || 0));
    else if (k === 'dead') st.deadPct = parseInt(t.value, 10) || 0;
    else return;
    updateCalc();
  });

  render();

  // A signed-in member sees their current plan on its card
  (function whoIsIn(tries) {
    var m = ms();
    if (!m) { if (tries < 20) setTimeout(function () { whoIsIn(tries + 1); }, 250); return; }
    m.getCurrentMember().then(function (r) {
      var pcs = (r && r.data && r.data.planConnections) || [];
      var ids = pcs.filter(function (pc) { return /^(ACTIVE|TRIALING)$/i.test(pc.status || ''); }).map(function (pc) { return pc.planId; });
      var t = tierOfPlanIds(ids);
      if (t !== st.currentTier) { st.currentTier = t; render(); }
    }).catch(function () {});
  })(0);

  // For scripts/check-pricing.mjs
  window.__swPricing = { PLANS: PLANS, key: key, state: st, foundingOpen: function () { return foundingOpen; } };
})();
