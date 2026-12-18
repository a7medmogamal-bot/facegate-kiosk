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
      exams: [],
      marks: [],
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

  /* How long a group holds the room after its start, when no later group
     starts that day. Ninety minutes is one lesson at the centre; it only
     decides when the last group of the day stops being "now". */
  var GROUP_MINUTES = 90;

  // '17:30' -> 1050. null when the group has no time set.
  function minutesOf(hhmm) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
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
        db.exams = db.exams || [];
        db.marks = db.marks || [];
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
      ['students', 'groups', 'sessions', 'attendance', 'payments', 'exams', 'marks', 'alerts', 'contacts'].forEach(function (coll) {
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
      ['students', 'groups', 'sessions', 'attendance', 'payments', 'exams', 'marks', 'alerts', 'contacts'].forEach(function (coll) {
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
        groupId: data.groupId || null,
        year: data.year || null,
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
    /* A mark belongs to the student, not to the clock: his own group, taken
       from his record, and the time it happened. Nothing gates a mark and no
       group has to be "current" — a student standing at the camera is at the
       centre, whatever the hour says. */
    markAttendance: function (studentId, opts) {
      opts = opts || {};
      var day = opts.day || dayKey();
      var state = opts.state || 'present';
      var s = this.studentById(studentId);
      var groupId = (opts.groupId !== undefined) ? opts.groupId : ((s && s.groupId) || null);

      /* A face earns the mark its own group's lesson allows; the teacher's own
         hand on the grid marks whatever he says. */
      if (opts.via === 'face' && !opts.state) {
        var gate = this.attendanceGate(studentId, opts.at ? new Date(opts.at) : new Date());
        if (!gate.ok) {
          return { skipped: true, reason: gate.reason, group: gate.group, open: gate.open, already: false };
        }
        state = gate.state;
        groupId = gate.group ? gate.group.id : groupId;
      }
      var existing = this.db.attendance.filter(function (a) {
        return a.studentId === studentId && a.day === day;
      })[0];
      if (existing) {
        if (existing.state !== state) { existing.state = state; this._save(); }
        return { record: existing, already: true };
      }
      var rec = { id: uid('a_'), studentId: studentId, day: day, state: state,
        groupId: groupId || null,
        sessionId: null,
        // How he got in: 'face', 'card', 'code', or 'teacher' when it was put in
        // by hand. A week of card-only days is a thing the teacher should see.
        via: opts.via || 'face',
        at: Date.now() };
      this.db.attendance.push(rec);
      this._save();
      return { record: rec, already: false };
    },

    /* --- which mark a face earns ---
       Attendance belongs to the group whose lesson is open. His group open:
       حاضر. His group already closed: متأخر. His group has not started, or a
       different group is the open one: nothing is written, and the kiosk says
       so plainly instead of filing him into a lesson that is not his. */

    sessionFor: function (groupId, day) {
      var d = day || dayKey();
      return this.db.sessions.filter(function (x) {
        return x.groupId === groupId && x.day === d;
      })[0] || null;
    },

    attendanceGate: function (studentId, at) {
      at = at || new Date();
      var day = dayKey(at);
      var st = this.studentById(studentId);
      if (!st) return { ok: false, reason: 'no-student' };
      if (!st.groupId) return { ok: false, reason: 'no-group', group: null };
      var g = this.groupById(st.groupId);
      var mine = this.sessionFor(st.groupId, day);
      if (mine && mine.status === 'open') {
        return { ok: true, state: 'present', group: g, session: mine };
      }
      /* A closed lesson is not the camera's business any more: the teacher
         pressed «انتهى», so the camera records nothing and only reports what
         the record already says. A latecomer is his to mark by hand. */
      if (mine && mine.status === 'closed') {
        return { ok: false, reason: 'closed', group: g, session: mine };
      }
      var open = this.openSessionNow();
      return {
        ok: false, reason: 'not-started', group: g,
        open: open ? this.groupById(open.groupId) : null
      };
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

    // حاضر or متأخر: he came, whatever time he walked in.
    cameOn: function (rec) {
      return !!rec && (rec.state === 'present' || rec.state === 'late');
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

    /* --- the timetable --------------------------------------------
       A group is a name, a start time and the weekdays it meets. There is no
       lesson to create and nothing for the teacher to choose at the door: the
       clock says which group is being taken, and both sites ask this same
       function so the two answers cannot drift apart.

       A group's window runs from its start to the next group's start that day.
       Two groups therefore never own the same minute: the later one takes
       over, which is what "this one runs past the other's start" means in a
       centre. The last group of the day keeps the room for GROUP_MINUTES and
       then the day is over. Two groups at the same start are a tie: both are
       current, and a student is filed under his own one. */

    groupsMeetingOn: function (day) {
      var d = (day instanceof Date) ? day : new Date(String(day) + 'T00:00:00');
      var wd = d.getDay();
      return this.db.groups.filter(function (g) {
        return (g.days || []).indexOf(wd) >= 0 && minutesOf(g.time) !== null;
      }).sort(function (a, b) { return minutesOf(a.time) - minutesOf(b.time); });
    },

    /* --- sessions: the teacher opens and closes them ---
       One session is one group's lesson on one day. The teacher opens it when
       the group starts and presses «انتهى» when it ends; closing it is what
       finalises absence for that group, because a student with no mark is then
       absent from a session that is over rather than late for one still
       running. Nothing here gates the door: a recognised student is marked at
       the moment he is recognised, whatever session is open. */

    openSession: function (groupId, day, at) {
      day = day || dayKey();
      var g = this.groupById(groupId);
      if (!g) return null;
      var existing = this.db.sessions.filter(function (x) {
        return x.groupId === groupId && x.day === day;
      })[0];
      if (existing) {
        existing.status = 'open';
        existing.openedAt = existing.openedAt || (at || Date.now());
        existing.closedAt = null;
        existing.closedBy = null;
        this._save();
        return existing;
      }
      var row = {
        id: uid('se_'), groupId: groupId, day: day, time: g.time || null,
        status: 'open', openedAt: at || Date.now(), closedAt: null, closedBy: null
      };
      this.db.sessions.push(row);
      this._save();
      return row;
    },

    closeSession: function (id, by) {
      var x = this.db.sessions.filter(function (s) { return s.id === id; })[0];
      if (!x) return null;
      x.status = 'closed';
      x.closedAt = Date.now();
      x.closedBy = by || 'teacher';
      this._save();
      return x;
    },

    sessionById: function (id) {
      return this.db.sessions.filter(function (s) { return s.id === id; })[0] || null;
    },

    sessionsOn: function (day) {
      var d = day || dayKey();
      return this.db.sessions.filter(function (s) { return s.day === d; });
    },

    // The one the teacher is taking right now, if any.
    openSessionNow: function () {
      var open = this.db.sessions.filter(function (s) { return s.status === 'open'; });
      return open.length ? open[open.length - 1] : null;
    },

    /* The next group to open: the earliest start today that has not already
       been closed, and after a given time when one is given. */
    nextGroupToOpen: function (day, afterMinutes) {
      var d = day || dayKey();
      var done = {};
      this.sessionsOn(d).forEach(function (s) { if (s.status === 'closed') done[s.groupId] = 1; });
      var list = this.groupsMeetingOn(d).filter(function (g) { return !done[g.id]; });
      if (afterMinutes != null) {
        var later = list.filter(function (g) { return minutesOf(g.time) > afterMinutes; });
        if (later.length) return later[0];
      }
      return list.length ? list[0] : null;
    },

    /* Moving a student between groups changes where he belongs from now on.
       His marks are not touched: every attendance row already carries the group
       it was taken under, so history stays where it happened. */
    moveStudent: function (studentId, groupId) {
      var st = this.studentById(studentId);
      if (!st) return null;
      var g = groupId ? this.groupById(groupId) : null;
      st.groupId = g ? g.id : null;
      st.group = g ? g.name : '';
      this._save();
      return st;
    },

    /* --- exams and marks ------------------------------------------
       An exam belongs to a group: a name, a date, and the mark it is out of.
       Marks live in their own collection, one row per student per exam, so a
       student's history is a query rather than a field that grows on his
       record. A mark is a number the teacher typed; nothing is computed into
       the record, so a maximum corrected later re-reads every percentage
       instead of leaving stale ones behind. */

    listExams: function (groupId) {
      var list = this.db.exams.slice();
      if (groupId) list = list.filter(function (e) { return e.groupId === groupId; });
      return list.sort(function (a, b) {
        return String(b.date).localeCompare(String(a.date)) || (b.createdAt || 0) - (a.createdAt || 0);
      });
    },

    examById: function (id) {
      return this.db.exams.filter(function (e) { return e.id === id; })[0] || null;
    },

    addExam: function (data) {
      var e = {
        id: uid('x_'),
        name: (data.name || '').trim(),
        date: data.date || dayKey(),
        groupId: data.groupId || null,
        max: data.max == null || data.max === '' ? 100 : Number(data.max),
        note: data.note || null,
        createdAt: Date.now()
      };
      if (!e.name) return null;
      this.db.exams.push(e);
      this._save();
      return e;
    },

    updateExam: function (id, patch) {
      var e = this.examById(id);
      if (!e) return null;
      Object.keys(patch || {}).forEach(function (k) { if (k !== 'id') e[k] = patch[k]; });
      this._save();
      return e;
    },

    removeExam: function (id) {
      this.db.exams = this.db.exams.filter(function (e) { return e.id !== id; });
      this.db.marks = this.db.marks.filter(function (m) { return m.examId !== id; });
      this._save();
    },

    // One number per student per exam. null removes it.
    setMark: function (examId, studentId, value) {
      var existing = this.db.marks.filter(function (m) {
        return m.examId === examId && m.studentId === studentId;
      })[0];
      var v = (value === null || value === undefined || value === '') ? null : Number(value);
      if (v !== null && (isNaN(v) || v < 0)) return existing || null;
      if (existing) {
        if (v === null) {
          this.db.marks = this.db.marks.filter(function (m) { return m.id !== existing.id; });
        } else {
          existing.value = v;
          existing.at = Date.now();
        }
        this._save();
        return v === null ? null : existing;
      }
      if (v === null) return null;
      var row = { id: uid('m_'), examId: examId, studentId: studentId, value: v, at: Date.now() };
      this.db.marks.push(row);
      this._save();
      return row;
    },

    marksFor: function (examId) {
      var out = {};
      this.db.marks.forEach(function (m) {
        if (m.examId === examId) out[m.studentId] = m.value;
      });
      return out;
    },

    /* Every mark this student has, newest exam first, with the percentage the
       teacher sees. The average is over the exams he actually sat, so an exam
       he missed cannot pull it down to zero. */
    studentMarks: function (studentId) {
      var self = this;
      var rows = [];
      this.db.marks.forEach(function (m) {
        if (m.studentId !== studentId) return;
        var e = self.examById(m.examId);
        if (!e) return;
        rows.push({ exam: e, value: m.value, pct: e.max ? (m.value / e.max) * 100 : null });
      });
      return rows.sort(function (a, b) { return String(b.exam.date).localeCompare(String(a.exam.date)); });
    },

    studentAverage: function (studentId) {
      var rows = this.studentMarks(studentId).filter(function (r) { return r.pct != null; });
      if (!rows.length) return null;
      var sum = 0;
      rows.forEach(function (r) { sum += r.pct; });
      return { pct: sum / rows.length, count: rows.length };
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
          if (!twin.frame && info.frame) { twin.frame = info.frame; twin.frameAt = now; }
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
        photo: info.photo || null,        // the frame the camera saw, whole
        frame: info.frame || null,        // the same picture, kept by name
        frameAt: info.frame ? now : null,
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

    /* The record is filed the moment the kiosk sees the face; the picture is
       taken a beat later and lands on the record it already belongs to. An
       alert with no picture is still an alert, so nothing waits for a photo
       before the teacher hears about it. */
    attachAlertPhoto: function (id, photo, frame) {
      var a = this.db.alerts.filter(function (x) { return x.id === id; })[0];
      if (!a) return null;
      if (photo && !a.photo) a.photo = photo;
      if (frame && !a.frame) { a.frame = frame; a.frameAt = Date.now(); }
      this._pruneFrames();
      this._save();
      return a;
    },

    /* A whole frame is a whole photograph, and a device with no image host has
       to keep it in the browser's own storage, which is five megabytes for the
       entire centre. A hosted frame costs nothing and stays; local ones are
       kept newest first inside a budget, and an old frame is dropped rather
       than filling the account and failing every write after it. */
    _pruneFrames: function () {
      var LOCAL_BUDGET = 1800000;      // ~1.8 MB of data URLs
      var list = this.db.alerts.filter(function (a) {
        return a.frame && !(a.frame && a.frame.deleteUrl);
      }).sort(function (x, y) { return (y.frameAt || y.at || 0) - (x.frameAt || x.at || 0); });
      var total = 0;
      list.forEach(function (a) {
        var url = (a.frame && a.frame.url) || '';
        total += url.length;
        if (total > LOCAL_BUDGET) {
          a.frame = null;
          a.frameDropped = true;
        }
      });
    },

    // The hosted image is gone once the teacher has decided; the record of
    // the decision stays.
    clearPhoto: function (id) {
      var a = this.db.alerts.filter(function (x) { return x.id === id; })[0];
      if (!a) return null;
      a.photo = null;
      a.frame = null;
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
