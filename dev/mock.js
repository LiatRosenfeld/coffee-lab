/* Coffee Lab Voting: in-browser mock of every call in docs/API.md, so both pages run from file:// with no Google.
   Used automatically when CLV_CONFIG.apiUrl is empty, or with ?mock=1.
   State lives in this browser's localStorage (keys "clvm|…"), so the student page and the professor page
   opened in two tabs of the same browser share one practice session.
   Like the real server it enforces D5: no student call returns a team number before revealStep is "winner",
   and the D37 rule: after close a save counts only if it arrives within 30 s AND min(sentAt, arrival) ≤ closedAt.
   "Start the reveal" waits until closedAt + 35 s, as the real server does.
   Simulated network: 150–600 ms per call; about 1 save in 12 is slow (3–10 s) and about 1 in 30 fails
   (half of those after the server stored it), so the quiet-retry path is exercised.
   Page URL options: ?mockslow=<ms> every save takes that long · ?mockfail=<0..1> failure rate ·
   ?mockfast=1 no latency · ?sim=0 no simulated phones · ?mockfull=1 every save answers store_full ·
   ?mockbad=1 every save answers bad_request · ?fullwait=<ms> shortens the 60 s store_full back-off.
   Validation mirrors src/server/Core.js (types included), so practice mode can't hide a contract bug. Admin key in practice mode: "practice". */
(function () {
  'use strict';
  var ADMIN_KEY = 'practice';
  var LET = 'ABCDEFGHIJKLMNO';
  var GRACE_MS = 30000; // D37
  var REVEAL_WAIT_MS = 35000;
  var P = new URLSearchParams(location.search);
  var OPT = {
    slow: P.has('mockslow') ? +P.get('mockslow') : null,
    fail: P.has('mockfail') ? +P.get('mockfail') : 1 / 30,
    fast: P.get('mockfast') === '1',
    sim: P.get('sim') !== '0',
    full: P.get('mockfull') === '1',    // every save answers store_full (to test that path)
    bad: P.get('mockbad') === '1'       // every save answers bad_request (to test the neutral "Not saved yet")
  };

  function seed() {
    return {
      v: 1, n: 1,
      sections: [2, 3, 4, 5, 6, 7, 8].map(function (num, i) { return { sectionId: 'sec-' + (i + 1), number: String(num), note: '', order: i + 1, active: true }; }),
      dimensions: ['Fragrance', 'Acidity', 'Flavor', 'Body', 'Aftertaste', 'Balance'].map(function (l) { return { id: l.toLowerCase(), label: l }; }),
      sessions: [],   // {sessionId, sectionId, name, teamCount, dimensions, status, revealStep, createdAt, openedAt, closedAt, revealedAt, results, mapping}
      votes: {},      // sessionId -> phoneId -> carafe -> {t, scores}
      guesses: {},    // sessionId -> phoneId -> {t, team, carafe}
      sim: {}         // sessionId -> {last}
    };
  }
  /* Each record has its own localStorage key ("clvm|…"), like the real fast store's one key per phone+carafe,
     so two tabs writing at once never overwrite each other's records with a stale copy. */
  var PFX = 'clvm|';
  function flatten(d) {
    var m = {};
    m.meta = { v: d.v, n: d.n, dimensions: d.dimensions };
    m.sections = d.sections;
    d.sessions.forEach(function (x) { m['s|' + x.sessionId] = x; });
    Object.keys(d.votes).forEach(function (sid) { Object.keys(d.votes[sid]).forEach(function (ph) { Object.keys(d.votes[sid][ph]).forEach(function (c) { m['v|' + sid + '|' + ph + '|' + c] = d.votes[sid][ph][c]; }); }); });
    Object.keys(d.guesses).forEach(function (sid) { Object.keys(d.guesses[sid]).forEach(function (ph) { m['g|' + sid + '|' + ph] = d.guesses[sid][ph]; }); });
    Object.keys(d.sim).forEach(function (sid) { m['sim|' + sid] = d.sim[sid]; });
    var out = {}; Object.keys(m).forEach(function (k) { out[k] = JSON.stringify(m[k]); });
    return out;
  }
  function load() {
    var meta = null;
    try { meta = JSON.parse(localStorage.getItem(PFX + 'meta')); } catch (e) { /* reset */ }
    if (!meta || meta.v !== 1) { var d0 = seed(); save(d0, {}); return d0; }
    var d = { v: 1, n: meta.n, dimensions: meta.dimensions, sections: [], sessions: [], votes: {}, guesses: {}, sim: {} };
    try { d.sections = JSON.parse(localStorage.getItem(PFX + 'sections')) || []; } catch (e) { /* none */ }
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (!k || k.indexOf(PFX) !== 0) continue;
      var parts = k.slice(PFX.length).split('|'), val;
      try { val = JSON.parse(localStorage.getItem(k)); } catch (e) { continue; }
      if (parts[0] === 's') d.sessions.push(val);
      else if (parts[0] === 'v') { var V = d.votes[parts[1]] = d.votes[parts[1]] || {}; (V[parts[2]] = V[parts[2]] || {})[parts[3]] = val; }
      else if (parts[0] === 'g') (d.guesses[parts[1]] = d.guesses[parts[1]] || {})[parts[2]] = val;
      else if (parts[0] === 'sim') d.sim[parts[1]] = val;
    }
    return d;
  }
  /* write only the records that changed since `before` (a flatten() taken at load) */
  function save(d, before) {
    var now = flatten(d);
    try {
      Object.keys(now).forEach(function (k) { if (now[k] !== before[k]) localStorage.setItem(PFX + k, now[k]); });
      Object.keys(before).forEach(function (k) { if (!(k in now)) localStorage.removeItem(PFX + k); });
    } catch (e) { /* storage full */ }
  }
  function resetAll() {
    var ks = [];
    for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(PFX) === 0) ks.push(k); }
    ks.forEach(function (k) { localStorage.removeItem(k); });
  }
  var now = function () { return Date.now(); };
  var clone = function (o) { return o == null ? o : JSON.parse(JSON.stringify(o)); };
  function fail(code) { var e = new Error(code); e.mockCode = code; throw e; }
  var mean = function (a) { return a.reduce(function (x, y) { return x + y; }, 0) / a.length; };
  var lettersOf = function (s) { return s.mapping.map(function (m) { return m.carafe; }).sort(); };   // like Core.carafesOf
  function shuffle(a) { for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; } return a; }

  function sectionOf(d, id) {
    var s = d.sections.find(function (x) { return x.sectionId === id; });
    return s ? { number: s.number, note: s.note } : { number: '?', note: '' };
  }
  function publicSession(d, s) {
    return {
      sessionId: s.sessionId, name: s.name, section: sectionOf(d, s.sectionId), status: s.status,
      revealStep: s.revealStep || '', dimensions: clone(s.dimensions), carafes: lettersOf(s), teamCount: s.teamCount
    };
  }
  function adminSession(d, s) {
    var o = publicSession(d, s);
    o.sectionId = s.sectionId; o.mapping = clone(s.mapping);
    o.createdAt = s.createdAt; o.openedAt = s.openedAt; o.closedAt = s.closedAt; o.revealedAt = s.revealedAt;
    return o;
  }
  function current(d) {
    var open = d.sessions.find(function (s) { return s.status === 'Open'; });
    if (open) return open;
    var opened = d.sessions.filter(function (s) { return s.openedAt && s.status !== 'Draft'; });
    opened.sort(function (a, b) { return b.openedAt - a.openedAt; });
    return opened[0] || null;
  }
  function find(d, id) { var s = d.sessions.find(function (x) { return x.sessionId === id; }); if (!s) fail('not_found'); return s; }
  function teamOf(s, carafe) { var m = s.mapping.find(function (x) { return x.carafe === carafe; }); return m ? m.team : null; }
  function carafeOf(s, team) { var m = s.mapping.find(function (x) { return x.team === team; }); return m ? m.carafe : null; }
  var complete = function (s, sc) { return !!sc && s.dimensions.every(function (x) { return sc[x.id] >= 1; }); };

  /* scoring, as in DATA.md "Derived rules" and the prototype's results() */
  function ranking(d, s) {
    var votes = d.votes[s.sessionId] || {};
    var rows = lettersOf(s).map(function (c) { return { carafe: c, team: teamOf(s, c), per: [], dimv: {} }; });
    var by = {}; rows.forEach(function (r) { by[r.carafe] = r; });
    Object.keys(votes).forEach(function (ph) {
      Object.keys(votes[ph]).forEach(function (c) {
        var sc = votes[ph][c].scores;
        if (!by[c] || !complete(s, sc)) return;
        by[c].per.push(mean(s.dimensions.map(function (x) { return sc[x.id]; })));
        s.dimensions.forEach(function (x) { (by[c].dimv[x.id] = by[c].dimv[x.id] || []).push(sc[x.id]); });
      });
    });
    rows.forEach(function (r) {
      r.avg = r.per.length ? mean(r.per) : null; r.phones = r.per.length;
      r.dims = {}; Object.keys(r.dimv).forEach(function (k) { r.dims[k] = mean(r.dimv[k]); });
    });
    rows.sort(function (a, b) { return ((b.avg == null ? -1 : b.avg) - (a.avg == null ? -1 : a.avg)) || a.carafe.localeCompare(b.carafe); });
    var r4 = function (x) { return x == null ? null : Math.round(x * 10000) / 10000; };
    return rows.map(function (r) {
      if (r.avg == null) return { rank: null, rankLabel: '', tie: false, carafe: r.carafe, team: r.team, avg: null, phones: 0, dims: {} };
      var rank = 1 + rows.filter(function (y) { return y.avg != null && y.avg > r.avg; }).length;
      var tie = rows.some(function (y) { return y !== r && y.avg === r.avg; });
      var dims = {}; Object.keys(r.dims).forEach(function (k) { dims[k] = r4(r.dims[k]); });
      return { rank: rank, rankLabel: (tie ? '=' : '') + rank, tie: tie, carafe: r.carafe, team: r.team, avg: r4(r.avg), phones: r.phones, dims: dims };
    });
  }
  function guessStats(d, s) {
    var g = d.guesses[s.sessionId] || {}, ks = Object.keys(g);
    return { total: ks.length, correct: ks.filter(function (k) { return carafeOf(s, g[k].team) === g[k].carafe; }).length };
  }
  function storedResults(d, s) {
    var rk = ranking(d, s);
    return { ranking: rk, winners: rk.filter(function (r) { return r.rank === 1; }).map(function (r) { return { carafe: r.carafe, team: r.team, avg: r.avg, phones: r.phones }; }), guessStats: guessStats(d, s) };
  }
  /* D5: what a student may see, for this phone */
  function studentResults(d, s, phoneId, perPhone) {
    if (s.revealStep !== 'winner' && s.revealStep !== 'all') return null;
    var R = s.results || storedResults(d, s);
    var out = { step: s.revealStep, winners: clone(R.winners) };
    if (s.revealStep === 'all') {
      out.ranking = clone(R.ranking);
      out.guessStats = clone(R.guessStats);
      if (!perPhone) return out;
      var mine = (d.votes[s.sessionId] || {})[phoneId] || {}, my = {};
      Object.keys(mine).forEach(function (c) { var sc = mine[c].scores; if (complete(s, sc)) my[c] = Math.round(10000 * mean(s.dimensions.map(function (x) { return sc[x.id]; }))) / 10000; });
      out.myAverages = my;
      var g = (d.guesses[s.sessionId] || {})[phoneId];
      out.myGuess = g ? { team: g.team, carafe: g.carafe, actualCarafe: carafeOf(s, g.team), correct: carafeOf(s, g.team) === g.carafe } : null;
    }
    return out;
  }
  function validPhone(p) { return typeof p === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(p); }
  function isInt(v, lo, hi) { return typeof v === 'number' && isFinite(v) && v % 1 === 0 && v >= lo && v <= hi; }
  /* Core.cleanText: trimmed text ≤ max, not starting with = + - @; undefined/null → ''; non-string → null */
  function cleanText(t, max) {
    if (t === undefined || t === null) return '';
    if (typeof t !== 'string') return null;
    t = t.trim();
    return t.length > max || /^[=+\-@]/.test(t) ? null : t;
  }
  /* section number: text of 1–3 digits as typed, value 1–999 (Guardian review; server being changed to match) */
  function validSectionNumber(n) { return typeof n === 'string' && /^[0-9]{1,3}$/.test(n) && +n >= 1 && +n <= 999; }
  /* the session that accepts saves: the Open one, or one Closed less than 30 s ago (D37) */
  function accepting(d) {
    return d.sessions.find(function (s) { return s.status === 'Open'; }) ||
      d.sessions.find(function (s) { return s.status === 'Closed' && s.closedAt && now() - s.closedAt <= GRACE_MS; }) || null;
  }
  /* Core.checkSaveShape: format only, before anything else */
  function checkSaveShape(q, kind) {
    var badSent = q.sentAt !== undefined && q.sentAt !== null && !(typeof q.sentAt === 'number' && isFinite(q.sentAt) && q.sentAt > 0);
    if (!validPhone(q.phoneId) || !validId(q.sessionId) || badSent || typeof q.carafe !== 'string' || !/^[A-O]$/.test(q.carafe)) return false;
    if (kind === 'guess') return isInt(q.team, 1, 15);
    var sc = q.scores;
    if (!sc || typeof sc !== 'object' || Array.isArray(sc)) return false;
    var ks = Object.keys(sc);
    return ks.length >= 1 && ks.length <= 30 && ks.every(function (k) { return isInt(sc[k], 1, 10); });
  }
  /* API.md / Core.js save checks, in order: format, session, D37 window; returns the stored (clamped) sentAt */
  function checkSave(d, q, kind) {
    if (!checkSaveShape(q, kind)) fail('bad_request');
    var s = current(d);                                  // the server's "live" session
    if (!s) fail('not_open');
    if (s.sessionId !== q.sessionId) fail('wrong_session');
    var arrival = now(), sent = typeof q.sentAt === 'number' ? Math.min(q.sentAt, arrival) : arrival;   // Core.effectiveSentAt
    if (s.status !== 'Open' && !(s.status === 'Closed' && arrival <= s.closedAt + GRACE_MS && sent <= s.closedAt)) fail('not_open');
    if (OPT.full) fail('store_full');
    if (OPT.bad) fail('bad_request');
    return { s: s, sent: sent };
  }
  /* key cap: at most 1,500 fast-store keys (carafes + guesses) per session; only NEW keys are refused */
  var MAX_KEYS_PER_SESSION = 1500;
  function capReached(d, sid) {
    var n = 0, V = d.votes[sid] || {}, G = d.guesses[sid] || {};
    Object.keys(V).forEach(function (ph) { n += Object.keys(V[ph]).length; });
    return n + Object.keys(G).length >= MAX_KEYS_PER_SESSION;
  }
  function validId(x) { return typeof x === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(x); }
  function badText(t) { return /^[=+\-@]/.test(String(t || '').trim()); }

  /* simulated phones, so the professor's live board moves in practice mode (like the prototype) */
  function simulate(d, s) {
    if (!OPT.sim || s.status !== 'Open') return;
    var st = d.sim[s.sessionId] || (d.sim[s.sessionId] = { last: 0, q: {} });
    if (now() - st.last < 2500) return;
    st.last = now();
    var cs = lettersOf(s);
    cs.forEach(function (c) { if (st.q[c] == null) st.q[c] = 4.6 + Math.random() * 3.6; });
    var V = d.votes[s.sessionId] || (d.votes[s.sessionId] = {}), todo = [];
    for (var p = 1; p <= 23; p++) cs.forEach(function (c) { if (!(V['sim-' + p] && V['sim-' + p][c])) todo.push(['sim-' + p, c]); });
    if (!todo.length) return;
    var pick = todo[Math.floor(Math.random() * Math.min(todo.length, 40))], ph = pick[0], c = pick[1], sc = {};
    s.dimensions.forEach(function (x, i) { sc[x.id] = Math.max(1, Math.min(10, Math.round(st.q[c] + (i % 2 ? 0.4 : -0.3) + (Math.random() - 0.5) * 3.2))); });
    (V[ph] = V[ph] || {})[c] = { t: now(), scores: sc };
    if (cs.every(function (x) { return V[ph][x]; })) {
      var G = d.guesses[s.sessionId] || (d.guesses[s.sessionId] = {});
      if (!G[ph]) { var team = (+ph.slice(4) - 1) % s.teamCount + 1; G[ph] = { t: now(), team: team, carafe: Math.random() < 0.4 ? carafeOf(s, team) : cs[Math.floor(Math.random() * cs.length)] }; }
    }
  }

  var OPS = {
    /* ----- student ----- */
    state: function (d, q) {
      var s = current(d);
      if (!s) return { session: null, results: null };
      return { session: publicSession(d, s), results: studentResults(d, s, null, false) };   // same for every phone
    },
    mine: function (d, q) {
      if (!validPhone(q.phoneId) || !validId(q.sessionId)) fail('bad_request');
      var s = find(d, q.sessionId);
      if (s.status === 'Draft') fail('not_found');
      var v = (d.votes[s.sessionId] || {})[q.phoneId] || {}, scores = {};
      Object.keys(v).forEach(function (c) { scores[c] = clone(v[c].scores); });
      var g = (d.guesses[s.sessionId] || {})[q.phoneId];
      return { scores: scores, guess: g ? { team: g.team, carafe: g.carafe } : null };
    },
    saveCarafe: function (d, q) {
      var ck = checkSave(d, q, 'carafe'), s = ck.s, sc = q.scores;
      if (lettersOf(s).indexOf(q.carafe) < 0) fail('bad_request');
      Object.keys(sc).forEach(function (k) { if (!s.dimensions.some(function (x) { return x.id === k; })) fail('bad_request'); });
      var V = d.votes[s.sessionId] || (d.votes[s.sessionId] = {});
      if (!(V[q.phoneId] && V[q.phoneId][q.carafe]) && capReached(d, s.sessionId)) fail('store_full');
      var P = V[q.phoneId] = V[q.phoneId] || {};
      if (P[q.carafe] && P[q.carafe].sentAt > ck.sent) return { savedAt: now(), stale: true };   // older save arriving late
      P[q.carafe] = { t: now(), sentAt: ck.sent, scores: clone(sc) };
      return { savedAt: now() };
    },
    saveGuess: function (d, q) {
      var ck = checkSave(d, q, 'guess'), s = ck.s;
      var team = q.team;
      if (!isInt(team, 1, s.teamCount) || lettersOf(s).indexOf(q.carafe) < 0) fail('bad_request');
      var G = d.guesses[s.sessionId] || (d.guesses[s.sessionId] = {});
      if (!G[q.phoneId] && capReached(d, s.sessionId)) fail('store_full');
      if (G[q.phoneId] && G[q.phoneId].sentAt > ck.sent) return { savedAt: now(), stale: true };
      G[q.phoneId] = { t: now(), sentAt: ck.sent, team: team, carafe: q.carafe };
      return { savedAt: now() };
    },
    results: function (d, q) {
      if (!validPhone(q.phoneId) || !validId(q.sessionId)) fail('bad_request');
      var s = find(d, q.sessionId);
      return { results: studentResults(d, s, q.phoneId, true) };
    },

    /* ----- professor (admin key) ----- */
    adminSections: function (d) {
      var sorted = d.sections.slice().sort(function (a, b) {   // Core.sortSections
        return (+a.number - +b.number) || (a.number < b.number ? -1 : a.number > b.number ? 1 : 0) || ((a.order || 0) - (b.order || 0));
      });
      return {
        sections: sorted.map(function (x) {
          var r = clone(x); r.hasSessions = d.sessions.some(function (s) { return s.sectionId === x.sectionId; }); return r;
        }),
        problems: [],
        dimensions: clone(d.dimensions)     // active dimensions (Backend adding this field)
      };
    },
    adminSaveSection: function (d, q) {
      var given = q.sectionId !== undefined && q.sectionId !== null && q.sectionId !== '';
      var x = given ? d.sections.find(function (z) { return z.sectionId === q.sectionId; }) : null;
      if (given && !x) fail('not_found');
      var note = cleanText(q.note, 40), active = q.active === undefined ? true : q.active, num = q.number;
      if (!validSectionNumber(num) || note === null || typeof active !== 'boolean') fail('bad_request');
      if (q.order !== undefined && !isInt(q.order, 0, 9999)) fail('bad_request');
      if (active && d.sections.some(function (z) { return z.active && z !== x && z.number === num; })) fail('conflict');   // unique by text
      if (x && !active && d.sessions.some(function (s) { return s.sectionId === x.sectionId; })) fail('conflict');
      if (!x) { x = { sectionId: 'sec-' + now().toString(36) + (d.n++), order: d.sections.length + 1 }; d.sections.push(x); }
      x.number = num; x.note = note; x.active = active;
      if (q.order !== undefined) x.order = q.order;
      return { section: clone(x) };
    },
    adminCreateSession: function (d, q) {
      var n = q.teamCount;
      if (!validId(q.sectionId) || !isInt(n, 2, 15)) fail('bad_request');
      var name = cleanText(q.name, 60);
      if (name === null) fail('bad_request');
      var sec = d.sections.find(function (x) { return x.sectionId === q.sectionId; });
      if (!sec) fail('not_found');
      if (!sec.active || !d.dimensions.length) fail('conflict');
      var L = shuffle(LET.slice(0, n).split(''));
      var s = {
        sessionId: 'ses-' + now().toString(36) + (d.n++), sectionId: q.sectionId, name: name || 'Design Competition Score',
        teamCount: n, dimensions: clone(d.dimensions), status: 'Draft', revealStep: '', createdAt: now(), openedAt: null, closedAt: null, revealedAt: null, results: null,
        mapping: L.map(function (c, i) { return { team: i + 1, carafe: c }; })
      };
      d.sessions.push(s);
      return { session: adminSession(d, s), mapping: clone(s.mapping) };
    },
    adminSetMapping: function (d, q) {
      var s = find(d, q.sessionId);
      if (s.status !== 'Draft') fail('not_draft');
      var m = q.mapping, teams = {}, seen = {};
      if (!Array.isArray(m) || m.length !== s.teamCount) fail('bad_request');
      m.forEach(function (x) {
        if (!x || !isInt(x.team, 1, s.teamCount) || typeof x.carafe !== 'string' || x.carafe.length !== 1 || LET.indexOf(x.carafe) < 0) fail('bad_request');
        if (teams[x.team] || seen[x.carafe]) fail('bad_request');
        teams[x.team] = seen[x.carafe] = 1;
      });
      s.mapping = m.map(function (x) { return { team: x.team, carafe: x.carafe }; }).sort(function (a, b) { return a.team - b.team; });
      return { mapping: clone(s.mapping) };
    },
    adminShuffle: function (d, q) {
      var s = find(d, q.sessionId);
      if (s.status !== 'Draft') fail('not_draft');
      s.mapping = shuffle(LET.slice(0, s.teamCount).split('')).map(function (c, i) { return { team: i + 1, carafe: c }; });
      return { mapping: clone(s.mapping) };
    },
    adminOpen: function (d, q) {
      var s = find(d, q.sessionId);
      if (s.status === 'Open') return { noop: true };
      if (s.status !== 'Draft' && s.status !== 'Closed') fail('bad_state');
      if (d.sessions.some(function (x) { return x.status === 'Open' && x !== s; })) fail('conflict');
      s.status = 'Open'; s.openedAt = now(); s.closedAt = null;
      return { session: adminSession(d, s) };
    },
    adminClose: function (d, q) {
      var s = find(d, q.sessionId);
      if (s.status === 'Closed') return { copied: 0, session: adminSession(d, s) };
      if (s.status !== 'Open') fail('bad_state');
      s.status = 'Closed'; s.closedAt = now();
      return { copied: 0, session: adminSession(d, s) };
    },
    adminRevealStep: function (d, q) {
      var s = find(d, q.sessionId), order = ['', 'coming', 'winner', 'all'];
      var to = order.indexOf(q.step), from = order.indexOf(s.revealStep || '');
      if (to < 1) fail('bad_request');
      if (s.status !== 'Closed' && s.status !== 'Revealed') fail('bad_state');
      if (to === from) return { noop: true };
      if (to !== from + 1) fail('bad_state');
      if (q.step === 'coming') { s.status = 'Revealed'; s.revealedAt = now(); s.results = storedResults(d, s); }
      s.revealStep = q.step;
      return { waitedMs: q.__waited || 0, session: adminSession(d, s) };
    },
    adminBoard: function (d, q) {
      var s = find(d, q.sessionId);
      simulate(d, s);
      var V = d.votes[s.sessionId] || {}, last = 0;
      Object.keys(V).forEach(function (ph) { Object.keys(V[ph]).forEach(function (c) { last = Math.max(last, V[ph][c].t); }); });
      var R = s.results && s.revealStep ? s.results : storedResults(d, s);
      return {
        session: adminSession(d, s), phonesVoted: Object.keys(V).length, lastVoteAt: last || null, pendingCopy: 0,
        ranking: clone(R.ranking), winners: clone(R.winners), guesses: clone(R.guessStats)
      };
    },
    adminPastSessions: function (d, q) {
      var list = d.sessions.filter(function (s) { return !q.sectionId || s.sectionId === q.sectionId; }).slice().sort(function (a, b) { return b.createdAt - a.createdAt; });
      return {
        sessions: list.map(function (s) {
          var sec = sectionOf(d, s.sectionId); sec.sectionId = s.sectionId;
          return {
            sessionId: s.sessionId, name: s.name, status: s.status, revealStep: s.revealStep || '', section: sec, teamCount: s.teamCount,
            createdAt: s.createdAt, openedAt: s.openedAt, closedAt: s.closedAt, winners: s.results ? clone(s.results.winners) : null
          };
        })
      };
    }
  };

  function handle(op, q) {
    var fn = OPS[op];
    if (!fn) return { ok: false, error: 'bad_request', serverTime: now() };
    if (op.indexOf('admin') === 0 && q.key !== ADMIN_KEY) return { ok: false, error: 'forbidden', serverTime: now() };
    var d = load(), before = flatten(d);
    try {
      var r = fn(d, q || {});
      save(d, before);   // only changed records are written; read-only calls write nothing
      r.ok = true;
      r.serverTime = now();
      return r;
    } catch (e) {
      if (e.mockCode) return { ok: false, error: e.mockCode, serverTime: now() };
      throw e;
    }
  }
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function netError() { var e = new Error('network'); e.code = 'network'; return e; }

  window.CLV_MOCK = {
    /* async call with simulated latency; a save is stored when it "reaches the server", at the end of the delay */
    call: async function (method, op, q) {
      var isSave = op === 'saveCarafe' || op === 'saveGuess';
      var lat = OPT.fast ? 0 : 150 + Math.random() * 450;
      if (isSave && OPT.slow != null) lat = OPT.slow;
      else if (isSave && !OPT.fast && Math.random() < 1 / 12) lat = 3000 + Math.random() * 7000;
      if (op === 'adminRevealStep' && q.step === 'coming') {   // like the server: wait until closedAt + 35 s
        var s0 = load().sessions.find(function (x) { return x.sessionId === q.sessionId; });
        var w = s0 && s0.status === 'Closed' && s0.closedAt ? Math.max(0, s0.closedAt + REVEAL_WAIT_MS - now()) : 0;
        if (OPT.fast) w = 0;
        q = Object.assign({}, q, { __waited: Math.round(w) });
        lat += w;
      }
      var failing = !OPT.fast && Math.random() < OPT.fail, failAfter = Math.random() < 0.5;
      await wait(lat * (failing && !failAfter ? 0.5 : 1));
      if (failing && !failAfter) throw netError();      // never reached the server
      var r = handle(op, clone(q));
      if (failing) throw netError();                    // stored, but the answer was lost
      return clone(r);
    },
    /* for sendBeacon/keepalive: stored at once, answer ignored */
    callNow: function (op, q) { try { handle(op, clone(q)); } catch (e) { /* ignore */ } },
    reset: resetAll,
    adminKey: ADMIN_KEY
  };
})();
