/* FaceGate — the sign-in card
   ------------------------------------------------------------------
   One implementation, two places: the login page and the kiosk's gate. The
   kiosk starts with the same card the login page shows, so a teacher who opens
   the camera site is asked to sign in rather than bounced to another address,
   and there is only one copy of the sign-in logic to keep right.

   Order of preference:
     1. Firebase, when config.js carries a project: it creates the user whose
        uid is the account path, and it owns the token and its refresh. Nothing
        syncs without that user, so this is the path that matters.
     2. Google Identity Services, only when there is a client id and no
        Firebase. It proves who the teacher is but gives no uid, so the account
        stays on the device.
     3. The demo account, until either of those exists.
*/

(function () {
  'use strict';

  var A = window.FaceGateAuth;

  /* The card is shared by the camera and the dashboard, so it names the place
     it is about to open, and the build tells it which one that is. */
  var DEST = (window.FaceGateEnv && window.FaceGateEnv.app === 'admin') ? 'اللوحة' : 'الكاميرا';

  var HTML =
    '<h2 id="cardTitle">ادخل بحسابك</h2>' +
    '<p class="sub" id="cardSub">بحساب جوجل. أول ما تدخل، ' + DEST + ' بتفتح على طول.</p>' +

    '<div id="signIn" hidden>' +
      '<div id="gsi" class="gsi"></div>' +
      '<button class="btn google" id="googleBtn" type="button">' +
        '<svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true">' +
          '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"></path>' +
          '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"></path>' +
          '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"></path>' +
          '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"></path>' +
        '</svg>' +
        '<span>الدخول بجوجل</span>' +
      '</button>' +

      '<p class="fine">أي مدرس يعمل حسابه من هنا، وطلابه وبياناته بتفضل لوحده. محدش بيشوف بيانات حد.</p>' +

      '<div class="demo" id="demo">' +
        '<span class="demo-k" id="demoWhy">لسه مفيش معرّف جوجل — دخول تجريبي</span>' +
        '<div class="demo-b"><button type="button" data-demo="new">حساب جديد</button></div>' +
      '</div>' +
    '</div>' +

    '<div id="nameStep" hidden>' +
      '<div class="mini" id="nameWho">' +
        '<span class="ini" aria-hidden="true">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">' +
            '<circle cx="12" cy="9" r="3.4"></circle>' +
            '<path d="M5 20c.9-3.3 3.6-5 7-5s6.1 1.7 7 5"></path>' +
          '</svg>' +
        '</span>' +
        '<span class="mini-t"><b id="nameMail">—</b><em>داخل بجوجل</em></span>' +
      '</div>' +
      '<label class="lbl" for="acctName">اسم حسابك</label>' +
      '<input class="inp" id="acctName" type="text" maxlength="40" autocomplete="organization" ' +
             'placeholder="اسم السنتر أو اسمك" spellcheck="false">' +
      '<p class="hint">الاسم ده اللي هيبقى على حسابك، وطلابك وحضورك وفلوسك بيفضلوا عليه لوحدهم.</p>' +
      '<button class="btn primary" id="nameBtn" type="button">افتح ' + DEST + '</button>' +
    '</div>' +

    '<div id="signedIn" class="signed" hidden>' +
      '<div class="who">' +
        '<img id="avatar" alt="" hidden>' +
        '<span class="ini" id="ini" aria-hidden="true">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">' +
            '<circle cx="12" cy="9" r="3.4"></circle>' +
            '<path d="M5 20c.9-3.3 3.6-5 7-5s6.1 1.7 7 5"></path>' +
          '</svg>' +
        '</span>' +
        '<div class="who-t"><b id="whoName">—</b><span id="whoMail">—</span></div>' +
      '</div>' +
      '<button class="btn primary" id="enterBtn" type="button">افتح الكاميرا</button>' +
      '<button class="btn ghost" id="switchBtn" type="button">تسجيل خروج ودخول بحساب تاني</button>' +
    '</div>' +

    '<p class="err" id="err" hidden></p>' +
    '<p class="keep">الجلسة بتفضل على الجهاز ٣٠ يوم، مش هتسجل كل مرة.</p>';

  /* Firebase reports the reason; the teacher needs it in his words, because
     the two failures he can actually fix are in his own console. */
  function fbMessage(e) {
    var code = String((e && (e.code || e.message)) || '');
    if (/operation-not-allowed|configuration-not-found|no-firebase/.test(code)) {
      return 'الدخول بجوجل لسه متفعّلش في Firebase. فعّل جوجل من Authentication.';
    }
    if (/unauthorized-domain/.test(code)) return 'الدومين ده مش مضاف في Authorized domains في Firebase.';
    if (/popup-closed-by-user|cancelled-popup-request|dismissed/.test(code)) return 'الدخول اتلغى. جرّب تاني.';
    if (/popup-blocked/.test(code)) return 'المتصفح قفل النافذة. افتح الصفحة في تاب لوحدها وجرّب.';
    if (/network-request-failed/.test(code)) return 'النت مش راضي يوصل. جرّب تاني.';
    if (/no-client-id/.test(code)) return 'الدخول بجوجل لسه مش متظبط على الموقع ده.';
    return 'الدخول بجوجل مش راضي يشتغل. جرّب تاني بعد شوية.';
  }

  function mount(root, opts) {
    opts = opts || {};
    root.innerHTML = HTML;

    var $ = function (s) { return root.querySelector(s); };
    var blocks = { signIn: $('#signIn'), nameStep: $('#nameStep'), signedIn: $('#signedIn') };
    var err = $('#err');

    function fail(msg) { err.textContent = msg; err.hidden = false; }
    function clearErr() { err.hidden = true; }
    function only(name) {
      Object.keys(blocks).forEach(function (k) { blocks[k].hidden = k !== name; });
    }
    function done(s) {
      if (opts.onSignedIn) opts.onSignedIn(s);
      else location.replace('index.html');
    }

    function render(s) {
      clearErr();
      if (!s) {
        only('signIn');
        $('#cardTitle').textContent = 'ادخل بحسابك';
        $('#cardSub').textContent = 'بحساب جوجل. أول ما تدخل، ' + DEST + ' بتفتح على طول.';
        return;
      }
      if (!A.named(s)) {
        only('nameStep');
        $('#cardTitle').textContent = 'سمّي حسابك';
        $('#cardSub').textContent = 'خطوة واحدة بس، وبعدها ' + DEST + ' بتفتح على طول.';
        $('#nameMail').textContent = s.email;
        var inp = $('#acctName');
        inp.value = '';
        setTimeout(function () { try { inp.focus(); } catch (e) {} }, 60);
        return;
      }
      only('signedIn');
      $('#cardTitle').textContent = 'انت داخل بالفعل';
      $('#cardSub').textContent = 'الحساب محفوظ على الجهاز ده، مش هتسجل تاني.';
      $('#whoName').textContent = s.accountName;
      $('#whoMail').textContent = s.email;
      var img = $('#avatar');
      if (s.picture) { img.src = s.picture; img.hidden = false; $('#ini').hidden = true; }
      else { img.hidden = true; $('#ini').hidden = false; }
    }

    var busy = false;

    /* The token has to be on the session before the kiosk or the admin loads,
       because the mirror is attached from it at page load and cannot be
       attached later. */
    function afterSignIn(s) {
      return A.fbToken().catch(function () { return ''; }).then(function () {
        var now = A.session() || s;
        render(now);
        if (A.named(now)) done(now);
        return now;
      });
    }

    function startFirebase() {
      busy = true;
      $('#googleBtn').disabled = true;
      A.signInFirebase().then(function (s) {
        busy = false;
        $('#googleBtn').disabled = false;
        if (!s) return render(A.session());
        return afterSignIn(s);
      }).catch(function (e) {
        busy = false;
        $('#googleBtn').disabled = false;
        fail(fbMessage(e));
      });
    }

    function startGis() {
      busy = true;
      $('#googleBtn').disabled = true;
      A.signInGoogle().then(function (s) {
        busy = false;
        $('#googleBtn').disabled = false;
        return afterSignIn(s);
      }).catch(function (e) {
        busy = false;
        $('#googleBtn').disabled = false;
        fail(fbMessage(e));
      });
    }

    $('#googleBtn').addEventListener('click', function () {
      if (busy) return;
      clearErr();
      if (A.firebaseOn()) return startFirebase();
      if (A.googleReady()) return startGis();
      $('#demo').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      fail('لسه مفيش معرّف جوجل على الموقع، استخدم الدخول التجريبي تحت.');
    });

    /* Google's own button is only rendered on the older path, where there is a
       client id and no Firebase project: that path proves the email but
       produces no uid, so the account stays on the device. */
    if (!A.firebaseOn() && A.googleReady()) {
      $('#googleBtn').hidden = true;
      var gsi = $('#gsi');
      gsi.hidden = false;
      A.loadGis().catch(function () {}).then(function () {
        if (!window.google) return;
        window.google.accounts.id.initialize({
          client_id: A.CONFIG.googleClientId,
          callback: function (res) {
            try {
              var part = res.credential.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
              var p = JSON.parse(decodeURIComponent(atob(part).split('').map(function (c) {
                return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
              }).join('')));
              afterSignIn(A.write({ email: p.email, name: p.name, picture: p.picture, sub: p.sub }));
            } catch (e) { fail('مش قادرين نقرا حساب جوجل.'); }
          }
        });
        window.google.accounts.id.renderButton(gsi, {
          type: 'standard', theme: 'filled_white', size: 'large',
          shape: 'pill', text: 'signin_with', logo_alignment: 'center',
          locale: 'ar', width: 320
        });
      });
    }

    /* The demo line is the fallback until a Google path exists. With Firebase
       configured but Google not enabled yet, it says that instead of pretending
       the button will work. */
    if (opts.hideDemo) $('#demo').hidden = true;
    if (A.firebaseOn()) $('#demoWhy').textContent = 'الدخول بجوجل لسه مش متظبط — دخول تجريبي';

    $('#demo').addEventListener('click', function (e) {
      var b = e.target.closest('[data-demo]');
      if (!b) return;
      clearErr();
      render(A.write({ email: 'teacher.demo@gmail.com', name: 'مستر أحمد' }));
    });

    function saveName() {
      var v = $('#acctName').value.trim();
      if (!v) { fail('اكتب اسم حسابك الأول.'); return; }
      var s = A.nameAccount(v);
      if (!s) { fail('مش عارفين نحفظ الاسم، جرّب تاني.'); return; }
      clearErr();
      render(s);
      done(s);
    }

    $('#nameBtn').addEventListener('click', saveName);
    $('#acctName').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); saveName(); }
    });

    $('#enterBtn').addEventListener('click', function () { done(A.session()); });

    $('#switchBtn').addEventListener('click', function () {
      A.signOut();
      render(null);
    });

    render(A.session());
    return { render: render, root: root };
  }

  window.FaceGateLoginCard = { mount: mount };
})();
