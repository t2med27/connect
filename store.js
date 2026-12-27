// T2MED Connect - storage layer
// Works in three modes:
// 1. Google Sheets mode: when config.js has a sheetsUrl. Data is kept in a Google Sheet in the owner's Drive.
// 2. Supabase mode: when config.js has a Supabase address and key. Data is shared by the whole team.
// 3. Demo mode: when config.js is empty. Data is kept only in this browser, for trying the system.
// The app talks to this file only, through a small set of functions (collection, doc, onSnapshot, set, update, delete).
(function () {
  "use strict";

  const cfg = window.T2C_CONFIG || {};
  const useSheets = !!cfg.sheetsUrl;                                                   // Google Sheet server address is set
  const useSupabase = !useSheets && !!(cfg.supabaseUrl && cfg.supabaseKey && window.supabase);
  const shared = useSheets || useSupabase;                                             // true when data is shared by the team
  const CODE_KEY = "t2c_code";                                                         // where the team code is remembered in this browser
  const TABLE = "records";
  const LOCAL_KEY = "t2c_demo_db";

  // cache: collection name -> Map(id -> data)
  const cache = new Map();
  // listeners: collection name -> Set of functions
  const colListeners = new Map();
  let client = null;
  let ready = false;

  const colMap = name => { if (!cache.has(name)) cache.set(name, new Map()); return cache.get(name); };
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const freeze = o => Object.freeze({ ...o });

  // ---------- notify listeners ----------
  function notify(col, pending) {
    const set = colListeners.get(col);
    if (!set) return;
    for (const fn of set) fn(pending);
  }
  function notifyAll() { for (const col of colListeners.keys()) notify(col, false); }

  // ---------- local demo storage ----------
  function localLoad() {
    try {
      const raw = JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}");
      for (const [col, docs] of Object.entries(raw)) {
        const m = colMap(col);
        for (const [id, data] of Object.entries(docs)) m.set(id, freeze(data));
      }
    } catch (e) { /* empty or broken storage: start clean */ }
  }
  function localSave() {
    const out = {};
    for (const [col, m] of cache) { out[col] = {}; for (const [id, d] of m) out[col][id] = d; }
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify(out)); } catch (e) { /* storage full or blocked */ }
  }

  // ---------- Supabase ----------
  function toErr(e) {
    const status = e && (e.status || e.code);
    if (status === 401 || status === 403 || status === "42501" || status === "PGRST301") return { code: "invalid_argument", message: "no permission" };
    return { code: "unavailable", message: (e && e.message) || "error" };
  }
  async function loadAll() {
    let from = 0;
    const page = 1000;
    for (;;) {
      const { data, error } = await client.from(TABLE).select("collection,id,data").range(from, from + page - 1);
      if (error) throw toErr(error);
      for (const r of data) colMap(r.collection).set(r.id, freeze(r.data || {}));
      if (data.length < page) break;
      from += page;
    }
  }
  function subscribeRealtime() {
    client.channel("records-changes")
      .on("postgres_changes", { event: "*", schema: "public", table: TABLE }, payload => {
        const row = payload.new && payload.new.collection ? payload.new : payload.old;
        if (!row || !row.collection) return;
        const m = colMap(row.collection);
        if (payload.eventType === "DELETE") m.delete(row.id);
        else m.set(row.id, freeze(payload.new.data || {}));
        notify(row.collection, false);
      })
      .subscribe();
    // safety net: reload everything every 60 seconds in case a live message was missed
    setInterval(async () => {
      try {
        for (const m of cache.values()) m.clear();  // empty the local copy
        await loadAll();                           // read everything again from Supabase
        notifyAll();                               // redraw the screens
      } catch (e) { /* offline: try again next time */ }
    }, 60000);
  }

  // ---------- Google Sheets ----------
  let sheetsTs = 0;                                   // server time of the last changes we received
  async function sheets(body, signal) {
    const code = (() => { try { return localStorage.getItem(CODE_KEY) || ""; } catch (e) { return ""; } })();
    let res;
    try {
      // text/plain keeps this a simple request, so the browser sends it straight to Google
      res = await fetch(cfg.sheetsUrl, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ code, ...body }), signal, redirect: "follow" });
    } catch (e) {
      if (e && e.name === "AbortError") throw { code: "cancelled" };
      throw { code: "unavailable", message: "network" };
    }
    let out = {};
    try { out = await res.json(); } catch (e) { throw { code: "unavailable", message: "bad answer" }; }
    if (out.error === "unauthorized") throw { code: "invalid_argument", message: "unauthorized" };
    if (out.error) throw { code: out.error, message: out.error };
    return out;
  }
  function applyRows(rows) {
    const touched = new Set();
    for (const r of rows || []) {
      const m = colMap(r.c);
      if (r.del) m.delete(r.i); else m.set(r.i, freeze(r.d || {}));
      touched.add(r.c);
    }
    for (const c of touched) notify(c, false);       // redraw only what changed
  }
  async function sheetsLoad() {
    const out = await sheets({ a: "all" });
    for (const m of cache.values()) m.clear();
    applyRows(out.rows);
    sheetsTs = out.now || Date.now();
  }
  async function sheetsPoll() {
    try {
      const out = await sheets({ a: "since", ts: sheetsTs - 3000 });   // a few seconds of overlap, so nothing is missed
      applyRows(out.rows);
      sheetsTs = out.now || sheetsTs;
    } catch (e) { /* offline for a moment: try again next time */ }
  }
  function sheetsLoop() {
    let busy = false;
    const tick = async () => { if (busy) return; busy = true; await sheetsPoll(); busy = false; };
    setInterval(() => { if (!document.hidden) tick(); }, 8000);       // every 8 seconds while the page is on screen
    setInterval(() => { if (document.hidden) tick(); }, 60000);       // once a minute in a background tab
    addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
    setInterval(async () => { try { await sheetsLoad(); notifyAll(); } catch (e) {} }, 600000);   // full reload every 10 minutes
  }

  // ---------- writes ----------
  async function write(col, id, data) {
    colMap(col).set(id, freeze(data));
    notify(col, true);
    if (useSheets) { await sheets({ a: "put", col, id, data }); return; }
    if (!useSupabase) { localSave(); return; }
    const { error } = await client.from(TABLE).upsert({ collection: col, id, data, updated_at: new Date().toISOString() });
    if (error) throw toErr(error);
  }
  async function remove(col, id) {
    colMap(col).delete(id);
    notify(col, true);
    if (useSheets) { await sheets({ a: "del", col, id }); return; }
    if (!useSupabase) { localSave(); return; }
    const { error } = await client.from(TABLE).delete().eq("collection", col).eq("id", id);
    if (error) throw toErr(error);
  }

  // ---------- snapshots in the shape the app expects ----------
  const snapDoc = (id, data, pending) => ({ id, exists: !!data, data: () => data, metadata: { hasPendingWrites: !!pending, fromCache: false } });

  function makeQuery(col, opts) {
    return {
      orderBy(field, dir) { return makeQuery(col, { ...opts, field, dir: dir || "asc" }); },
      limit(n) { return makeQuery(col, { ...opts, limit: n }); },
      onSnapshot(next, onErr) {
        let prev = new Map();
        const fn = pending => {
          let list = [...colMap(col)].map(([id, d]) => ({ id, d }));
          if (opts.field) {
            const f = opts.field, s = opts.dir === "desc" ? -1 : 1;
            list.sort((a, b) => ((a.d[f] ?? 0) > (b.d[f] ?? 0) ? 1 : (a.d[f] ?? 0) < (b.d[f] ?? 0) ? -1 : 0) * s);
          }
          if (opts.limit) list = list.slice(0, opts.limit);
          const now = new Map(list.map(x => [x.id, x.d]));
          const changes = [];
          for (const [id, d] of now) {
            if (!prev.has(id)) changes.push({ type: "added", doc: snapDoc(id, d, pending) });
            else if (prev.get(id) !== d) changes.push({ type: "modified", doc: snapDoc(id, d, pending) });
          }
          for (const [id, d] of prev) if (!now.has(id)) changes.push({ type: "removed", doc: snapDoc(id, d, pending) });
          prev = now;
          next({ docs: list.map(x => snapDoc(x.id, x.d, pending)), size: list.length, empty: !list.length, docChanges: () => changes, metadata: { fromCache: !ready, hasPendingWrites: !!pending } });
        };
        if (!colListeners.has(col)) colListeners.set(col, new Set());
        colListeners.get(col).add(fn);
        if (ready) setTimeout(() => fn(false), 0);
        return () => colListeners.get(col).delete(fn);
      }
    };
  }

  function docRef(col, id) {
    return {
      id,
      path: col + "/" + id,
      async get() { const d = colMap(col).get(id); return snapDoc(id, d, false); },
      set(data) { return write(col, id, { ...data }); },
      update(data) { const old = colMap(col).get(id); if (!old) return Promise.reject({ code: "invalid_argument", message: "missing" }); return write(col, id, { ...old, ...data }); },
      delete() { return remove(col, id); },
      onSnapshot(next) {
        const fn = pending => { const d = colMap(col).get(id); next(snapDoc(id, d, pending)); };
        if (!colListeners.has(col)) colListeners.set(col, new Set());
        colListeners.get(col).add(fn);
        if (ready) setTimeout(() => fn(false), 0);
        return () => colListeners.get(col).delete(fn);
      }
    };
  }

  const db = {
    collection(col) {
      const q = makeQuery(col, {});
      return { ...q, path: col, doc: id => docRef(col, id || newId()), add: async data => { const r = docRef(col, newId()); await r.set(data); return r; } };
    },
    doc(path) { const i = path.lastIndexOf("/"); return docRef(path.slice(0, i), path.slice(i + 1)); }
  };

  // ---------- sign in and start ----------
  async function start() {
    if (useSheets) {
      await sheetsLoad();
      sheetsLoop();
    } else if (useSupabase) {
      await loadAll();
      subscribeRealtime();
    } else {
      localLoad();
      // keep several open tabs of the demo in step
      addEventListener("storage", e => { if (e.key === LOCAL_KEY) { for (const m of cache.values()) m.clear(); localLoad(); notifyAll(); } });
    }
    ready = true;
    notifyAll();
  }

  window.T2C_STORE = {
    mode: useSheets ? "sheets" : useSupabase ? "supabase" : "demo",
    db,
    async init() {
      if (useSheets) { try { return !!localStorage.getItem(CODE_KEY); } catch (e) { return false; } }
      if (useSupabase) {
        client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true } });
        const { data } = await client.auth.getSession();
        return !!data.session;
      }
      return true;
    },
    async signIn(code) {
      if (useSheets) {
        try { localStorage.setItem(CODE_KEY, code || ""); } catch (e) {}
        try { await sheets({ a: "ping" }); return { ok: true }; }
        catch (e) {
          try { localStorage.removeItem(CODE_KEY); } catch (x) {}
          return { ok: false, reason: e.message === "unauthorized" ? "code" : "network", message: e.message };
        }
      }
      if (!useSupabase) return { ok: true };
      const { error } = await client.auth.signInWithPassword({ email: cfg.teamEmail, password: code });
      return error ? { ok: false, message: error.message } : { ok: true };
    },
    async signOut() {
      if (useSheets) { try { localStorage.removeItem(CODE_KEY); } catch (e) {} return; }
      if (useSupabase) await client.auth.signOut();
    },
    // move what this person entered in demo mode (in this browser) into the shared storage, once
    async migrateDemo(name) {
      if (!shared || !name) return 0;
      let raw = {};
      try { if (localStorage.getItem("t2c_migrated")) return 0; raw = JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}"); } catch (e) { return 0; }
      let n = 0;
      for (const col of ["orgs", "contacts", "outreach", "notes", "activity"]) {
        for (const [id, d] of Object.entries(raw[col] || {})) {
          if (colMap(col).has(id)) continue;                          // already there
          if ((d.createdBy || d.by) !== name) continue;               // only what this person entered
          if (String(id).startsWith("seed-")) continue;               // records from seed.json come again by themselves
          try { await write(col, id, d); n++; } catch (e) { /* skip one that fails */ }
        }
      }
      try { localStorage.setItem("t2c_migrated", "1"); } catch (e) {}
      return n;
    },
    // ask the AI assistant through the Supabase function (only in Supabase mode)
    aiAvailable: shared,
    async ai(body, signal) {
      if (useSheets) {
        let out;
        try { out = await sheets({ a: "ai", body }, signal); }
        catch (e) {
          if (e.code === "cancelled") throw e;
          if (e.message === "unauthorized") throw { code: "session_expired" };
          if (e.code === "rate_limited" || e.code === "no_key") throw { code: e.code };
          throw { code: "upstream_error" };
        }
        if (out.text) return out.text;
        throw { code: "upstream_error" };
      }
      if (!useSupabase) throw { code: "not_available" };
      const { data } = await client.auth.getSession();                      // the signed-in team session
      const token = data.session && data.session.access_token;
      if (!token) throw { code: "session_expired" };
      let res;
      try {
        res = await fetch(cfg.supabaseUrl.replace(/\/$/, "") + "/functions/v1/assistant", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, apikey: cfg.supabaseKey },
          body: JSON.stringify(body),
          signal
        });
      } catch (e) {
        if (e && e.name === "AbortError") throw { code: "cancelled" };     // the user pressed stop
        throw { code: "upstream_error" };                                   // no internet or function missing
      }
      let out = {};
      try { out = await res.json(); } catch (e) { /* not JSON */ }
      if (res.ok && out.text) return out.text;                              // the answer text
      if (res.status === 404) throw { code: "no_function" };                // the function was not set up
      if (res.status === 401) throw { code: "session_expired" };
      if (out.error === "rate_limited") throw { code: "rate_limited" };
      if (out.error === "no_key") throw { code: "no_key" };
      throw { code: "upstream_error" };
    },
    start
  };
})();
