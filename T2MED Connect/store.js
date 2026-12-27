// T2MED Connect - storage layer
// Works in two modes:
// 1. Supabase mode: when config.js has a Supabase address and key. Data is shared by the whole team.
// 2. Demo mode: when config.js is empty. Data is kept only in this browser, for trying the system.
// The app talks to this file only, through a small set of functions (collection, doc, onSnapshot, set, update, delete).
(function () {
  "use strict";

  const cfg = window.T2C_CONFIG || {};
  const useSupabase = !!(cfg.supabaseUrl && cfg.supabaseKey && window.supabase);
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

  // ---------- writes ----------
  async function write(col, id, data) {
    colMap(col).set(id, freeze(data));
    notify(col, true);
    if (!useSupabase) { localSave(); return; }
    const { error } = await client.from(TABLE).upsert({ collection: col, id, data, updated_at: new Date().toISOString() });
    if (error) throw toErr(error);
  }
  async function remove(col, id) {
    colMap(col).delete(id);
    notify(col, true);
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
    if (useSupabase) {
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
    mode: useSupabase ? "supabase" : "demo",
    db,
    async init() {
      if (useSupabase) {
        client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true } });
        const { data } = await client.auth.getSession();
        return !!data.session;
      }
      return true;
    },
    async signIn(code) {
      if (!useSupabase) return { ok: true };
      const { error } = await client.auth.signInWithPassword({ email: cfg.teamEmail, password: code });
      return error ? { ok: false, message: error.message } : { ok: true };
    },
    async signOut() { if (useSupabase) await client.auth.signOut(); },
    // ask the AI assistant through the Supabase function (only in Supabase mode)
    aiAvailable: useSupabase,
    async ai(body, signal) {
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
