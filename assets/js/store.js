/* FaceGate — data layer
   ------------------------------------------------------------------
   The kiosk and the admin site only ever talk to this object.

   Every store is namespaced by the teacher's accountId, so two teachers
   on the same device (or, later, in the same database) never see each
   other's students, attendance or money. Nothing in the app holds a
   single global list: you always ask a store, and a store belongs to one
   account.

   Today it writes to localStorage; when Firebase arrives, a
   FirebaseStore with the same methods goes here and nothing else in the
   app changes.
*/

(function () {
  'use strict';

  var PREFIX = 'facegate.v1.';

  function blank() {
    return {
      version: 1,
      account: { id: null, name: null },
      students: [],
      attendance: [],
      groups: [],
      sessions: [],
      payments: [],
      alerts: [],
      contacts: []
    };
  }

  function dist(a, b) {
    if (!a || !b || a.length !== b.length) return Infinity;
    var s = 0;
    for (var i = 0; i < a.length; i++) { var d = a[i] - b[i]; s += d * d; }
    return Math.sqrt(s);
  }

  function uid(p) {
    return (p || 'x_') + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  // Local calendar day, not UTC: a student at 1am belongs to that night.
  function dayKey(d) {
    d = d || new Date();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + day;
  }

  // '2026-12'
  function monthKey(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }

  /* A short code the teacher can say out loud across the room.
     Letters that sound alike in Arabic are left out on purpose, and so
     are 0/1 and 5 (which reads as 2 or S depending on who is saying it). */
  var SAY = 'BDFHKLMNRSTZ2346789';

  function makeCode(taken) {
    taken = taken || {};
    for (var tries = 0; tries < 400; tries++) {
      var c = '';
      for (var i = 0; i < 4; i++) c += SAY[Math.floor(Math.random() * SAY.length)];
      if (!taken[c]) return c;
    }
    return 'K' + Date.now().toString(36).slice(-3).toUpperCase();
  }

  function LocalStore(accountId, accountName) {
    this.id = accountId || 'local';
    this.key = PREFIX + this.id;
    this.db = this._load();
    this._prev = null;
    this._prev = this._index();
    if (accountName && this.db.account.name !== accountName) {
      this.db.account = { id: this.id, name: accountName };
      this._save();
    }
  }

  LocalStore.prototype = {
    _load: function () {
      try {
        var raw = localStorage.getItem(this.key);
        if (!raw) return blank();
        var db = JSON.parse(raw);
        if (!db || db.version !== 1) return blank();
        db.students = db.students || [];
        db.attendance = db.attendance || [];
        db.groups = db.groups || [];
        db.sessions = db.sessions || [];
        db.payments = db.payments || [];
        db.alerts = db.alerts || [];
        db.contacts = db.contacts || [];
        db.account = db.account || { id: this.id, name: null };
        // A student belongs to a group by id; older records only carry the
        // name, so the group is created from the name the first time we see it.
        var names = {};
        db.groups.forEach(function (g) { names[g.name] = g; });
        db.students.forEach(function (st) {
          if (st.groupId && db.groups.some(function (g) { return g.id === st.groupId; })) return;
          if (!st.group) { st.groupId = null; return; }
          if (!names[st.group]) {
            names[st.group] = { id: 'g_' + st.group.replace(/\s+/g, '_'), name: st.group,
              days: [], time: null, createdAt: Date.now() };
            db.groups.push(names[st.group]);
          }
          st.groupId = names[st.group].id;
        });
        return db;
      } catch (e) {
        return blank();
      }
    },

    /* Every row carries updatedAt when it changes, so two devices that both
       edited the same student can be reconciled by time instead of by whoever
       happened to sync last. Only rows whose content actually changed are
       stamped, and a save that is adopting a copy from elsewhere passes
       { quiet: true } so it does not stamp its way through the whole account. */
    _stamp: function () {
      var now = Date.now();
      var prev = this._prev || {};
      var self = this;
      ['students', 'groups', 'sessions', 'attendance', 'payments', 'alerts', 'contacts'].forEach(function (coll) {
        var before = prev[coll] || {};
        (self.db[coll] || []).forEach(function (row, i) {
          if (!row || typeof row !== 'object') return;
          var id = String(row.id || row.key || (coll + '_' + i));
          var stamp = row.updatedAt;
          delete row.updatedAt;
          var nowJson = JSON.stringify(row);
          row.updatedAt = stamp;
          if (before[id] !== nowJson) row.updatedAt = now;
        });
      });
      this._prev = this._index();
    },

    _index: function () {
      var out = {};
      var self = this;
      ['students', 'groups', 'sessions', 'attendance', 'payments', 'alerts', 'contacts'].forEach(function (coll) {
        var m = {};
        (self.db[coll] || []).forEach(function (row, i) {
          if (!row || typeof row !== 'object') return;
          var copy = {};
          Object.keys(row).forEach(function (k) { if (k !== 'updatedAt') copy[k] = row[k]; });
          m[String(row.id || row.key || (coll + '_' + i))] = JSON.stringify(copy);
        });
        out[coll] = m;
      });
      return out;
    },

    _save: function (opts) {
      if (!(opts && opts.quiet)) this._stamp();
      try {
        localStorage.setItem(this.key, JSON.stringify(this.db));
      } catch (e) {
        console.warn('FaceGate: could not save locally', e);
      }
    },

    /* --- students ------------------------------------------------- */

    listStudents: function () {
      return this.db.students.slice();
    },

    studentById: function (id) {
      return this.db.students.filter(function (s) { return s.id === id; })[0] || null;
    },

    studentByCode: function (code) {
      var c = String(code || '').trim().toUpperCase();
      return this.db.students.filter(function (s) { return s.code === c; })[0] || null;
    },

    addStudent: function (data) {
      var taken = {};
      this.db.students.forEach(function (s) { if (s.code) taken[s.code] = 1; });
      var s = {
        id: uid('s_'),
        name: (data.name || '').trim(),
        phone: (data.phone || '').trim(),
        parentPhone: (data.parentPhone || '').trim(),
        address: (data.address || '').trim(),
        group: (data.group || '').trim(),
        code: data.code || makeCode(taken),
        descriptor: data.descriptor || null,
        descriptors: data.descriptors || null,   // multi-shot enrolment, later
        // The template, never the photo: a student record holds numbers, and
        // the frame the camera took is thrown away once they are computed.
        consent: data.consent || null,           // { by, relation, at }

        fee: Object.assign({ amount: null }, data.fee || {}),
        exams: [],
        createdAt: Date.now()
      };
      this.db.students.push(s);
      this._save();
      return s;
    },

    updateStudent: function (id, patch) {
      var s = this.studentById(id);
      if (!s) return null;
      Object.keys(patch || {}).forEach(function (k) {
        if (k === 'id' || k === 'code') return;
        s[k] = patch[k];
      });
      this._save();
      return s;
    },

    removeStudent: function (id) {
      this.db.students = this.db.students.filter(function (s) { return s.id !== id; });
      this.db.attendance = this.db.attendance.filter(function (a) { return a.studentId !== id; });
      this.db.payments = this.db.payments.filter(function (p) { return p.studentId !== id; });
      this._save();
    },

    /* --- attendance ----------------------------------------------- */

    /* Three states, not two: حاضر, بعذر, غايب. A غايب is only the absence of a
       record. "بعذر" is a record with state 'excused' — the student did not
       come, and it does not count against him anywhere: not in the counts, not
       in the drop warning, not in the message to his parent. */
    markAttendance: function (studentId, opts) {
      opts = opts || {};
      var day = opts.day || dayKey();
      var state = opts.state || 'present';
      var existing = this.db.attendance.filter(function (a) {
        return a.studentId === studentId && a.day === day;
      })[0];
      if (existing) {
        if (existing.state !== state) { existing.state = state; this._save(); }
        return { record: existing, already: true };
      }
      var rec = { id: uid('a_'), studentId: studentId, day: day, state: state,
        sessionId: opts.sessionId || null,
        // How he got in: 'face', 'card', 'code', or 'teacher' when it was put in
        // by hand. A week of card-only days is a thing the teacher should see.
        via: opts.via || 'face',
        at: Date.now() };
      this.db.attendance.push(rec);
      this._save();
      return { record: rec, already: false };
    },

    // The teacher's own hand on one day: حاضر -> بعذر -> غايب -> حاضر.
    setAttendanceState: function (studentId, day, state, meta) {
      var rec = this.attendanceOn(studentId, day);
      if (!state) {
        if (rec) {
          this.db.attendance = this.db.attendance.filter(function (a) { return a.id !== rec.id; });
          this._save();
        }
        return null;
      }
      var rec = this.markAttendance(studentId, { day: day, state: state }).record;
      if (rec && state === 'excused' && meta) {
        rec.excusedBy = meta.by || 'teacher';
        rec.excuseNote = meta.note || null;
        this._save();
      }
      return rec;
    },

    attendanceOn: function (studentId, day) {
      var d = day || dayKey();
      return this.db.attendance.filter(function (a) {
        return a.studentId === studentId && a.day === d;
      })[0] || null;
    },

    attendedToday: function (studentId) {
      var rec = this.attendanceOn(studentId);
      return !!rec && rec.state !== 'excused';
    },

    // Days a student was actually in the room inside one month ('2026-12').
    daysPresent: function (studentId, month) {
      return this.db.attendance.filter(function (a) {
        return a.studentId === studentId && a.day.slice(0, 7) === month && a.state !== 'excused';
      }).map(function (a) { return a.day; });
    },

    // Days he was away with an excuse: away, but not against him.
    daysExcused: function (studentId, month) {
      return this.db.attendance.filter(function (a) {
        return a.studentId === studentId && a.day.slice(0, 7) === month && a.state === 'excused';
      }).map(function (a) { return a.day; });
    },

    // Everyone in the room on one day, newest first.
    presentOn: function (day) {
      var d = day || dayKey();
      return this.db.attendance.filter(function (a) {
        return a.day === d && a.state !== 'excused';
      });
    },

    excusedOn: function (day) {
      var d = day || dayKey();
      return this.db.attendance.filter(function (a) { return a.day === d && a.state === 'excused'; });
    },

    /* --- groups and the schedule ----------------------------------
       The teacher owns the groups and their times. A session is an object:
       a date, a time, a group and a status. Sessions are generated from the
       group's pattern, and then each one can be cancelled, moved or added
       on its own without touching the pattern. Everything that counts
       attendance reads sessions, never the pattern directly, so a cancelled
       session is not an absence for anybody. */

    listGroups: function () {
      return this.db.groups.slice();
    },

    groupById: function (id) {
      return this.db.groups.filter(function (g) { return g.id === id; })[0] || null;
    },

    addGroup: function (data) {
      var g = {
        id: uid('g_'),
        name: (data.name || '').trim(),
        days: (data.days || []).slice().sort(),   // 0 = Sunday ... 6 = Saturday
        time: data.time || null,
        createdAt: Date.now()
      };
      if (!g.name) return null;
      this.db.groups.push(g);
      this._save();
      return g;
    },

    updateGroup: function (id, patch) {
      var g = this.groupById(id);
      if (!g) return null;
      Object.keys(patch || {}).forEach(function (k) { if (k !== 'id') g[k] = patch[k]; });
      if (patch && patch.name) {
        var self = this;
        this.db.students.forEach(function (st) { if (st.groupId === id) st.group = self.groupById(id).name; });
      }
      this._save();
      return g;
    },

    removeGroup: function (id) {
      this.db.groups = this.db.groups.filter(function (g) { return g.id !== id; });
      this.db.students.forEach(function (st) {
        if (st.groupId === id) { st.groupId = null; st.group = ''; }
      });
      this._save();
    },

    // Fill in the sessions the pattern implies for a date range, skipping any
    // day that already has a session of its own (cancelled, moved or added).
    materialiseSessions: function (from, to) {
      var self = this;
      var made = 0;
      var have = {};
      this.db.sessions.forEach(function (s) { if (s.key) have[s.key] = 1; });
      var d = new Date(from + 'T00:00:00');
      var end = new Date(to + 'T00:00:00');
      while (d <= end) {
        var day = dayKey(d);
        var wd = d.getDay();
        this.db.groups.forEach(function (g) {
          if (!g.days || !g.days.length || !g.time || g.days.indexOf(wd) < 0) return;
          var key = g.id + '|' + day + '|' + g.time;
          if (have[key]) return;
          self.db.sessions.push({
            id: uid('se_'), key: key, groupId: g.id, day: day, time: g.time,
            status: 'open', extra: false
          });
          have[key] = 1;
          made++;
        });
        d.setDate(d.getDate() + 1);
      }
      if (made) this._save();
      return made;
    },

    sessionsBetween: function (from, to) {
      this.materialiseSessions(from, to);
      return this.db.sessions.filter(function (s) {
        return s.day >= from && s.day <= to;
      }).sort(function (a, b) {
        return a.day === b.day ? String(a.time).localeCompare(String(b.time)) : a.day.localeCompare(b.day);
      });
    },

    sessionsOn: function (day) {
      var d = day || dayKey();
      return this.sessionsBetween(d, d);
    },

    sessionById: function (id) {
      return this.db.sessions.filter(function (s) { return s.id === id; })[0] || null;
    },

    setSessionStatus: function (id, status) {
      var s = this.sessionById(id);
      if (!s) return null;
      s.status = status;
      this._save();
      return s;
    },

    // One session moved to another day or time. The original stays on the
    // record as moved, so the pattern is untouched and the reason is visible.
    moveSession: function (id, day, time) {
      var s = this.sessionById(id);
      if (!s) return null;
      s.status = 'moved';
      var moved = {
        id: uid('se_'), key: null, groupId: s.groupId, day: day,
        time: time || s.time, status: 'open', extra: true, movedFrom: id
      };
      this.db.sessions.push(moved);
      this._save();
      return moved;
    },

    addSession: function (data) {
      var s = {
        id: uid('se_'), key: null, groupId: data.groupId || null, day: data.day,
        time: data.time || null, status: 'open', extra: true, note: data.note || null
      };
      this.db.sessions.push(s);
      this._save();
      return s;
    },

    // A session the pattern created is cancelled, not deleted, so it is not
    // silently regenerated the next time the calendar is opened.
    removeSession: function (id) {
      var s = this.sessionById(id);
      if (!s) return null;
      if (s.extra) {
        this.db.sessions = this.db.sessions.filter(function (x) { return x.id !== id; });
      } else {
        s.status = 'cancelled';
      }
      this._save();
      return s;
    },

    studentGroup: function (studentId) {
      var s = this.studentById(studentId);
      return s && s.groupId ? this.groupById(s.groupId) : null;
    },

    // The sessions this student was expected at, oldest first, up to a day.
    studentSessions: function (studentId, from, upto) {
      var s = this.studentById(studentId);
      if (!s || !s.groupId) return [];
      return this.sessionsBetween(from, upto).filter(function (x) {
        return x.groupId === s.groupId && x.status !== 'cancelled' && x.status !== 'moved';
      });
    },

    /* --- money ---------------------------------------------------- */

    setFee: function (id, fee) {
      var s = this.studentById(id);
      if (!s) return null;
      s.fee = Object.assign({ amount: null }, s.fee, fee);
      this._save();
      return s.fee;
    },

    pay: function (studentId, month, amount, note) {
      month = month || monthKey();
      var rec = {
        id: uid('p_'),
        studentId: studentId,
        month: month,
        amount: amount == null ? null : Number(amount),
        note: note || null,
        at: Date.now()
      };
      this.db.payments.push(rec);
      this._save();
      return rec;
    },

    paymentsFor: function (studentId, month) {
      return this.db.payments.filter(function (p) {
        return p.studentId === studentId && (!month || p.month === month);
      });
    },

    paid: function (studentId, month) {
      return this.paymentsFor(studentId, month || monthKey()).length > 0;
    },

    unpaid: function (month) {
      var self = this;
      month = month || monthKey();
      return this.db.students.filter(function (s) { return !self.paid(s.id, month); });
    },

    /* --- parent contact ------------------------------------------- */
    // Recorded when the teacher taps a WhatsApp button, so the admin can say
    // when he last spoke to a parent instead of asking him to remember.
    noteContact: function (studentId, kind, note) {
      var rec = { id: uid('c_'), studentId: studentId, kind: kind || 'general',
        note: note || null, at: Date.now() };
      this.db.contacts.push(rec);
      this._save();
      return rec;
    },

    /* --- unknown faces -------------------------------------------- */
    // Every unrecognised face is reported the moment it happens; the teacher
    // decides from the admin side whether to enrol them or log a visitor.
    // The kiosk never asks anyone to confirm anything.
    // One notification per person, not one per frame. If the same face is
    // still standing there, or comes back within the window, the open
    // notification is updated instead of a second one being stacked on top.
    reportUnknown: function (info) {
      info = info || {};
      var now = Date.now();
      var desc = info.descriptor || null;

      if (desc) {
        var self = this;
        var twin = this.db.alerts.filter(function (a) {
          return a.status === 'new' && a.descriptor &&
            now - a.at < 15 * 60000 && dist(desc, a.descriptor) < 0.5;
        })[0];
        if (twin) {
          twin.lastAt = now;
          twin.repeat = (twin.repeat || 1) + 1;
          if (!twin.photo && info.photo) twin.photo = info.photo;
          this._save();
          void self;
          return twin;
        }
      }

      var rec = {
        id: uid('u_'),
        at: now,
        lastAt: now,
        repeat: 1,
        day: dayKey(),
        status: 'new',          // new | enrolled | visitor
        note: info.note || null,
        photo: info.photo || null,
        descriptor: desc
      };
      this.db.alerts.push(rec);
      this._save();
      return rec;
    },

    alerts: function (day) {
      var d = day || dayKey();
      return this.db.alerts.filter(function (a) { return a.day === d; });
    },

    openAlerts: function () {
      return this.db.alerts.filter(function (a) { return a.status === 'new'; });
    },

    // The hosted image is gone once the teacher has decided; the record of
    // the decision stays.
    clearPhoto: function (id) {
      var a = this.db.alerts.filter(function (x) { return x.id === id; })[0];
      if (!a) return null;
      a.photo = null;
      a.photoDeletedAt = Date.now();
      this._save();
      return a;
    },

    resolveAlert: function (id, status, studentId) {
      var a = this.db.alerts.filter(function (x) { return x.id === id; })[0];
      if (!a) return null;
      a.status = status || 'visitor';
      a.studentId = studentId || null;
      a.resolvedAt = Date.now();
      this._save();
      return a;
    },

    /* --- misc ----------------------------------------------------- */

    stats: function () {
      return {
        students: this.db.students.length,
        today: this.db.attendance.filter(function (a) { return a.day === dayKey(); }).length
      };
    },

    reset: function () {
      this.db = blank();
      this._save();
    }
  };

  window.FaceGateStore = {
    LocalStore: LocalStore,
    dayKey: dayKey,
    monthKey: monthKey,
    makeCode: makeCode
  };
})();
