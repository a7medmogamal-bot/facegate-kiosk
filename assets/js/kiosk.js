/* FaceGate — kiosk
   ------------------------------------------------------------------
   The camera screen a student stands in front of. One job: look at the
   face in the frame and answer with either a name or an honest "I don't
   know you". Everything about money, exams and enrolment lives on the
   admin side later; this screen only shows what it must.
*/

(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  var stage = $('#stage');
  var video = $('#cam');
  var card = $('#card');
  var cardIn = $('#cardIn');
  var reticle = $('#reticle');
    var tag = $('#tag');
  var live = $('#live');
  var boot = $('#boot');

  /* The kiosk starts gated. The teacher signs in on this page, with the same
     card the login page shows, and the camera opens by itself after that. The
     device keeps the session for 30 days, so in the centre this is seen once a
     month and never by a student. */
  var gate = $('#gate');
  var gateCard = $('#gateCard');

  function openGate() {
    if (!gate || !gateCard || !window.FaceGateLoginCard) {
      // no gate to show: fall back to the login page rather than a dead camera
      location.replace('login.html');
      return;
    }
    gate.hidden = false;
    window.FaceGateLoginCard.mount(gateCard, {
      onSignedIn: function () { location.reload(); }
    });
  }

  var session = window.FaceGateAuth.session();
  if (!session || !window.FaceGateAuth.named(session)) { openGate(); return; }

  /* Firebase owns the session when a project is configured: a browser whose
     Firebase user is gone goes back to the sign-in card instead of standing at
     a camera that cannot write anything. */
  window.FaceGateAuth.watchFirebase();

  // Every teacher's data is its own: the store is keyed by the account.
  var store = new window.FaceGateStore.LocalStore(session.accountId, session.accountName);

  /* The roster may live in Firebase. The kiosk pulls it once on boot and keeps
     recognising from the local copy, so a phone with no signal still works. */
  var sync = null;
  var fbCfg = (window.FaceGateConfig && window.FaceGateConfig.firebase) || {};
  /* How often the roster is pulled again while the kiosk stands there. The
     roster is not this device's: a student deleted on the dashboard has to stop
     being recognised here, and one enrolled there has to start being
     recognised, without anyone reloading a screen that lives in a corridor. */
  var ROSTER_MS = 30000;
  var rosterKey = '';
  function rosterIds() {
    return store.listStudents().map(function (s) { return s.id; }).sort().join(',');
  }
  /* Adopt whatever the pull changed: rebuild the matcher from the roster that
     now exists, and throw away a window voting on a student who has gone. */
  function onRoster() {
    rosterReady = true;
    var key = rosterIds();
    if (key === rosterKey) return;
    rosterKey = key;
    if (modelsReady) face.rebuild(store.listStudents());
    resetSession();
    refreshSheet();
    /* A card naming a student who has just been deleted is a screen telling
       the room something that is no longer true, so it comes down now rather
       than at the end of its four seconds. */
    if (state === 'matched' && lastMatchedId && !store.studentById(lastMatchedId)) {
      cardUntil = 0;
      lastMatchedId = null;
      toIdle();
    }
  }
  /* If the roster never arrives, say so and keep refusing to recognise rather
     than falling back to a remembered copy. Twelve seconds is longer than any
     pull this app makes takes. */
  function waitRoster() {
    setTimeout(function () {
      if (rosterReady) return;
      paintError('مش قادرين نجيب قايمة الطلاب',
        'النت مش واصل. مش هنعرّف حد من نسخة قديمة على الجهاز. جرّب تاني.', true);
    }, 12000);
  }

  function refreshRoster() {
    if (!sync || typeof sync.refresh !== 'function') return Promise.resolve(null);
    return sync.refresh(onRoster).catch(function () { return null; });
  }
  if (window.FaceGateSync && (fbCfg.projectId || window.FaceGateConfig.emulator)) {
    sync = window.FaceGateSync.attach(store, {
      uid: (session && session.uid) || '',
      projectId: (fbCfg && fbCfg.projectId) || (window.FaceGateConfig.emulator && window.FaceGateConfig.emulator.projectId) || '',
      apiKey: fbCfg.apiKey || 'fake-api-key',
      idToken: (session && session.fbToken) || '',
      endpoint: (window.FaceGateConfig.emulator && window.FaceGateConfig.emulator.firestore) || ''
    });
    sync.start(onRoster);
    setInterval(refreshRoster, ROSTER_MS);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refreshRoster();
    });
    /* The token belongs to the Firebase SDK and it expires within the hour. A
       kiosk stands in a centre all evening, so it refreshes on its own the way
       the admin does; without this its attendance writes would start failing
       after an hour and the pill would say so too late. */
    if (window.FaceGateAuth && window.FaceGateAuth.fbToken) {
      var refreshToken = function () {
        window.FaceGateAuth.fbToken().then(function (t) { if (t) sync.setToken(t); }).catch(function () {});
      };
      refreshToken();
      setInterval(refreshToken, 25 * 60 * 1000);
    }
  }
  var face = window.FaceGateFace;

  // Timing knobs, all in ms.
  var TICK = 150;          // detection cadence
  var CARD_MS = 4000;      // how long a greeting stays on screen with nobody there
  var UNKNOWN_MS = 6000;   // the same for "not enrolled"
  var NEED_MATCH = 2;      // consecutive hits before we believe a match
  var NEED_UNKNOWN = 3;    // consecutive misses before we say "unknown"
  /* Frames a face may stand there before it is a stranger. The engine's own
     window is five, so six is one window plus one frame of grace: enough for a
     genuine student whose first frame was soft, and short enough that the
     teacher hears about a stranger while the stranger is still in the room. */
  var SEEN_LIMIT = 6;

  var state = 'idle';      // idle | seen | matched | unknown | error
  var cardUntil = 0;       // display only: nothing waits behind it
  var matchStreak = 0;
  var unknownStreak = 0;
  var lastMatchedId = null;   // whose card is on screen
  var strangerShown = false;  // one alert per appearance, not one per frame
  var noFaceRun = 0;          // consecutive frames with nobody in them
  var crowdRun = 0;           // consecutive frames with more than one face
  var camOn = false;
  var paused = false;
  var busy = false;
  var modelsReady = false;
  var rosterReady = false;   // true only once the roster has come from the cloud

  /* ---------------- text ---------------- */

  function fmtTime(d) {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
      hour: 'numeric', minute: '2-digit'
    }).format(d);
  }

  function fmtDate(d) {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
      weekday: 'long', day: 'numeric', month: 'long'
    }).format(d);
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------- card ---------------- */

  var lastHtml = '';

  function paint(mode, html) {
    card.dataset.mode = mode;
    if (html === lastHtml) return;
    lastHtml = html;
    cardIn.innerHTML = html;
    cardIn.style.animation = 'none';
    void cardIn.offsetHeight;
    cardIn.style.animation = '';
  }

  function paintIdle() {
    paint('idle',
      '<div class="st"><span class="dot"></span><b>جاهز</b>' +
      '<span class="t">قف قدام الكاميرا وهنعرفك</span></div>');
  }

  /* The camera can be live before the engine is: the weights are still
     downloading. The card must not say «جاهز» while nothing is being detected,
     so it says what is actually happening, in the same voice as the overlay. */
  function paintFetching() {
    paint('waiting',
      '<div class="st" data-tone="waiting"><span class="dot"></span>' +
      '<b>بنجيب قايمة الطلاب…</b>' +
      '<span class="t">ثانية واحدة</span></div>');
  }

  function paintWaiting() {
    paint('waiting',
      '<div class="st" data-tone="waiting"><span class="dot"></span>' +
      '<b>بننزّل محرك التعرف…</b>' +
      '<span class="t">استنى ثانية وهنعرفك</span></div>');
  }

  function paintSeen() {
    paint('seen',
      '<div class="st" data-tone="seen"><span class="dot"></span><b>بنتعرّف عليك…</b>' +
      '<span class="t">ثانية واحدة</span></div>');
  }

  // The card is read by the next student in the queue, so it carries the
  // name, the fact of the record and the time, and nothing else.
  /* The card says what the record says. The line is built by the caller,
     because the same card now has to answer three different truths: you were
     just marked, you were already marked, or the lesson is closed and this is
     what you are counted as. */
  function stateWord(st) {
    return st === 'excused' ? 'بعذر' : st === 'late' ? 'متأخر' : 'حاضر';
  }

  function paintMatched(student, line) {
    paint('matched',
      '<div class="who">' +
        '<span class="badge ok" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" ' +
        'stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M20 6L9 17l-5-5"></path></svg></span>' +
        '<div class="who-t"><b>' + esc(student.name) + '</b>' +
        '<span>' + esc(line) + '</span></div>' +
      '</div>');
  }

  /* The teacher closed this lesson and there is no mark for him: the card says
     so in his own words, and points at the only person who can fix it. */
  function paintClosedAbsent(student, gate) {
    paint('closed',
      '<div class="who">' +
        '<span class="badge unk" aria-hidden="true">!</span>' +
        '<div class="who-t"><b>' + esc(student.name) + '</b>' +
        '<span>المستر قفل حصة ' + esc(gate.group ? gate.group.name : '') +
        ' · متسجل غايب · كلم المستر</span></div>' +
      '</div>');
  }

  /* His group's lesson is not the one running, so nothing is written and the
     card says exactly that: which group is open, and that his own has not
     started. A student walking away believing he was marked is the one failure
     this screen must never produce. */
  function paintNotYet(student, gate) {
    var line = gate && gate.open
      ? 'دلوقتي حصة ' + gate.open.name + ' · استنى حصة مجموعتك'
      : (gate && gate.group ? gate.group.name + ' لسه مابدأتش' : 'لسه مفيش حصة لمجموعتك');
    paint('notyet',
      '<div class="who">' +
        '<span class="badge unk" aria-hidden="true">!</span>' +
        '<div class="who-t"><b>' + esc(student.name) + '</b>' +
        '<span>' + esc(line) + ' · مفيش حضور اتسجل</span></div>' +
      '</div>');
  }

  function paintUnknown() {
    // One word for this state everywhere: «مش متسجل».
    paint('unknown',
      '<div class="who">' +
        '<span class="badge unk" aria-hidden="true">؟</span>' +
        '<div class="who-t"><b>مش متسجل</b>' +
        '<span>المستر هو اللي يسجّلك أو يعتبرك دخيل.</span></div>' +
      '</div>' +
      '<div class="sent pending" id="sentLine">' +
        '<span>بنسجّله للمستر…</span></div>');
  }

  /* The line under an unknown face is a claim about the record, so it follows
     the record: pending, then what actually happened. */
  function setNotifyLine(kind) {
    var el = $('#sentLine');
    if (!el) return;
    el.classList.remove('pending', 'ok', 'fail');
    if (kind === 'ok') {
      el.classList.add('ok');
      el.innerHTML = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
        '<path d="M3 8.4l3.3 3.3L13 5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"></path></svg>' +
        '<span>اتسجل في الدخلا · المستر هيشوفه</span>';
    } else {
      el.classList.add('fail');
      el.innerHTML = '<span>مقدرناش نسجّله. قول للمستر إن وشك مش متسجل.</span>';
    }
  }

  /* `again` is the one action that can actually fix the failure: reopening the
     camera, or loading the page again when the engine itself never arrived
     (onnxruntime keeps its own failed fetch, so a second attempt in the same
     page fails the same way). A button that cannot work is a lie. */
  function paintError(title, body, again) {
    var btn = '';
    if (again === 'reload') btn = '<button class="btn-sm" data-reload="1" type="button">حمّل الصفحة تاني</button>';
    else if (again) btn = '<button class="btn-sm" data-retry="1" type="button">جرّب تاني</button>';
    paint('error',
      '<div class="err"><b>' + esc(title) + '</b><p>' + esc(body) + '</p>' + btn + '</div>');
  }

  /* ---------------- reticle ---------------- */

  /* Where the face sits on screen: object-fit cover, then the mirror undone on
     the x axis. One function, because the box is drawn here and the "too close"
     decision is taken from the same numbers. */
  function displayBox(box) {
    var vw = window.innerWidth, vh = window.innerHeight;
    var vW = video.videoWidth, vH = video.videoHeight;
    if (!vW || !vH || !box) return null;
    var s = Math.max(vw / vW, vh / vH);
    var dw = vW * s, dh = vH * s;
    var ox = (vw - dw) / 2, oy = (vh - dh) / 2;
    var w = box.width * s, h = box.height * s;
    var x = mirror ? ox + (vW - box.x - box.width) * s : ox + box.x * s;
    var y = oy + box.y * s;
    return { x: x, y: y, w: w, h: h, vw: vw, vh: vh };
  }

  /* Too close is measured against the guide, which is the shape the screen
     already asks a student to fill. A face bigger than that by a third is a
     student pressed against the lens: the box cannot be drawn around it
     honestly, and recognition is at its worst. */
  var CLOSE_AT = 1.35;

  function guideHeight() {
    var g = document.querySelector('#guide');
    var h = g ? g.getBoundingClientRect().height : 0;
    return h > 0 ? h : window.innerHeight * 0.48;
  }

  function tooClose(box) {
    var d = displayBox(box);
    return !!d && d.h > guideHeight() * CLOSE_AT;
  }

  /* The face box used to be drawn from the detector's numbers, and on a device
     whose camera does not report the size the page expects it landed beside the
     student instead of on him. The guide is the furniture now: one clean box,
     always inside the frame, and the colour and the label carry the state. A
     box that cannot be wrong beats a box that tracks and sometimes lies. */
  function markFace() {
    reticle.dataset.face = '1';
    reticle.dataset.tone = (state === 'unknown' || state === 'notyet' || state === 'closed') ? 'unknown'
      : state === 'matched' ? 'matched' : 'seen';
    tag.dataset.on = '1';
    tag.textContent = state === 'matched' ? 'متعرّف عليه'
      : state === 'unknown' ? 'مش متسجل'
      : state === 'notyet' ? 'مفيش حضور'
      : state === 'closed' ? 'الحصة اتقفلت'
      : 'بنتعرّف…';
  }

  function clearReticle() {
    reticle.dataset.face = '0';
    tag.dataset.on = '0';
  }

  /* One student at a time, and the kiosk says so rather than picking the
     nearest face. A student who is greeted while his friend stands beside him
     walks away believing he was marked; a student told to wait two seconds
     loses two seconds. The card stays up until there is exactly one face. */
  function paintCrowd() {
    if (state === 'crowd') return;
    state = 'crowd';
    clearReticle();
    paint('crowd',
      '<div class="st" data-tone="waiting"><span class="dot"></span><b>واحد بس</b>' +
      '<span class="t">استنى اللي جنبك يبعد شوية</span></div>');
  }

  function paintNoFaceCheck() {
    paint('error',
      '<div class="err"><b>مش عارفين نجهّز الكاميرا دلوقتي</b>' +
      '<p>قول للمستر.</p>' +
      '<button class="btn-sm" data-reload="1" type="button">حمّل الصفحة تاني</button></div>');
  }

  var oneFaceStreak = 0;

  /* Standing too close is not a greeting: the face is bigger than the frame,
     the box cannot be drawn cleanly, and recognition is at its worst. The kiosk
     asks for a step back instead of pretending it can see. */
  function paintStepBack() {
    if (state === 'close') return;
    state = 'close';
    clearReticle();
    paint('close',
      '<div class="st" data-tone="waiting"><span class="dot"></span><b>ابعد شوية</b>' +
      '<span class="t">قف بعيد عن الكاميرا شوية</span></div>');
  }

  /* The kiosk never shows a student the inside of the app. What he can do is on
     the card; what the teacher can act on is written down here for the admin. */
  function noteDiagnostic(kind, detail) {
    try {
      var key = 'facegate.diag.' + ((session && session.accountId) || 'local');
      localStorage.setItem(key, JSON.stringify({
        at: Date.now(), kind: kind, detail: String(detail == null ? '' : detail).slice(0, 300)
      }));
    } catch (e) {}
  }

  /* ---------------- state machine ---------------- */

  function toIdle() {
    state = 'idle';
    matchStreak = 0;
    unknownStreak = 0;
    paintIdle();
    clearReticle();
  }

  /* A short two-note chime, because the student is standing and looking at
     themselves, not reading the card. Built with WebAudio so there is no
     audio file to load; if the browser blocks it, the card still tells them. */
  var actx = null;

  function chime() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!actx) actx = new AC();
      if (actx.state === 'suspended') actx.resume();
      var t = actx.currentTime;
      [880, 1320].forEach(function (f, i) {
        var o = actx.createOscillator();
        var g = actx.createGain();
        var at = t + i * 0.095;
        o.type = 'sine';
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(0.14, at + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0001, at + 0.24);
        o.connect(g);
        g.connect(actx.destination);
        o.start(at);
        o.stop(at + 0.26);
      });
    } catch (e) {}
  }

  // Browsers only start audio after a real touch; the kiosk is touched anyway.
  ['pointerdown', 'touchstart'].forEach(function (ev) {
    window.addEventListener(ev, function () {
      if (!actx) return;
      if (actx.state === 'suspended') actx.resume();
    }, { passive: true });
  });

  /* A face in the box is greeted, every time, including someone already marked
     today: the card says «مسجل قبل كده» instead of hiding it. What is not
     repeated is the *card* for a person who has not left the box - that is the
     flicker Bo saw - and the caller decides that by comparing identities. */
  function recognise(studentId, via) {
    var student = store.studentById(studentId);
    if (!student) { resetSession(); return; }
    var now = Date.now();

    /* The record is written here, on the frame the vote named him, before the
       card is painted and before anything is shown: the card is a display, not
       the thing that records. It is then pushed off the device at once instead
       of waiting out the mirror's debounce, so the teacher's screen has it
       while the student is still standing there. */
    var res = store.markAttendance(studentId, { via: via || 'face' });
    if (res && res.skipped) {
      lastMatchedId = studentId;
      cardUntil = now + CARD_MS;
      if (res.reason === 'closed') {
        var have = store.attendanceOn(studentId);
        state = 'matched';
        if (have) {
          paintMatched(student, 'مسجل قبل كده · ' + stateWord(have.state) +
            (have.at ? ' · ' + fmtTime(new Date(have.at)) : ''));
        } else {
          state = 'closed';
          paintClosedAbsent(student, res);
        }
      } else {
        state = 'notyet';
        paintNotYet(student, res);
      }
      syncReticle();
      if (navigator.vibrate) { try { navigator.vibrate(18); } catch (e) {} }
      return;
    }
    if (sync && typeof sync.pushNow === 'function') sync.pushNow();
    lastMatchedId = studentId;
    state = 'matched';
    cardUntil = now + CARD_MS;
    paintMatched(student,
      (res.already ? 'مسجل قبل كده · ' + stateWord(res.record && res.record.state) + ' · '
        : 'تم تسجيل حضورك · ') + fmtTime(new Date()) +
      (student.group ? ' · ' + student.group : ''));
    syncReticle();
    chime();
    if (navigator.vibrate) { try { navigator.vibrate(28); } catch (e) {} }
  }

  // Called after the state changes so the reticle and its label agree with the card.
  function syncReticle() {
    if (reticle.dataset.face !== '1') return;
    reticle.dataset.tone = (state === 'unknown' || state === 'notyet' || state === 'closed') ? 'unknown'
      : state === 'matched' ? 'matched' : 'seen';
    tag.textContent = state === 'matched' ? 'متعرّف عليه'
      : state === 'unknown' ? 'مش متسجل'
      : state === 'notyet' ? 'مفيش حضور'
      : state === 'closed' ? 'الحصة اتقفلت'
      : 'بنتعرّف…';
  }

  /* The window votes on one attempt. Carrying a failed attempt's misses into
     the next one made a single soft start permanent: every later frame still
     saw five misses, so the kiosk reported a stranger again and again without
     ever looking at the new frames. */
  function resetSession() {
    if (face && typeof face.session === 'function') faceSession = face.session();
    else faceSession = null;
    seenFrames = 0;
    matchStreak = 0;
    unknownStreak = 0;
  }

  function markUnknown(desc, box) {
    state = 'unknown';
    cardUntil = Date.now() + UNKNOWN_MS;
    // Goes out on its own, with the face in it, nothing to tap. The photo
    // goes up as a small frame and the teacher gets the link; the store
    // folds a repeat of the same person into the open notification instead
    // of stacking a new one.
    var list = desc ? Array.from(desc) : null;

    /* The alert is filed first, with no picture in it, and the picture follows
       on the same record a moment later. That order is the whole point: the
       teacher is told about the stranger while the stranger is still standing
       there, instead of after the camera has spent a second choosing a frame
       and the upload has finished. An alert with no picture yet is still an
       alert, and the admin draws it that way. */
    var rec = null;
    try { rec = store.reportUnknown({ descriptor: list }); } catch (e) { rec = null; }

    /* The line under the card is a claim about the teacher's screen, not about
       this phone: it says «اتسجل» only when the upload that puts it there has
       actually come back. A row that is only on the device is a row the teacher
       cannot see, and telling him otherwise is worse than saying nothing. */
    var stored = rec && store.openAlerts().some(function (a) { return a.id === rec.id; });
    if (!stored) {
      setNotifyLine('fail');
    } else if (sync && typeof sync.pushNow === 'function') {
      sync.pushNow().then(function (ok) { setNotifyLine(ok ? 'ok' : 'fail'); })
        .catch(function () { setNotifyLine('fail'); });
    } else {
      setNotifyLine('ok');
    }

    if (rec) {
      var photos = window.FaceGatePhotos;
      bestFrame()
        .then(function (frame) {
          if (!frame) return null;
          return photos ? photos.upload(frame) : { url: frame };
        })
        .then(function (photo) {
          if (!photo) return null;
          store.attachAlertPhoto(rec.id, photo, photo);
          if (sync && typeof sync.pushNow === 'function') sync.pushNow();
          return photo;
        })
        .catch(function () { /* the alert already stands without a picture */ });
    }
    paintUnknown();
    syncReticle();
    if (navigator.vibrate) { try { navigator.vibrate([12, 60, 12]); } catch (e) {} }
  }

  /* The decision is the engine's: a five-frame window, best three averaged,
     at least three frames agreeing. One frame is a guess. */
  var faceSession = (face && typeof face.session === 'function') ? face.session() : null;
  var seenFrames = 0;

  function onDescriptor(d, box) {
    if (!faceSession) {                // an engine without session(): old path
      var hit0 = face.identify(d);
      if (hit0) { matchStreak++; if (matchStreak >= NEED_MATCH) recognise(hit0.studentId); }
      else { unknownStreak++; if (unknownStreak >= NEED_UNKNOWN) markUnknown(d, box); }
      return Promise.resolve();
    }

    seenFrames++;
    /* The vote is asynchronous in this engine: push() hands back a promise.
       It takes the descriptor this frame already paid for, so a frame is
       embedded once, not twice. */
    return faceSession.push(d).then(function (v) {
      if (v.studentId) {
        /* The same person, still in the box: the card already says his name, and
           repainting it every frame is what made the screen flicker. */
        if (v.studentId === lastMatchedId) { seenFrames = 0; return; }
        /* A different face. The window belonged to the last person, so it goes,
           and the new face is served now - not after a cooldown. */
        resetSession();
        strangerShown = false;
        recognise(v.studentId, 'face');
        return;
      }
      /* «بنتعرّف…» belongs to the start of an appearance, not to every frame:
         repainting it over a stranger card two frames after that card appeared
         is a flicker of its own. */
      if (state === 'idle' && seenFrames >= 2) { state = 'seen'; paintSeen(); }
      /* A stranger is a face that has had two full windows of chances and still
         has nobody agreeing. One alert per appearance: the card stays, the
         window keeps moving, and the alert is not re-filed every six seconds. */
      if (seenFrames >= SEEN_LIMIT) {
        if (!strangerShown) { strangerShown = true; markUnknown(d, box); }
        else { resetSession(); }
      }
    });
  }

  /* The photo the teacher decides on has to be a usable one. One frame is
     whatever happened to be on screen, so instead the kiosk samples a few
     while the person is still standing there and keeps the sharpest frame
     with a face large enough to read: a sharp frame of a turned head is
     worse than a slightly soft one looking at the camera. */
  /* Boxes come from the frame the detector saw, which is smaller than the
     video, so they are mapped back before anything is drawn or cropped. */
  function toVideoBox(r) {
    var b = r && (r.box || r);
    if (!b) return null;
    var iw = r.imageWidth || 0;
    var k = iw ? (video.videoWidth || iw) / iw : 1;
    return { x: b.x * k, y: b.y * k, width: b.width * k, height: b.height * k };
  }

  function cropThumb(box) {
    var vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    var pad = 0.22;      // the face with a margin, not the person
    var bx = box ? Math.max(0, box.x - box.width * pad) : vw * 0.25;
    var by = box ? Math.max(0, box.y - box.height * pad) : vh * 0.15;
    var bw = box ? Math.min(vw - bx, box.width * (1 + pad * 2)) : vw * 0.5;
    var bh = box ? Math.min(vh - by, box.height * (1 + pad * 2)) : vh * 0.6;
    var c = document.createElement('canvas');
    // 320 on the long side: this frame has one job, letting a teacher say
    // "that is Ahmed's brother" at a glance
    var scale = 320 / Math.max(bw, bh);
    c.width = Math.round(bw * scale);
    c.height = Math.round(bh * scale);
    var cx = c.getContext('2d', { willReadFrequently: true });
    // The stored frame is the camera's own frame, not the mirrored preview: the
    // box comes from the unmirrored image, so mirroring here cut the face in half.
    cx.drawImage(video, bx, by, bw, bh, 0, 0, c.width, c.height);
    return c;
  }

  // How much detail the crop actually carries: variance of the Laplacian.
  // A blurred frame, a frame in motion, or a wall of hair all score low.
  function sharpness(c) {
    try {
      var w = c.width, h = c.height;
      var d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
      var g = new Float32Array(w * h);
      for (var i = 0, j = 0; i < d.length; i += 4, j++) {
        g[j] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
      }
      var sum = 0, sum2 = 0, n = 0;
      for (var y = 1; y < h - 1; y++) {
        for (var x = 1; x < w - 1; x++) {
          var v = -4 * g[y * w + x] + g[(y - 1) * w + x] + g[(y + 1) * w + x] +
            g[y * w + x - 1] + g[y * w + x + 1];
          sum += v; sum2 += v * v; n++;
        }
      }
      if (!n) return 0;
      var mean = sum / n;
      return sum2 / n - mean * mean;
    } catch (e) {
      return 0;
    }
  }

  /* The picture the teacher asked for is the whole frame, not a crop of the
     face: he wants to see the room, and he has been told that whoever stands
     behind the stranger is in it too. So the frame is kept as the camera
     delivered it, and the crop survives only inside this function, as a way of
     scoring which of a few frames is the sharpest.

     One frame is whatever happened to be on screen, so a few are sampled while
     the person is still standing there and the sharpest one wins, measured
     where the face is: a sharp frame of a turned head is worse than a slightly
     soft one looking at the camera. The alert itself does not wait for this. */
  var FRAME_MAX = 1280;    // the long side of the kept frame, in pixels

  function frameCanvas() {
    var vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    var k = Math.min(1, FRAME_MAX / Math.max(vw, vh));
    var c = document.createElement('canvas');
    c.width = Math.round(vw * k);
    c.height = Math.round(vh * k);
    var cx = c.getContext('2d');
    cx.drawImage(video, 0, 0, c.width, c.height);
    return c;
  }

  function frameShot() {
    var c = frameCanvas();
    if (!c) return null;
    try { return c.toDataURL('image/jpeg', 0.72); } catch (e) { return null; }
  }

  // Four frames over about half a second, keeping the sharpest one.
  function bestFrame() {
    var best = null, bestScore = -1, tries = 0;
    function step() {
      if (tries >= 4) return Promise.resolve(best);
      tries++;
      return face.detectBox(video).then(function (r) {
        var b = toVideoBox(r);
        var score = 0;
        if (b && b.width > 0) {
          var c = cropThumb(b);            // scoring only; never stored
          if (c) score = sharpness(c);
        }
        if (best === null || score > bestScore) {
          var shot = frameShot();
          if (shot) { best = shot; bestScore = score; }
        }
        return new Promise(function (res) { setTimeout(res, 110); }).then(step);
      }).catch(function () { return best; });
    }
    return step();
  }

  /* ---------------- loop ---------------- */

  var loopOn = false;

  function loop() {
    if (loopOn) return;
    loopOn = true;
    (function tick() {
      setTimeout(function () {
        if (!document.hidden) step();
        tick();
      }, TICK);
    })();
  }

  var frames = 0;
  var tensors = null;

  function countTensors() {
    frames++;
    if (frames % 50 !== 0) return;
    var f = window.faceapi;
    if (!f || !f.tf || !f.tf.memory) return;
    try { tensors = f.tf.memory().numTensors; } catch (e) { return; }
    if (/diag/.test(location.search)) console.log('FaceGate tensors', tensors, 'frames', frames);
  }

  function bootMsg(text) {
    var el = $('#bootMsg');
    if (el) el.textContent = text;
  }

  /* An empty corridor does not need a detector pass six times a second. After
     ten seconds with nobody in frame the loop drops to about one pass a second
     and returns to full speed on the first face: a phone that runs cooler all
     evening is a phone that still recognises quickly at the busiest minute. */
  var IDLE_AFTER = 10000;
  var IDLE_TICK = 900;
  var lastFaceAt = Date.now();
  var lastStepAt = 0;

  function step() {
    if (!camOn || paused || busy || !modelsReady || !rosterReady) return;
    if (video.readyState < 2 || !video.videoWidth) return;
    var idle = (Date.now() - lastFaceAt) > IDLE_AFTER;
    if (idle && (Date.now() - lastStepAt) < IDLE_TICK) return;
    lastStepAt = Date.now();

    busy = true;

    /* Every frame is counted and voted on, card or no card. The card used to
       stop the loop for four seconds, which meant the next person in a queue
       waited behind a screen that had already done its job: the card is a
       display, and nothing waits behind it. */
    face.faceCount(video).then(function (n) {
      /* Two frames of two faces before the crowd card: one frame that sees a
         second face where there is none - a poster, a reflection - used to
         cancel the vote and tell the student to step aside for nothing. */
      if (n > 1) {
        oneFaceStreak = 0; noFaceRun = 0; crowdRun++;
        busy = false;
        if (crowdRun >= 2) paintCrowd();
        return;
      }
      crowdRun = 0;
      if (n > 0) lastFaceAt = Date.now();
      if (n === 0) {
        oneFaceStreak = 0;
        noFaceRun++;
        /* One missed detection is a blink. Two in a row is a person who has
           gone, and only then does the next one start from an empty window. */
        if (noFaceRun >= 2) {
          clearReticle();
          resetSession();
          strangerShown = false;
          lastMatchedId = null;
          if (state !== 'idle' && Date.now() >= cardUntil) toIdle();
        }
        busy = false;
        return;
      }
      noFaceRun = 0;
      oneFaceStreak++;
      if (oneFaceStreak < 2) { busy = false; return; }
      decide();
    }).catch(function (e) {
      busy = false;
      console.warn('FaceGate count:', e);
    });
  }

  function decide() {
    face.detect(video).then(function (det) {
      countTensors();
      if (!det) {
        busy = false;
        clearReticle();
        matchStreak = 0;
        unknownStreak = 0;
        return;
      }
      var vbox = toVideoBox(det);
      if (tooClose(vbox)) { busy = false; paintStepBack(); return; }
      markFace();
      if (!det.descriptor) { busy = false; return; }
      /* The vote is a promise, so the loop stays busy until it has looked at
         this frame: two frames scored at once would put the window out of
         order and could greet on a frame that came before the last miss. */
      busy = true;
      return onDescriptor(det.descriptor, det.box).then(function () { busy = false; },
        function () { busy = false; });
    }).catch(function (e) {
      busy = false;
      console.warn('FaceGate step:', e);
    });
  }

  /* ---------------- camera ---------------- */

  function camError(e) {
    noteDiagnostic('camera', (e && (e.name + ': ' + e.message)) || e);
    camOn = false;
    stage.dataset.cam = 'off';
    live.dataset.off = '1';
    live.querySelector('span').textContent = 'الكاميرا مقفولة';
    boot.dataset.done = '1';
    var name = (e && e.name) || '';
    if (!window.isSecureContext) {
      paintError('الموقع محتاج https',
        'المتصفح بيسمح بالكاميرا على المواقع المؤمّنة بس. افتح الصفحة بـ https أو من localhost.', false);
    } else if (name === 'NotAllowedError' || name === 'SecurityError') {
      paintError('محتاجين إذن الكاميرا',
        'من إعدادات المتصفح، اسمح للموقع بالكاميرا، وبعدين جرّب تاني.', true);
    } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      paintError('مفيش كاميرا',
        'المتصفح مش لاقي كاميرا على الجهاز ده.', true);
    } else {
      paintError('الكاميرا مش راضية تشتغل',
        'اقفل أي تطبيق تاني بيستخدم الكاميرا، وبعدين جرّب تاني.', true);
    }
  }

  /* The front camera, because the student has to see himself and fix his face
     before anything fires. `facingMode` is a preference, not a demand: a phone
     with only a rear camera, or a browser that refuses the constraint, falls
     back to whatever camera exists instead of dead-ending on a black screen. */
  var mirror = true;

  function applyFacing(stream) {
    var track = stream && stream.getVideoTracks && stream.getVideoTracks()[0];
    var settings = {};
    try { settings = (track && track.getSettings && track.getSettings()) || {}; } catch (e) { settings = {}; }
    // an unreported facing mode is treated as the front camera, which is the
    // normal case and the one where mirroring is right
    mirror = settings.facingMode !== 'environment';
    stage.dataset.facing = mirror ? 'user' : 'environment';
  }

  /* The camera can stop while the page looks alive: another app takes it, the
     OS revokes it, a call comes in. Before this, the only guard was a silent
     readyState check, so the kiosk kept drawing a frozen frame and recognised
     nobody, with nothing on screen to say why. Now the track is watched, and a
     track that ends or stays muted puts an honest card up and offers the one
     action that fixes it. */
  function cameraLost(why) {
    if (!camOn) return;
    noteDiagnostic('camera', 'stopped: ' + (why || 'track ended'));
    camOn = false;
    clearReticle();
    stage.dataset.cam = 'off';
    live.dataset.off = '1';
    live.querySelector('span').textContent = 'الكاميرا وقفت';
    paintCameraStopped(why);
  }

  function paintCameraStopped(why) {
    paintError('الكاميرا وقفت',
      (why === 'muted'
        ? 'حد فتح الكاميرا من تطبيق تاني، أو جالنا مكالمة.'
        : 'المتصفح قطع الكاميرا.') +
      ' دوس جرّب تاني. لو ما رجعتش، اقفل التطبيقات اللي بتستخدم الكاميرا.', true);
  }

  function watchStream(stream) {
    var track = stream && stream.getVideoTracks && stream.getVideoTracks()[0];
    if (!track) return;
    track.addEventListener('ended', function () { cameraLost('ended'); });
    track.addEventListener('mute', function () {
      // a mute that lasts is a camera somebody else has; a short one is a blip
      setTimeout(function () {
        if (track.muted && track.readyState !== 'ended') cameraLost('muted');
      }, 2000);
    });
  }

  function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return Promise.reject(Object.assign(new Error('no getUserMedia'), { name: 'NotSupported' }));
    }
    // a restart must not leave the old stream holding the camera
    try {
      var old = video.srcObject;
      if (old && old.getTracks) old.getTracks().forEach(function (t) { t.stop(); });
      video.srcObject = null;
    } catch (e) {}
    var want = {
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    };
    return navigator.mediaDevices.getUserMedia(want)
      .catch(function (e) {
        var n = (e && e.name) || '';
        if (n === 'OverconstrainedError' || n === 'NotFoundError' || n === 'TypeError') {
          return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
        throw e;
      })
      .then(function (stream) {
      applyFacing(stream);
      watchStream(stream);
      video.srcObject = stream;
      return video.play();
    }).then(function () {
      camOn = true;
      stage.dataset.cam = 'on';
      live.dataset.off = '0';
      live.querySelector('span').textContent = 'الكاميرا شغالة';
      askWakeLock();
    });
  }

  /* A kiosk phone must not dim while a queue is standing in front of it, and a
     wake lock is not something you ask for once. The browser drops it whenever
     the page is hidden - a notification, an app switch, a home-button press -
     and nothing brings it back on its own, so the phone is then free to lock
     and the door is a black screen until somebody touches it. So: take it, watch
     for it being released, take it again when the page comes back, and retry
     while the page is visible in case it was dropped for another reason (battery
     saver, a permission change). */
  var wakeLock = null;

  function askWakeLock() {
    if (!navigator.wakeLock || !navigator.wakeLock.request) return Promise.resolve(null);
    if (wakeLock && !wakeLock.released) return Promise.resolve(wakeLock);
    return navigator.wakeLock.request('screen').then(function (lock) {
      wakeLock = lock;
      lock.addEventListener('release', function () { if (wakeLock === lock) wakeLock = null; });
      return lock;
    }).catch(function () { wakeLock = null; return null; });
  }

  function keepAwake() {
    if (!camOn || document.hidden) return;
    askWakeLock();
  }

  window.addEventListener('pageshow', keepAwake);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) keepAwake();
  });
  // a lock dropped while the page stayed visible is taken again within 20s
  setInterval(keepAwake, 20000);

  /* ---------------- clock ---------------- */

  function tickClock() {
    var now = new Date();
    $('#clock').textContent = fmtTime(now);
    $('#date').textContent = fmtDate(now);
  }

  /* ---------------- enrolment (settings sheet) ---------------- */

  var enrollBusy = false;

  /* The group is picked from the groups the teacher already made, never typed:
     a name typed twice is two groups, and then nobody is expected anywhere. */
  var groupPicker = null;

  function mountGroupPicker() {
    if (!window.FaceGatePicker) return;
    var host = $('#enrollGroupHost');
    if (!host) return;
    var opts = [{ value: '', label: 'من غير مجموعة', note: 'مش بيتحسب في ميعاد أي مجموعة' }];
    store.listGroups().forEach(function (g) {
      var days = (g.days || []).map(function (n) {
        return ['سبت', 'حد', 'تنين', 'تلات', 'أربع', 'خميس', 'جمعة'][(Number(n) + 1) % 7];
      }).join(' · ');
      opts.push({ value: g.id, label: g.name, note: (days || 'من غير أيام') + (g.time ? ' · ' + g.time : '') });
    });
    var was = groupPicker ? groupPicker.value() : '';
    groupPicker = window.FaceGatePicker.mount(host, {
      id: 'enrollGroup',
      title: 'اختار المجموعة',
      value: was || '',
      placeholder: 'من غير مجموعة',
      empty: 'مفيش مجموعات لسه. المستر بيعملها من لوحة المستر.',
      options: opts
    });
  }

  function sampleFrames(count, gapMs) {
    var shots = [];
    return new Promise(function (done) {
      (function next() {
        if (shots.length >= count || !camOn) return done(shots);
        try {
          var vw = video.videoWidth, vh = video.videoHeight;
          if (!vw || !vh) return done(shots);
          var k = Math.min(1, 720 / Math.max(vw, vh));
          var c = document.createElement('canvas');
          c.width = Math.round(vw * k);
          c.height = Math.round(vh * k);
          c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
          shots.push(c);
        } catch (e) { return done(shots); }
        setTimeout(next, gapMs);
      })();
    });
  }

  function enrollFace(name, groupId, consentBy) {
    if (enrollBusy) return Promise.resolve({ ok: false, error: 'مشغول' });
    if (!name || !name.trim()) return Promise.resolve({ ok: false, error: 'اكتب اسم الطالب' });
    if (!consentBy || !consentBy.trim()) {
      return Promise.resolve({ ok: false, error: 'اكتب مين وافق من ولي الأمر الأول' });
    }
    if (!camOn) return Promise.resolve({ ok: false, error: 'الكاميرا مش شغالة' });

    enrollBusy = true;

    /* Frames taken over time, not one frame handed over many times. The engine
       re-reads each input when it grades it, but the samples have to be spaced
       for the pose gate to have anything to choose between: a student standing
       still shifts a little over two seconds, and that little is the difference
       between five usable poses and five copies of one. Twelve frames about
       160ms apart is roughly two seconds of standing there. */
    return sampleFrames(12, 160).then(function (frames) {
      return face.enrol(frames, { want: 5, min: 5 });
    }).then(function (r) {
      enrollBusy = false;
      if (!r.ok) {
        var why = (r.refused || []).slice(0, 3).join(' · ');
        return { ok: false, error: 'مقدرناش ناخد 5 صور واضحة' + (why ? ': ' + why : '') +
          '. نوّر المكان وخلّي وشك في نص الكادر وجرّب تاني.' };
      }
      /* Does the print we just took match itself? A set that is already a long
         way from its own siblings will not survive a door, a beard or a second
         phone, and this is the only moment the person is standing there to be
         shot again. */
      var check = (typeof face.enrolCheck === 'function') ? face.enrolCheck(r.descriptors) : null;
      var grp = groupId ? store.groupById(groupId) : null;
      var student = store.addStudent({
        name: name.trim(),
        groupId: grp ? grp.id : null,
        group: grp ? grp.name : '',
        descriptor: r.descriptors[0],
        descriptors: r.descriptors,
        consent: { by: consentBy.trim(), relation: null, at: Date.now() },
        enrolWorst: check ? check.worst : null,
        enrolAdvice: check ? check.advice : null
      });
      face.rebuild(store.listStudents());
      return { ok: true, student: student, shots: r.descriptors.length, check: check,
        diverse: r.diverse === undefined ? null : r.diverse };
    });
  }

  /* ---------------- settings sheet wiring ---------------- */

  var sheetWrap = $('#sheetWrap');

  function openSheet() {
    paused = true;
    mountGroupPicker();
    sheetWrap.hidden = false;
    requestAnimationFrame(function () { sheetWrap.dataset.open = '1'; });
    refreshSheet();
  }

  function closeSheet() {
    sheetWrap.dataset.open = '0';
    paused = false;
    setTimeout(function () { sheetWrap.hidden = true; }, 320);
  }

  function refreshSheet() {
    $('#acct').textContent = session.accountName + ' · ' + session.email;
    var st = store.stats();
    $('#storeInfo').textContent = st.students + ' طالب · ' + st.today + ' حاضر النهاردة';
    // Every teacher owns his account, so enrolment is his to do here.
    $('#enrollBlock').hidden = false;
    paintLegacy();
    renderLog();
  }

  /* ---------------- faces that need re-shooting ----------------
     A face enrolled by the old engine is 128 numbers; the new one is 512, and
     the two cannot be compared at all. The engine says which students are in
     that state instead of silently mismatching them, and this is where the
     teacher finds out: their names, on the device he would re-shoot them from. */
  function legacyStudents() {
    if (!face || typeof face.lastRebuild !== 'function') return [];
    var r = face.lastRebuild();
    var ids = (r && r.legacy) || [];
    return ids.map(function (id) {
      var s = store.studentById ? store.studentById(id) : null;
      return { id: id, name: (s && s.name) || id };
    });
  }

  function paintLegacy() {
    var block = $('#legacyBlock');
    if (!block) return;
    var list = legacyStudents();
    if (!list.length) { block.hidden = true; return; }
    block.hidden = false;
    var names = list.slice(0, 8).map(function (s) { return s.name; }).join(' · ');
    $('#legacyList').textContent = list.length + ' طالب: ' + names +
      (list.length > 8 ? ' …' : '') + '. سجّل وشهم من فوق، واحد واحد.';
  }

  /* ---------------- the camera check ----------------
     The teacher's question is one question: is this face enrolled well enough
     to be recognised? The answer is the distance to the nearest student and the
     bar it has to beat, so both are printed, in his words. */
  function n2(v) { return (Math.round(v * 100) / 100).toFixed(2); }

  function nameOf(id) {
    var s = id && store.studentById ? store.studentById(id) : null;
    return (s && s.name) || id || '';
  }

  /* The check reports a band, not a bare number. A distance near the threshold
     is not automatically a bad enrolment: it is also exactly where a good
     enrolment lands when the frame itself is soft. The bands say which of the
     two it is, in words a teacher can act on, and they are relative to
     whatever threshold ships so the sentence cannot go stale. */
  function checkBand(d, t) {
    if (d == null) return { cls: 'msg warn', text: 'مفيش طالب قريب من الوش ده. لو ده طالب عندك، سجّله من فوق.' };
    if (d < t * 0.8) return { cls: 'msg ok', text: 'تمام، وشك مسجل كويس.' };
    if (d <= t) return { cls: 'msg warn', text: 'قريب من الحد، سجل تاني في نور أحسن.' };
    if (d <= t * 1.3) return { cls: 'msg warn', text: 'مش متطابق.' };
    return { cls: 'msg warn', text: 'التسجيل نفسه مش واضح، سجل وشك تاني.' };
  }

  function paintCheck(r) {
    var msg = $('#checkMsg');
    msg.className = 'msg';
    if (!r || !r.faceFound) {
      msg.className = 'msg warn';
      msg.textContent = 'مفيش وش واضح قدام الكاميرا. خلّي الطالب يقف قصادها في نور كويس وجرّب تاني.';
      return;
    }
    /* The face's width in the frame, kept out of the sentence and under it:
       it is the number that says whether the camera is delivering a face big
       enough to recognise, and it is the one thing only his phone can answer. */
    var size = $('#checkSize');
    if (size) {
      var w = r.quality && r.quality.faceWidth;
      size.hidden = !w;
      size.textContent = w ? 'حجم الوش في الكادر: ' + Math.round(w) + ' بكسل' : '';
    }
    /* selfCheck() reports the distance to the nearest student whether or not it
       was inside the threshold, so one field covers both cases. */
    var band = checkBand(r.distance, r.threshold);
    var who = r.accepted ? nameOf(r.studentId) : (r.nearest ? nameOf(r.nearest) : '');
    msg.className = band.cls;
    msg.textContent = (who ? who + ': ' : '') + band.text;
  }

  function runSelfCheck() {
    var btn = $('#checkBtn'), msg = $('#checkMsg');
    if (!face || typeof face.selfCheck !== 'function') {
      msg.className = 'msg warn';
      msg.textContent = 'الفحص مش متاح في النسخة اللي على الجهاز ده.';
      return;
    }
    if (!camOn) {
      msg.className = 'msg warn';
      msg.textContent = 'الكاميرا مش شغالة، مفيش حاجة نفحصها.';
      return;
    }
    btn.disabled = true;
    msg.className = 'msg';
    msg.textContent = 'بص على الكاميرا ثانية…';
    face.selfCheck(video).then(function (r) {
      btn.disabled = false;
      paintCheck(r);
      saveAttempts();
      renderLog();
    }).catch(function () {
      btn.disabled = false;
      msg.className = 'msg warn';
      msg.textContent = 'الفحص مش راضي يشتغل. جرّب تاني.';
    });
  }

  /* ---------------- the attempt log ----------------
     One row per attempt, in the engine's own words, kept in the page and copied
     into the device's storage so the dashboard can read it too. This is what
     decides whether the problem is the enrolment or the threshold, so it has to
     be readable by a teacher, not only by me. */
  var LOG_KEY = 'facegate.attempts.' + ((session && session.accountId) || 'local');

  function rowsNow() {
    if (face && typeof face.attempts === 'function') {
      var live = face.attempts();
      if (live && live.length) return live.slice(-30);
    }
    try { return JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); } catch (e) { return []; }
  }

  /* The log is read by the teacher, so a student is named, not numbered. A
     student who has since been deleted falls back to the stored id. */
  function nameOf(id) {
    if (!id) return '';
    var list = (store && store.listStudents) ? store.listStudents() : [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i].name || id;
    return id;
  }

  function fmtAttempt(a) {
    var d = new Date(a.t || Date.now());
    var hh = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
    var who = a.studentId ? nameOf(a.studentId) : (a.best || a.nearest || '—');
    var dist = (a.distance == null) ? '—' : n2(a.distance);
    /* the face's width in the frame, so the size the camera actually delivers
       is a number in the log instead of a guess about his phone */
    var wide = (a.faceWidth == null) ? '' : '  ' + Math.round(a.faceWidth) + 'px';
    return hh + '  ' + (a.kind || 'detect') + '  ' + who + '  ' + dist + wide +
      (a.faceFound === false ? '  no-face' : '');
  }

  function saveAttempts() {
    try { localStorage.setItem(LOG_KEY, JSON.stringify(rowsNow())); } catch (e) {}
  }

  function renderLog() {
    var block = $('#logBlock'), body = $('#logBody');
    if (!block || !body) return;
    var rows = rowsNow();
    if (!rows.length) { block.hidden = true; return; }
    block.hidden = false;
    body.textContent = rows.slice().reverse().map(fmtAttempt).join('\n');
  }

  $('#checkBtn').addEventListener('click', runSelfCheck);

  $('#logCopy').addEventListener('click', function () {
    var text = rowsNow().map(fmtAttempt).join('\n');
    var msg = $('#logMsg');
    var done = function () { msg.className = 'msg ok'; msg.textContent = 'اتنسخ. ابعته للمستر أو الصقه في أي مكان.'; };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () {
        msg.className = 'msg warn'; msg.textContent = 'مش قادرين ننسخ. اضغط مطوّل على السجل وانسخه بإيدك.';
      });
    } else {
      msg.className = 'msg warn'; msg.textContent = 'اضغط مطوّل على السجل وانسخه بإيدك.';
    }
  });

  $('#logClear').addEventListener('click', function () {
    if (face && face.clearAttempts) face.clearAttempts();
    try { localStorage.removeItem(LOG_KEY); } catch (e) {}
    renderLog();
    var msg = $('#logMsg');
    msg.className = 'msg'; msg.textContent = 'اتمسح.';
  });

  $('#gear').addEventListener('click', openSheet);
  /* A device that remembers a roster the cloud no longer has needs a way out
     that does not involve a browser menu. Two taps: the first arms it. */
  var wipeArm = 0;
  $('#wipeLocal').addEventListener('click', function () {
    var btn = this;
    var msg = $('#wipeMsg');
    if (Date.now() - wipeArm > 5000) {
      wipeArm = Date.now();
      btn.textContent = 'متأكد؟ هتمسح نسخة الجهاز كلها';
      if (msg) { msg.className = 'msg warn'; msg.textContent = 'دوس تاني لو متأكد. الطلاب والغياب اللي على الجهاز هيتشالوا، واللي على السحابة هيرجع.'; }
      return;
    }
    wipeArm = 0;
    btn.textContent = 'امسح نسخة الجهاز وارجع للسحابة';
    store.reset();
    if (face && face.rebuild) face.rebuild([]);
    rosterKey = '';
    rosterReady = false;
    paintFetching();
    if (sync && typeof sync.start === 'function') sync.start(onRoster);
    else rosterReady = true;
    refreshSheet();
    if (msg) { msg.className = 'msg ok'; msg.textContent = 'اتمسحت. بنجيب اللي على السحابة دلوقتي…'; }
  });

  $('#signOut').addEventListener('click', function () {
    window.FaceGateAuth.signOut();
    location.replace('login.html');
  });
  $('#sheetClose').addEventListener('click', closeSheet);
  sheetWrap.addEventListener('click', function (e) {
    if (e.target === sheetWrap) closeSheet();
  });

  $('#enrollBtn').addEventListener('click', function () {
    var btn = this;
    var msg = $('#enrollMsg');
    var name = $('#enrollName').value;
    var group = $('#enrollGroup') ? $('#enrollGroup').value : '';
    var consent = $('#enrollConsent').value;
    if (!consent.trim()) { msg.textContent = 'اكتب مين وافق من ولي الأمر الأول'; return; }
    btn.disabled = true;
    msg.textContent = 'خلّي وشك في الكادر… بناخد 5 لقطات، لف وشك شوية يمين وشمال';
    enrollFace(name, group, consent).then(function (r) {
      btn.disabled = false;
      if (!r.ok) { msg.textContent = r.error; return; }
      /* What to say, in the order that matters: the frames disagree with each
         other, then the frames are one pose, then they are merely not great,
         then they are good. The engine now tops up a still student's set
         instead of refusing it, so "one pose" is the honest warning here. */
      var advice = r.check && r.check.advice;
      msg.textContent = advice === 'reshoot'
        ? 'اتسجل ' + r.student.name + '، بس اللقطات نفسها مش متشابهة كفاية. سجّله تاني في نور أحسن.'
        : r.diverse === false
          ? 'اتسجل ' + r.student.name + '، بس كل اللقطات زاوية واحدة. سجّله تاني وهو بيلف وشه شوية يبقى أقوى.'
          : advice === 'usable'
            ? 'اتسجل ' + r.student.name + '. لو الكاميرا ما عرفتكش، سجّله تاني في نور أحسن.'
            : 'تم تسجيل ' + r.student.name + '. قف قدام الكاميرا وهيتعرّف عليه.';
      $('#enrollName').value = '';
      if (groupPicker) groupPicker.set('', true);
      $('#enrollConsent').value = '';
      refreshSheet();
    });
  });

  card.addEventListener('click', function (e) {
    if (e.target.closest('[data-reload]')) { location.reload(); return; }
    if (e.target.closest('[data-retry]')) {
      // A retry that only reopened the camera left a failed engine failure
      // stuck; the whole bring-up runs again, overlay and all.
      paintIdle();
      boot.dataset.done = '0';
      if (!modelsReady) bootMsg('بننزّل محرك التعرف…');
      bringUp();
    }
  });

  /* ---------------- design-review states ---------------- */

  // Puts the reticle where the guide sits and paints a state without running
  // the detector. Used for screenshots and design review, not in normal use.
  function frameOnGuide(tone) {
    var g = $('#guide');
    var r = g.getBoundingClientRect();
    frame.style.width = r.width + 'px';
    frame.style.height = r.height + 'px';
    frame.style.transform = 'translate3d(' + r.left.toFixed(1) + 'px,' + r.top.toFixed(1) + 'px,0)';
    g.style.opacity = '0';
    reticle.dataset.face = '1';
    reticle.dataset.tone = tone;
    tag.dataset.on = '1';
    tag.textContent = tone === 'unknown' ? 'مش متسجّل'
      : tone === 'matched' ? 'متعرّف عليه'
      : 'بنتعرّف…';
  }

  function demo(name) {
    paused = true;
    if (name === 'matched') {
      state = 'matched';
      paintMatched({ name: 'أحمد محمود' }, 'تم تسجيل حضورك · ' + fmtTime(new Date()) + ' · رياضيات · ١ ثانوي');
      frameOnGuide('matched');
    } else if (name === 'unknown') {
      state = 'unknown';
      paintUnknown();
      frameOnGuide('unknown');
    } else if (name === 'closed') {
      state = 'closed';
      paintClosedAbsent({ name: 'أحمد محمود' }, { group: store.listGroups()[0] || null });
      frameOnGuide('unknown');
    } else if (name === 'notyet') {
      state = 'notyet';
      var g1 = store.listGroups()[0] || null;
      var g2 = store.listGroups()[1] || null;
      paintNotYet({ name: 'أحمد محمود' }, { ok: false, reason: 'not-started', group: g2, open: g1 });
      frameOnGuide('unknown');
    } else if (name === 'camera') {
      camOn = false;
      clearReticle();
      live.dataset.off = '1';
      live.querySelector('span').textContent = 'الكاميرا وقفت';
      paintCameraStopped('ended');
    } else if (name === 'closed') {
      state = 'idle';
      paintIdle();
      clearReticle();
    } else if (name === 'settings') {
      openSheet();
    } else {
      state = 'idle';
      paintIdle();
      clearReticle();
      $('#guide').style.opacity = '';
    }
    return state;
  }

  /* The teacher's decision has to land back here: the moment he enrols the
     face or marks it a visitor, this tab reloads the store and rebuilds the
     matcher, so an enrolled face is recognised from the next frame. */
  window.addEventListener('storage', function (e) {
    if (e.key !== store.key) return;
    var before = store.listStudents().length;
    store.db = store._load();
    face.rebuild(store.listStudents());
    refreshSheet();

    // The teacher may have just enrolled the person standing right here. If
    // the card says "not enrolled" the kiosk re-checks now, on the next
    // frame, instead of making them wait out the lock and step back in.
    if (store.listStudents().length !== before && (state === 'unknown' || state === 'matched')) {
      cardUntil = 0;
      matchStreak = 0;
      unknownStreak = 0;
      lastMatchedId = null;
      toIdle();
    }
  });

  /* ---------------- boot ---------------- */

  tickClock();
  setInterval(tickClock, 15000);
  paintIdle();
  refreshSheet();

  var api = {
    ready: null,
    enroll: enrollFace,
    students: function () { return store.listStudents(); },
    store: store,
    snapshot: function () {
      return {
        state: state,
        cam: camOn,
        models: modelsReady,
        tensors: tensors,
        frames: frames,
        students: store.listStudents().length,
        today: store.stats().today
      };
    },
    reset: function () {
      store.reset();
      face.rebuild([]);
      lastMatchedId = null;
      toIdle();
      refreshSheet();
    },
    pause: function (v) { paused = !!v; },
    demo: demo,
    /* the self-check's four bands, exposed so they can be tested without a
       camera: same function the sheet paints from, so a test cannot drift */
    checkBand: checkBand,
    /* pull the roster now, the way the timer does */
    refreshRoster: refreshRoster,
    roster: function () { return { students: store.listStudents().length, key: rosterKey, ms: ROSTER_MS }; },
    config: function (o) {
      if (!o) return { needMatch: NEED_MATCH, needUnknown: NEED_UNKNOWN };
      if (o.needMatch) NEED_MATCH = o.needMatch;
      if (o.needUnknown) NEED_UNKNOWN = o.needUnknown;
      return { needMatch: NEED_MATCH, needUnknown: NEED_UNKNOWN };
    }
  };
  window.FaceGate = api;

  var STATIC = /[?&]static=1/.test(location.search);

  /* Camera first, then the engine, and the overlay stays up for both. Hiding it
     when the camera opens would leave a student standing in front of a card
     that says «جاهز» while nothing is being detected and nothing is arriving. */
  function bringUp() {
    return startCamera()
      .then(function () {
        if (STATIC) { boot.dataset.done = '1'; return null; }
        // two different waits: the bytes for the engine, then the compile.
        // Saying «بنجهّز الكاميرا» while a download is running is a lie.
        bootMsg('بننزّل محرك التعرف…');
        paintWaiting();
        return face.load();
      })
      .then(function () {
        if (STATIC) return true;
        bootMsg('بنشغّل الكاميرا…');
        /* The engine reuses the last five landmarks for up to two frames to
           skip the detector, which is about a third of a frame on a phone. It
           is safe only because the box cannot outlive a visit: the engine
           drops it on a greeting, on an identity change, on a failed match and
           on every rebuild. Measured before that was true, one person's
           descriptor embedded against the previous photograph's landmarks went
           from 0.77 to 1.25 - refused - which is why the box must never cross
           an identity boundary. If the kiosk ever stops resetting on a
           greeting, this line is the one to turn back to 0. */
        if (face && typeof face.setTracking === 'function') face.setTracking(2);
        modelsReady = true;
        if (sync) {
          /* The roster is the cloud's. Until the first pull lands the gallery
             stays empty and the door says it is fetching: recognising from a
             remembered copy is exactly how a deleted student keeps walking in. */
          rosterReady = false;
          paintFetching();
          waitRoster();
        } else {
          rosterReady = true;
          face.rebuild(store.listStudents());
        }
        // a build that cannot count faces cannot refuse a crowd, so it does not
        // greet anybody rather than guessing which student it is looking at
        if (typeof face.faceCount === 'function') paintIdle(); else paintNoFaceCheck();
        boot.dataset.done = '1';
        loop();
        return true;
      })
      .catch(function (e) {
        console.warn('FaceGate bring-up:', (e && e.message) || e);
        boot.dataset.done = '1';
        if (!camOn) camError(e);
        else {
          noteDiagnostic('engine', (e && e.message) || e);
          paintError('مش عارفين نجهّز الكاميرا دلوقتي', 'قول للمستر.', 'reload');
        }
        return false;
      });
  }

  api.ready = bringUp();
})();
