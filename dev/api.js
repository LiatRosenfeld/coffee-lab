/* Coffee Lab Voting: talking to the Apps Script web app (docs/API.md, D33), shared by both pages.
   - Reads: GET <apiUrl>?op=…   Writes and professor calls: POST, body JSON as text/plain.
   - credentials:'omit', no custom headers (no CORS preflight), redirects followed (fetch default).
   - When CLV_CONFIG.apiUrl is empty, or the page has ?mock=1, every call goes to the in-browser mock (mock.js).
   Also: the save queue for a student's carafes (D34, D35, D37) and small helpers used by both pages. */
(function () {
  'use strict';
  var CLV = (window.CLV = window.CLV || {});
  var cfg = window.CLV_CONFIG || {};
  var params = new URLSearchParams(location.search);
  var useMock = !cfg.apiUrl || params.get('mock') === '1';
  CLV.isMock = useMock;

  /* server clock (API.md "Clock offset"): offset = serverTime − (sent + arrived) / 2, from every answer */
  var offset = 0;
  function noteServerTime(j, sent, arrived) {
    if (j && typeof j.serverTime === 'number') offset = j.serverTime - (sent + arrived) / 2;
  }
  CLV.now = function () { return Date.now() + offset; };

  function ApiError(code, retryable) {
    var e = new Error(code);
    e.code = code;
    e.retryable = !!retryable;
    return e;
  }
  /* codes worth trying again: the server or the network was busy; everything else is a real answer */
  var RETRYABLE = { busy: 1, store_full: 1, server_error: 1, network: 1, timeout: 1, bad_response: 1 };
  CLV.ApiError = ApiError;

  function buildGetUrl(op, data) {
    var u = new URL(cfg.apiUrl);
    u.searchParams.set('op', op);
    Object.keys(data || {}).forEach(function (k) {
      if (data[k] != null) u.searchParams.set(k, data[k]);
    });
    return u.toString();
  }

  async function once(method, op, data, timeoutMs) {
    var j, sent = Date.now();
    if (useMock) {
      if (!window.CLV_MOCK) throw ApiError('network', true);
      try { j = await window.CLV_MOCK.call(method, op, data || {}); }
      catch (e) { throw ApiError(e && e.code || 'network', true); }
    } else {
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
      try {
        var res = method === 'GET'
          ? await fetch(buildGetUrl(op, data), { method: 'GET', credentials: 'omit', redirect: 'follow', signal: ctrl.signal })
          : await fetch(cfg.apiUrl, {
              method: 'POST', credentials: 'omit', redirect: 'follow', signal: ctrl.signal,
              headers: { 'Content-Type': 'text/plain;charset=utf-8' },
              body: JSON.stringify(Object.assign({ op: op }, data || {}))
            });
        var text = await res.text();
        try { j = JSON.parse(text); } catch (e) { throw ApiError('bad_response', true); }
      } catch (e) {
        if (e && e.code) throw e;
        throw ApiError(e && e.name === 'AbortError' ? 'timeout' : 'network', true);
      } finally {
        clearTimeout(timer);
      }
    }
    if (!j || typeof j !== 'object') throw ApiError('bad_response', true);
    noteServerTime(j, sent, Date.now());
    if (!j.ok) throw ApiError(j.error || 'unknown', !!RETRYABLE[j.error]);
    return j;
  }

  /* Per-attempt timeouts. An attempt that runs out is aborted (AbortController) and retried with backoff.
     Evidence (QA, 2026-12-07, DEV Apps Script under concurrency): 1-10 % of requests are sent and then get
     0 bytes forever, never a late answer; successful ones take p50 ~1.0 s, p95 ~1.4 s, worst seen ~8.5 s
     (one poll 23.7 s, rare). With the old 25-30 s per attempt a stalled call cost 25-30 s before its retry.
     - STUDENT_TIMEOUT_MS (10 s): state polls, mine, results. Reads: aborting and retrying is harmless.
     - SAVE_TIMEOUT_MS (20 s): the save queue's saveCarafe/saveGuess sends. Saves have been seen up to
       ~17 s (Phase 2 load test) and ~8.5 s (Phase 4); 20 s still leaves about 2 tries for a stalled save
       inside the 30 s D37 window.
       Aborting does NOT stop the server: the aborted save may still be running there.
       Retrying the SAME version is harmless: same sentAt, and an ok answer with stale:true counts as saved.
       Retrying with a NEWER version (the student edited meanwhile) can race a slow older save still running
       on the server: writeEntry_ (src/server/Code.js) reads, compares sentAt, then writes, with no lock, so
       an older save that read the entry before the newer one was written can overwrite it afterwards.
       A longer save timeout keeps this rare; it is not impossible. Every version the copy job (each minute;
       also adminClose, sweep, reveal 'coming') finds is appended to the Sheet as its own row, and mine, the
       board and Core.buildResults take the latest by sentAt over Sheet rows plus the fast store. So the
       newer scores are lost only if the old write lands before any copy has picked up the newer entry.
     - ADMIN_TIMEOUT_MS (30 s): default for professor calls (op admin*); they can wait up to 20 s for the
       lock. adminRevealStep 'coming' passes its own 70 s (it waits ~35 s server-side). */
  var STUDENT_TIMEOUT_MS = 10000;
  var SAVE_TIMEOUT_MS = 20000;
  var ADMIN_TIMEOUT_MS = 30000;
  CLV.STUDENT_TIMEOUT_MS = STUDENT_TIMEOUT_MS;
  CLV.SAVE_TIMEOUT_MS = SAVE_TIMEOUT_MS;
  CLV.ADMIN_TIMEOUT_MS = ADMIN_TIMEOUT_MS;
  function defaultTimeout(op) {
    if (/^admin/.test(op)) return ADMIN_TIMEOUT_MS;
    if (op === 'saveCarafe' || op === 'saveGuess') return SAVE_TIMEOUT_MS;
    return STUDENT_TIMEOUT_MS;
  }

  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function backoff(attempt) { return Math.min(15000, 1000 * Math.pow(2, attempt)) * (0.75 + Math.random() * 0.5); }

  /* call(method, op, data, {tries, timeout, retryOn}) — retries retryable failures with backoff;
     timeout defaults by op: ADMIN_TIMEOUT_MS, SAVE_TIMEOUT_MS or STUDENT_TIMEOUT_MS */
  async function call(method, op, data, opts) {
    opts = opts || {};
    var tries = opts.tries || 3, timeout = opts.timeout || defaultTimeout(op), last;
    for (var i = 0; i < tries; i++) {
      try { return await once(method, op, data, timeout); }
      catch (e) {
        last = e;
        var again = opts.retryOn ? opts.retryOn(e) : e.retryable;
        if (!again || i === tries - 1) throw e;
        await sleep(backoff(i));
      }
    }
    throw last;
  }

  /* fire-and-forget POST for when the page is being left: sendBeacon, else fetch keepalive.
     The answer can't be read; the page re-checks with op=mine on its next start (API.md). */
  function beacon(op, data) {
    var body = JSON.stringify(Object.assign({ op: op }, data || {}));
    if (useMock) {
      if (window.CLV_MOCK) window.CLV_MOCK.callNow(op, data || {});
      return true;
    }
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(cfg.apiUrl, new Blob([body], { type: 'text/plain;charset=utf-8' }))) return true;
    } catch (e) { /* fall through */ }
    try {
      fetch(cfg.apiUrl, { method: 'POST', keepalive: true, credentials: 'omit', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: body });
      return true;
    } catch (e) { return false; }
  }

  CLV.api = {
    get: function (op, data, opts) { return call('GET', op, data, opts); },
    post: function (op, data, opts) { return call('POST', op, data, opts); },
    beacon: beacon
  };

  /* ---------- the save queue (D34, D35, D37) ----------
     One entry per key (a carafe letter, or "guess"). A change is sent DELAY ms after the last change,
     or at once with flush(). One request at a time per key; a change made meanwhile is sent after it.
     Statuses: 'saving' → 'saved', or:
       'refused'  the D37 answer not_open: it didn't reach the server in time (stops);
       'unsaved'  neutral "Not saved yet": a real error (bad_request, not_found, wrong_session, …) stops,
                  or busy/server_error still failing after the quiet retries (keeps retrying);
       'full'     store_full five times, about a minute apart (stops).
     A slow save or a lost network is retried quietly forever and never shown as an error (UX.md step 3).
     Each version of a save carries sentAt (server clock) fixed when it first leaves the phone and reused on
     retries; a newer version always has a larger sentAt (API.md). An ok answer with stale:true counts as saved. */
  var D37_REFUSED = { not_open: 1 };
  var STOP = { wrong_session: 1, bad_request: 1, not_found: 1, forbidden: 1, bad_state: 1, conflict: 1, not_draft: 1, unknown: 1 };
  var SERVER_TROUBLE = { busy: 1, server_error: 1 };   // after QUIET_TRIES failures show "Not saved yet", keep trying
  var QUIET_TRIES = 6, FULL_TRIES = 5;
  var FULL_WAIT = useMock && params.get('fullwait') ? +params.get('fullwait') : 60000;   // ?fullwait=<ms> only in practice mode, for testing

  CLV.createSaver = function (o) {
    var phoneId = o.phoneId, sessionId = o.sessionId, onChange = o.onChange || function () {}, DELAY = o.delay || 1500;
    var items = {};
    var stopped = false;

    function item(key) {
      return items[key] || (items[key] = { key: key, op: '', payload: null, ver: 0, okVer: 0, timer: null, inflight: false, status: 'idle', attempt: 0, full: 0, error: '', sentVer: 0, sentAt: 0 });
    }
    function schedule(it, ms) {
      clearTimeout(it.timer);
      it.timer = setTimeout(function () { it.timer = null; send(it); }, ms);
    }
    /* keepSentAt: re-sending a save that already left the phone (e.g. after a reload) keeps its first sentAt */
    function queue(key, op, payload, delay, keepSentAt) {
      var it = item(key);
      it.op = op; it.payload = payload; it.ver++;
      if (keepSentAt && keepSentAt >= it.sentAt) { it.sentAt = keepSentAt; it.sentVer = it.ver; }
      it.status = 'saving'; it.error = ''; it.attempt = 0; it.full = 0;
      if (!it.inflight) schedule(it, delay == null ? DELAY : delay);
      onChange(key, it.status);
    }
    /* sentAt for the current version: set on its first send, reused on retries, always increasing */
    function stamp(it) {
      if (it.sentVer !== it.ver) { it.sentAt = Math.max(Math.round(CLV.now()), it.sentAt + 1); it.sentVer = it.ver; }
      return it.sentAt;
    }
    function bodyOf(it) { return Object.assign({ phoneId: phoneId, sessionId: sessionId }, it.payload, { sentAt: stamp(it) }); }
    async function send(it) {
      if (stopped || it.inflight || it.ver === it.okVer) return;
      clearTimeout(it.timer); it.timer = null;
      it.inflight = true;
      var ver = it.ver;
      var body = bodyOf(it);
      onChange(it.key, 'saving');
      try {
        await once('POST', it.op, body, SAVE_TIMEOUT_MS);
        it.inflight = false; it.attempt = 0; it.full = 0; it.error = '';
        it.okVer = Math.max(it.okVer, ver);
        if (it.ver !== it.okVer) { send(it); return; }
        it.status = 'saved';
        onChange(it.key, it.status);
      } catch (e) {
        it.inflight = false;
        if (it.ver !== ver && (D37_REFUSED[e.code] || STOP[e.code])) { send(it); return; }   // a newer change waits; try it too
        it.error = e.code;
        if (D37_REFUSED[e.code]) { it.status = 'refused'; onChange(it.key, it.status); return; }
        if (STOP[e.code]) { it.status = 'unsaved'; onChange(it.key, it.status); return; }
        if (e.code === 'store_full') {
          if (++it.full >= FULL_TRIES) { it.status = 'full'; onChange(it.key, it.status); return; }
          schedule(it, FULL_WAIT);
          return;
        }
        it.attempt++;
        if (SERVER_TROUBLE[e.code] && it.attempt >= QUIET_TRIES && it.status !== 'unsaved') { it.status = 'unsaved'; onChange(it.key, it.status); }
        schedule(it, backoff(Math.min(it.attempt, 6)));  // slow or network trouble: keep retrying quietly
      }
    }
    function flush(key) {
      var it = items[key];
      if (it && it.ver !== it.okVer && !it.inflight && (it.status === 'saving' || it.status === 'unsaved' && SERVER_TROUBLE[it.error])) send(it);
    }
    function flushAll() { Object.keys(items).forEach(flush); }
    /* the page is being hidden or left: send everything not confirmed yet in a way that survives the page */
    function beaconAll() {
      Object.keys(items).forEach(function (k) {
        var it = items[k];
        if (it.ver === it.okVer || (it.status !== 'saving' && !(it.status === 'unsaved' && SERVER_TROUBLE[it.error]))) return;
        clearTimeout(it.timer); it.timer = null;
        beacon(it.op, bodyOf(it));
        if (!it.inflight) schedule(it, 2000);           // when we come back, confirm it with a normal save
      });
    }
    function pending() {
      return Object.keys(items).filter(function (k) { return items[k].status === 'saving'; });
    }
    function refused() {
      return Object.keys(items).filter(function (k) { return items[k].status === 'refused'; });
    }
    function withStatus(st) { return Object.keys(items).filter(function (k) { return items[k].status === st; }); }
    function status(key) { return items[key] ? items[key].status : 'idle'; }
    /* sentAt values survive a reload so a re-send never goes backwards */
    /* sentAt of the latest version if it has already left the phone, else 0 (the page keeps it across reloads) */
    /* the largest sentAt this phone ever used for a key (kept by the page across reloads), so a newer save never goes backwards */
    function seed(key, sentAt) { var it = item(key); it.sentAt = Math.max(it.sentAt, sentAt || 0); }
    function sentAtOf(key) { var it = items[key]; return it && it.sentVer === it.ver ? it.sentAt : 0; }
    function stop() { stopped = true; Object.keys(items).forEach(function (k) { clearTimeout(items[k].timer); }); }
    return { seed: seed, sentAtOf: sentAtOf, maxSentAt: function (k) { return items[k] ? items[k].sentAt : 0; }, queue: queue, flush: flush, flushAll: flushAll, beaconAll: beaconAll, pending: pending, refused: refused, withStatus: withStatus, status: status, stop: stop, sessionId: sessionId };
  };

  /* ---------- small helpers shared by both pages ---------- */
  CLV.esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  };
  CLV.fmt = function (x) { return x == null ? '–' : Number(x).toFixed(2); };
  CLV.sectionName = function (sec) {
    if (!sec) return '';
    var n = String(sec.number == null ? '' : sec.number).trim(), note = String(sec.note || '').trim();
    return 'Section ' + (n || '?') + (note ? ' · ' + note : '');
  };
  /* a pour-over carafe with the letter on the coffee (from the prototype) */
  CLV.caf = function (l, cls) {
    l = l || '';
    return '<svg class="caf ' + (cls || '') + '" viewBox="0 0 100 130" aria-hidden="true"><path d="M28 6h44l-12 46 26 60q4 12-8 12H22q-12 0-8-12l26-60z" fill="var(--glass)" stroke="var(--glassline)" stroke-width="3" stroke-linejoin="round"/><path d="M29.6 76h40.8L86 112q4 12-8 12H22q-12 0-8-12z" fill="var(--roast)"/><path d="M36 38h28l-3 18H39z" fill="#9c6b3c"/>' +
      (l ? '<text x="50" y="112" text-anchor="middle" font-size="' + (l.length > 2 ? 16 : l.length > 1 ? 20 : 28) + '" font-weight="800" fill="#fff" font-family="system-ui,sans-serif">' + CLV.esc(l) + '</text>' : '') + '</svg>';
  };
  CLV.store = {
    get: function (k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };
})();
