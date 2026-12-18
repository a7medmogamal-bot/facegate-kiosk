/* FaceGate — the Firebase layer
   ------------------------------------------------------------------
   The teacher's data lives on the device first: the store the whole admin
   already uses is synchronous, and every screen reads it without waiting for a
   network. This file adds a mirror of that store in Firestore, so two devices
   see the same account, and keeps the app working when the network does not.

   Nothing else in the app changes: attach() hooks the one function every write
   already goes through (_save), so there is no list of mutations to keep in
   step, and a write the local store accepted is never lost because an upload
   failed.

   One document per row, because a teacher with two hundred students and a year
   of attendance is several megabytes and a Firestore document holds one:
     accounts/{accountId}/students/{studentId}
     accounts/{accountId}/attendance/{rowId}   and the same for payments,
     alerts, groups, sessions, contacts.

   With no projectId in config.js, attach() reports 'off' and the app runs
   exactly as it does today, on the device.
*/
(function () {
  'use strict';

  var COLLECTIONS = ['students', 'groups', 'sessions', 'attendance', 'payments', 'exams', 'marks', 'alerts', 'contacts'];

  /* The collections the cloud owns outright: a local copy of one of these is
     never the truth, and a row the cloud does not have is a row that was
     deleted. Everything not listed here is a record and keeps its offline
     protection. */
  var CLOUD_OWNS = { students: 1, groups: 1 };

  /* ---------------- Firestore's typed values ---------------- */

  function enc(v) {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'string') return { stringValue: v };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') {
      return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    }
    if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
    if (typeof v === 'object') {
      var fields = {};
      Object.keys(v).forEach(function (k) { fields[k] = enc(v[k]); });
      return { mapValue: { fields: fields } };
    }
    return { stringValue: String(v) };
  }

  function dec(v) {
    if (!v || typeof v !== 'object') return null;
    if ('nullValue' in v) return null;
    if ('stringValue' in v) return v.stringValue;
    if ('booleanValue' in v) return v.booleanValue;
    if ('integerValue' in v) return Number(v.integerValue);
    if ('doubleValue' in v) return Number(v.doubleValue);
    if ('timestampValue' in v) return v.timestampValue;
    if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(dec);
    if ('mapValue' in v) {
      var out = {};
      var f = (v.mapValue && v.mapValue.fields) || {};
      Object.keys(f).forEach(function (k) { out[k] = dec(f[k]); });
      return out;
    }
    return null;
  }

  /* Firestore refuses an array inside an array, and a student carries five
     descriptors of 512 numbers each. They travel as base64 of the raw float
     bytes: 2.7 KB per descriptor instead of about 10 KB of JSON, and no nested
     array anywhere. The app's own shape is unchanged: pack on the way out,
     unpack on the way in. */
  function packVec(arr) {
    if (!Array.isArray(arr)) return arr;
    try {
      var f = new Float32Array(arr);
      var bytes = new Uint8Array(f.buffer);
      var bin = '';
      for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    } catch (e) { return arr; }
  }

  function unpackVec(v) {
    if (typeof v !== 'string') return v;
    try {
      var bin = atob(v);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return Array.from(new Float32Array(bytes.buffer));
    } catch (e) { return v; }
  }

  function packRow(row) {
    if (!row || typeof row !== 'object') return row;
    var o = {};
    Object.keys(row).forEach(function (k) { o[k] = row[k]; });
    if (Array.isArray(o.descriptors)) o.descriptors = o.descriptors.map(packVec);
    if (Array.isArray(o.descriptor)) o.descriptor = packVec(o.descriptor);
    return o;
  }

  function unpackRow(row) {
    if (!row || typeof row !== 'object') return row;
    var o = {};
    Object.keys(row).forEach(function (k) { o[k] = row[k]; });
    if (Array.isArray(o.descriptors)) o.descriptors = o.descriptors.map(unpackVec);
    if (typeof o.descriptor === 'string') o.descriptor = unpackVec(o.descriptor);
    return o;
  }

  function fieldsToObj(doc) {
    var out = {};
    var f = (doc && doc.fields) || {};
    Object.keys(f).forEach(function (k) { out[k] = dec(f[k]); });
    return out;
  }

  function objToDoc(obj) {
    var fields = {};
    Object.keys(obj).forEach(function (k) { if (obj[k] !== undefined) fields[k] = enc(obj[k]); });
    return { fields: fields };
  }

  /* ---------------- the REST client ---------------- */

  function Firestore(cfg) {
    this.cfg = cfg;
    this.base = (cfg.endpoint || 'https://firestore.googleapis.com/v1') +
      '/projects/' + encodeURIComponent(cfg.projectId) +
      '/databases/(default)/documents';
  }

  Firestore.prototype = {
    _q: function () {
      // An ID token is what Firestore wants. The API key alone only works with
      // rules that let anyone in, which is not a thing to recommend, so it is
      // used only when there is no token at all.
      return this.cfg.idToken ? '' : ('?key=' + encodeURIComponent(this.cfg.apiKey || ''));
    },
    _headers: function () {
      var h = { 'Content-Type': 'application/json' };
      if (this.cfg.idToken) h.Authorization = 'Bearer ' + this.cfg.idToken;
      return h;
    },
    list: function (path) {
      var self = this;
      var rows = [];
      function page(token) {
        var url = self.base + '/' + path + self._q() + (token ? '&pageToken=' + encodeURIComponent(token) : '');
        return fetch(url, { headers: self._headers() }).then(function (r) {
          if (r.status === 404) return { documents: [] };
          if (!r.ok) throw new Error('firestore list ' + path + ' ' + r.status);
          return r.json();
        }).then(function (j) {
          (j.documents || []).forEach(function (d) { rows.push(unpackRow(fieldsToObj(d))); });
          if (j.nextPageToken) return page(j.nextPageToken);
          return rows;
        });
      }
      return page(null);
    },
    /* The engine's measurement records live in one top-level collection, each
       document carrying the uid that wrote it, because the rule that keeps one
       teacher's numbers out of another's reads the document. So the list has to
       be a query filtered on uid: a bare collection list is refused by rules
       that depend on a field. */
    runQuery: function (body) {
      return fetch(this.base + ':runQuery' + this._q(), {
        method: 'POST', headers: this._headers(), body: JSON.stringify(body)
      }).then(function (r) {
        if (!r.ok) return r.text().then(function (t) { throw new Error('firestore query ' + r.status + ' ' + t.slice(0, 160)); });
        return r.json();
      }).then(function (rows) {
        return (rows || []).filter(function (x) { return x && x.document; }).map(function (x) {
          var o = unpackRow(fieldsToObj(x.document));
          o.id = String(x.document.name || '').split('/').pop();
          return o;
        });
      });
    },
    put: function (path, obj) {
      return fetch(this.base + '/' + path + this._q(), {
        method: 'PATCH', headers: this._headers(), body: JSON.stringify(objToDoc(obj))
      }).then(function (r) {
        if (!r.ok) {
          return r.text().then(function (t) {
            throw new Error('firestore put ' + path + ' ' + r.status + ' ' + t.slice(0, 160));
          });
        }
        return true;
      });
    },
    del: function (path) {
      return fetch(this.base + '/' + path + this._q(), { method: 'DELETE', headers: this._headers() })
        .then(function (r) {
          if (!r.ok && r.status !== 404) throw new Error('firestore delete ' + path + ' ' + r.status);
          return true;
        });
    }
  };

  /* ---------------- the mirror ---------------- */

  function rowId(coll, row, i) {
    return String(row.id || row.key || (coll + '_' + i));
  }

  function index(db) {
    var out = {};
    COLLECTIONS.forEach(function (coll) {
      var m = {};
      (db[coll] || []).forEach(function (row, i) { m[rowId(coll, row, i)] = row; });
      out[coll] = m;
    });
    return out;
  }

  function attach(store, opts) {
    opts = opts || {};
    var cfg = {
      /* The path is accounts/{uid}: the signed-in user's Firebase UID and
         nothing else. It is the only thing separating one teacher's two
         hundred students from another's, so it is never a configured name and
         never the email address. Firestore rules must refuse any other uid. */
      uid: (opts.uid || '').trim(),
      projectId: (opts.projectId || '').trim(),
      apiKey: (opts.apiKey || '').trim(),
      idToken: opts.idToken || '',
      endpoint: opts.endpoint || ''
    };
    var state = { mode: (cfg.projectId && cfg.uid) ? 'idle' : 'off', lastPush: null, lastPull: null, error: null, pending: 0 };
    if (!cfg.projectId || !cfg.uid) {
      return {
        state: state,
        start: function () { return Promise.resolve('off'); },
        diagnostics: { list: function () { return Promise.resolve([]); }, remove: function () { return Promise.resolve(false); } },
        push: function () { return Promise.resolve(false); },
        pull: function () { return Promise.resolve(null); },
        destroy: function () {}
      };
    }

    var fs = new Firestore(cfg);
    var root = 'accounts/' + encodeURIComponent(cfg.uid);
    /* Nothing is known to be on the server yet: the first push sends what the
       device has, and a pull that finds rows replaces it. Starting from
       index(store.db) would mean a fresh account uploaded nothing until the
       teacher happened to change something. */
    var pushed = {};
    var timer = null, busy = false, again = false;

    function snapshot() { return index(store.db); }

    function push() {
      if (busy) { again = true; return Promise.resolve(false); }
      busy = true;
      var next = snapshot();
      var jobs = [];
      COLLECTIONS.forEach(function (coll) {
        var before = pushed[coll] || {};
        var after = next[coll] || {};
        Object.keys(after).forEach(function (id) {
          if (JSON.stringify(after[id]) !== JSON.stringify(before[id])) {
            jobs.push(fs.put(root + '/' + coll + '/' + encodeURIComponent(id), packRow(after[id])));
          }
        });
        Object.keys(before).forEach(function (id) {
          if (!after[id]) jobs.push(fs.del(root + '/' + coll + '/' + encodeURIComponent(id)));
        });
      });
      state.pending = jobs.length;
      if (!jobs.length) { busy = false; return Promise.resolve(true); }
      return Promise.all(jobs).then(function () {
        pushed = next;
        state.mode = 'synced';
        state.lastPush = Date.now();
        state.error = null;
        state.pending = 0;
        busy = false;
        if (again) { again = false; return push(); }
        return true;
      }).catch(function (e) {
        // the local write stands; the next tick tries the same rows again
        state.mode = 'error';
        state.error = String((e && e.message) || e);
        state.pending = 0;
        busy = false;
        throw e;
      });
    }

    function soon() {
      if (state.mode === 'synced') state.mode = 'pending';
      if (timer) return;
      timer = setTimeout(function () {
        timer = null;
        push().catch(function () {});
      }, opts.debounceMs || 900);
    }

    function pull() {
      var paths = COLLECTIONS.map(function (coll) { return root + '/' + coll; });
      return Promise.all(paths.map(function (p) { return fs.list(p); })).then(function (lists) {
        var db = {};
        COLLECTIONS.forEach(function (coll, i) { db[coll] = lists[i]; });
        state.lastPull = Date.now();
        return db;
      });
    }

    /* Which of two copies of the same row is newer. Every row the store saves
       carries updatedAt; older rows fall back to their own timestamps. */
    function rowTime(row) {
      return Number(row && (row.updatedAt || row.at || row.createdAt || 0)) || 0;
    }

    /* A pull must never drop a row this device made and the cloud has not seen:
       that row is a lesson the teacher already took. Rows only here are kept and
       go up with the push that follows; a row in both keeps the newer copy.

       The exception is a row the server HAD and no longer has. That row was
       deleted on another device, and keeping it here does two wrong things: it
       pushes the deleted row straight back up, and on the kiosk it leaves a
       deleted student in the roster to be recognised at the door. wasOnServer
       is what the server held at the last pull or push, which is exactly the
       difference between "this device made it" and "somebody deleted it". */
    function mergeCollection(coll, localRows, remoteRows, wasOnServer) {
      var out = remoteRows.slice();
      var pos = {};
      remoteRows.forEach(function (row, i) { pos[rowId(coll, row, i)] = i; });
      var stats = { localOnly: 0, keptLocal: 0, tookRemote: 0, dropped: 0 };
      localRows.forEach(function (row, i) {
        var id = rowId(coll, row, i);
        if (pos[id] === undefined) {
          if (wasOnServer && wasOnServer[id]) { stats.dropped++; return; }
          out.push(row); stats.localOnly++; return;
        }
        if (rowTime(row) > rowTime(out[pos[id]])) { out[pos[id]] = row; stats.keptLocal++; }
        else stats.tookRemote++;
      });
      return { rows: out, stats: stats };
    }

    /* First run on a new device, and every load after it: pull, merge, push what
       the cloud lacks. The device's rows are never thrown away to make room for
       the cloud's. */
    function start(onHydrate) {
      return reconcile(onHydrate);
    }

    /* One reconcile: pull, take what the cloud has, keep what only this device
       made, drop what the cloud deleted, push what the cloud lacks. Called on
       load, and again on a timer and whenever the page comes back to the
       front, because a kiosk stands there for hours and the roster it holds
       must be the roster that exists. */
    function reconcile(onHydrate) {
      return pull().then(function (remote) {
        var remoteCount = 0;
        COLLECTIONS.forEach(function (coll) { remoteCount += (remote[coll] || []).length; });
        var knew = Object.keys(pushed).some(function (c) { return Object.keys(pushed[c] || {}).length; });

        /* Nothing anywhere: a brand-new account on a device that has never
           written to the cloud. Only then is the device the truth. If the device
           holds a roster the cloud does not have, that roster is a deleted one
           and it is about to be wiped, not uploaded. */
        if (!remoteCount && !knew && !store.db.students.length && !store.db.groups.length) {
          return push().then(function () {
            if (typeof onHydrate === 'function') onHydrate(store.db);
            return 'pushed';
          });
        }

        var merged = {};
        var total = { localOnly: 0, keptLocal: 0, tookRemote: 0, dropped: 0 };
        COLLECTIONS.forEach(function (coll) {
          /* Two classes of data, two rules.

             The roster - students and groups - belongs to the cloud and only to
             the cloud. A student the cloud does not have is a student somebody
             deleted, and a device that keeps him keeps recognising him at the
             door; that is the one failure that cannot be allowed, so local-only
             students and groups are dropped, never kept and never pushed back.

             Everything else is a record of something that happened: a mark, a
             payment, an alert, a session, a contact. A mark taken while the
             signal was down is real, so records keep their local-only rows and
             push them up. */
          if (CLOUD_OWNS[coll]) {
            merged[coll] = (remote[coll] || []).slice();
            total.tookRemote += merged[coll].length;
            return;
          }
          var r = mergeCollection(coll, store.db[coll] || [], remote[coll] || [], pushed[coll] || {});
          merged[coll] = r.rows;
          total.localOnly += r.stats.localOnly;
          total.keptLocal += r.stats.keptLocal;
          total.tookRemote += r.stats.tookRemote;
          total.dropped += r.stats.dropped;
        });
        COLLECTIONS.forEach(function (coll) { store.db[coll] = merged[coll]; });
        /* written down on the device too, so the next boot with no network opens
           on the merged roster instead of an empty page. quiet: this is adopting
           other devices' rows, not editing them, so nothing is re-stamped. */
        try { store._save({ quiet: true }); } catch (e) {}

        /* what the server held, so the push that follows sends exactly what it
           lacks: the local-only rows and the rows this device edited later */
        pushed = {};
        COLLECTIONS.forEach(function (coll) {
          var m = {};
          (remote[coll] || []).forEach(function (row, i) { m[rowId(coll, row, i)] = row; });
          pushed[coll] = m;
        });

        state.merge = total;
        state.mode = 'pending';
        return push().then(function () {
          state.lastPull = Date.now();
          if (typeof onHydrate === 'function') onHydrate(store.db);
          return 'merged';
        }).catch(function (e) {
          /* the merged rows are safe on the device; the next write retries */
          state.mode = 'error';
          state.error = String((e && e.message) || e);
          if (typeof onHydrate === 'function') onHydrate(store.db);
          return 'merged-offline';
        });
      }).catch(function (e) {
        state.mode = 'error';
        state.error = String((e && e.message) || e);
        return 'offline';
      });
    }

    /* A row that failed to upload is retried on its own, every twenty seconds,
       until it lands. Without this a stranger filed while the signal blinked
       stays on the phone until somebody happens to write something else, which
       on a quiet evening is never. */
    var retry = setInterval(function () {
      if (state.mode === 'error' && !busy) push().catch(function () {});
    }, 20000);

    // every write in the store goes through _save: one hook, nothing to forget
    var origSave = store._save;
    store._save = function () {
      var r = origSave.apply(store, arguments);
      soon();
      return r;
    };

    /* ---- what the dashboard watches while it is open ----
       A kiosk files an attendance row the moment a student is recognised and a
       stranger alert the moment a face is unknown. The dashboard cannot wait
       for a reload to show either, so it asks for exactly those two
       collections, only what today can hold, on a short timer. Everything else
       still travels on the full reconcile: this is a watch, not a second sync.

       It is a query, not a list, because the rules that keep one account's
       rows out of another's read the document's fields. */
    function ymd(d) {
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
        '-' + String(d.getDate()).padStart(2, '0');
    }

    /* RunQuery needs a parent, and it is the whole point: without one the query
       is asked of the database root, so `alerts` means a top-level collection
       called alerts instead of accounts/{uid}/alerts. That mistake returns an
       empty list with no error at all, which is exactly how a stranger can be
       filed and never arrive. The parent is the account document itself. */
    var rootDoc = 'projects/' + cfg.projectId + '/databases/(default)/documents/accounts/' +
      encodeURIComponent(cfg.uid);

    function live(onRows) {
      if (typeof document !== 'undefined' && document.hidden) return Promise.resolve(null);
      /* One field, one range, no second filter: a query that needs a composite
         index is a query that fails on a project nobody built the index for,
         and it fails as an empty list rather than an error. `updatedAt` is the
         field every row already carries, so this asks only for what changed in
         the last minute and a half: a handful of documents a tick instead of
         the whole day's attendance every three seconds. */
      var since = Date.now() - 90000;
      return Promise.all([
        fs.runQuery({
          parent: rootDoc,
          structuredQuery: {
            from: [{ collectionId: 'attendance' }],
            where: { fieldFilter: { field: { fieldPath: 'updatedAt' }, op: 'GREATER_THAN_OR_EQUAL',
              value: { integerValue: String(since) } } },
            limit: 400
          }
        }),
        fs.runQuery({
          parent: rootDoc,
          structuredQuery: {
            from: [{ collectionId: 'alerts' }],
            where: { fieldFilter: { field: { fieldPath: 'updatedAt' }, op: 'GREATER_THAN_OR_EQUAL',
              value: { integerValue: String(since) } } },
            limit: 200
          }
        })
      ]).then(function (res) {
        var added = 0, changed = 0, addedRows = [];
        [['attendance', res[0]], ['alerts', res[1]]].forEach(function (pair) {
          var coll = pair[0];
          var rows = pair[1] || [];
          var have = {};
          (store.db[coll] || []).forEach(function (r, i) { have[rowId(coll, r, i)] = r; });
          rows.forEach(function (row) {
            var id = rowId(coll, row, 0);
            var mine = have[id];
            /* One mark per student per day, whichever device made it: two
               devices that both saw the same arrival must not leave him
               marked twice on the sheet. */
            if (!mine && coll === 'attendance' && row.studentId && row.day) {
              mine = (store.db.attendance || []).filter(function (x) {
                return x.studentId === row.studentId && x.day === row.day;
              })[0] || null;
            }
            if (!mine) { store.db[coll].push(row); added++; addedRows.push(row); return; }
            if (rowTime(row) > rowTime(mine)) {
              var at = store.db[coll].indexOf(mine);
              if (at >= 0) { store.db[coll][at] = row; changed++; }
            }
          });
        });
        if (added || changed) {
          try { store._save({ quiet: true }); } catch (e) {}
          if (typeof onRows === 'function') onRows(addedRows, added, changed);
        }
        state.lastLive = Date.now();
        return { added: added, changed: changed };
      }).catch(function (e) {
        state.liveError = String((e && e.message) || e);
        return null;
      });
    }

    /* The measurements measure.html files: list them and delete one. Both go
       through the rules that only let an account touch its own documents. */
    var diagnostics = {
      list: function () {
        return fs.runQuery({
          structuredQuery: {
            from: [{ collectionId: 'diagnostics' }],
            where: { fieldFilter: { field: { fieldPath: 'uid' }, op: 'EQUAL', value: { stringValue: cfg.uid } } },
            orderBy: [{ field: { fieldPath: 'at' }, direction: 'DESCENDING' }],
            limit: 50
          }
        });
      },
      remove: function (id) { return fs.del('diagnostics/' + encodeURIComponent(id)); }
    };

    return {
      state: state,
      start: start,
      diagnostics: diagnostics,
      /* pull again and adopt whatever changed elsewhere: a student enrolled on
         the dashboard, or one deleted there */
      refresh: reconcile,
      /* the two collections a teacher watches, asked every few seconds */
      live: live,
      /* send now, without waiting out the debounce: a mark made at the door
         should not sit on the phone for a second first */
      pushNow: function () { return push().catch(function () { return false; }); },
      push: push,
      pull: pull,
      /* the SDK refreshes the token on its own schedule; the mirror is told
         when it has a new one, so an upload never goes out with a stale one */
      setToken: function (t) { cfg.idToken = t || ''; },
      destroy: function () {
        store._save = origSave;
        if (timer) clearTimeout(timer);
        if (retry) clearInterval(retry);
      }
    };
  }

  window.FaceGateSync = {
    attach: attach,
    Firestore: Firestore,
    enc: enc, dec: dec, fieldsToObj: fieldsToObj, objToDoc: objToDoc,
    packRow: packRow, unpackRow: unpackRow,
    collections: COLLECTIONS
  };
})();
