/* FaceGate — accounts
   ------------------------------------------------------------------
   Every teacher signs in with Google and gets his own account. The
   account is what separates one teacher's students, attendance and money
   from the next teacher's: the store is keyed by accountId, so nothing
   crosses between accounts even on one device.

   First sign-in asks for the account name (the centre's name). After
   that the session is kept on the device for 30 days so a phone that
   lives in the centre does not ask again every morning.

   Sign-in is Google Identity Services. Until an OAuth client id exists
   (CONFIG.googleClientId), the login page offers a demo account so the
   flow can be walked end to end; the moment the id is filled in, the
   real Google button replaces it.

   Firebase Auth, when it arrives, replaces signInGoogle() and read()
   with the same methods and nothing else in the app changes.
*/

(function () {
  'use strict';

  var SESSION = 'facegate.session';
  var ACCOUNTS = 'facegate.accounts';

  var SITE = window.FaceGateConfig || {};
  var CONFIG = {
    // Comes from config.js, the one place keys are pasted.
    googleClientId: SITE.googleClientId || '',
    firebaseApiKey: (SITE.firebase && SITE.firebase.apiKey) || '',
    days: 30
  };

  function key(email) {
    return String(email || '').toLowerCase().trim();
  }

  function readAccounts() {
    try { return JSON.parse(localStorage.getItem(ACCOUNTS) || '{}') || {}; }
    catch (e) { return {}; }
  }

  function saveAccounts(a) {
    try { localStorage.setItem(ACCOUNTS, JSON.stringify(a)); } catch (e) {}
  }

  // The account record for an email, or null if this teacher never named one.
  function accountFor(email) {
    return readAccounts()[key(email)] || null;
  }

  function read() {
    try {
      var s = JSON.parse(localStorage.getItem(SESSION) || 'null');
      if (!s || !s.email) return null;
      if (s.exp && Date.now() > s.exp) { localStorage.removeItem(SESSION); return null; }
      return s;
    } catch (e) { return null; }
  }

  function save(s) {
    localStorage.setItem(SESSION, JSON.stringify(s));
    return s;
  }

  function write(profile) {
    var k = key(profile.email);
    var acct = accountFor(k);
    return save({
      email: profile.email,
      name: profile.name || profile.email,
      picture: profile.picture || null,
      sub: profile.sub || null,
      accountId: k,                       // the tenant key the store is namespaced by
      accountName: acct ? acct.accountName : null,
      at: Date.now(),
      exp: Date.now() + CONFIG.days * 86400000
    });
  }

  // A session exists but the teacher has not named his account yet.
  function named(s) {
    return !!(s && s.accountName);
  }

  // Gives the signed-in teacher's account its name. Creates it once.
  function nameAccount(name) {
    var s = read();
    if (!s) return null;
    name = String(name || '').trim();
    if (!name) return null;
    var a = readAccounts();
    var k = key(s.email);
    a[k] = { email: s.email, accountName: name, createdAt: (a[k] && a[k].createdAt) || Date.now() };
    saveAccounts(a);
    s.accountName = name;
    return save(s);
  }

  /* ---------------- Firebase, when it is configured ----------------
     The token comes from the Firebase auth module, not from hand-written REST:
     the SDK owns the refresh timer, the persistence across a reload and the
     cases where a refresh fails, and that is exactly the code that goes wrong
     invisibly when an app writes all afternoon and then stops. The store's own
     upload path stays ours; only the identity is theirs.

     The account key is the Firebase UID. Not the email, not a name from
     config.js: the UID is what Firestore rules can check, and it is the only
     thing standing between one teacher's two hundred students and another's. */

  var fbApp = null;

  function firebaseOn() {
    var f = (window.FaceGateConfig && window.FaceGateConfig.firebase) || {};
    return !!(f.apiKey && f.projectId && f.authDomain && f.appId && window.firebase);
  }

  function fbInit() {
    if (!firebaseOn()) return null;
    if (fbApp) return fbApp;
    var f = window.FaceGateConfig.firebase;
    var cfg = {
      apiKey: f.apiKey, authDomain: f.authDomain, projectId: f.projectId,
      storageBucket: f.storageBucket, messagingSenderId: f.messagingSenderId, appId: f.appId
    };
    fbApp = (window.firebase.apps && window.firebase.apps.length)
      ? window.firebase.app() : window.firebase.initializeApp(cfg);
    // the emulator suite, when config says so: same calls, a local server
    if (window.FaceGateConfig.emulator && window.FaceGateConfig.emulator.auth) {
      window.firebase.auth().useEmulator(window.FaceGateConfig.emulator.auth);
    }
    return fbApp;
  }

  function saveFbUser(user) {
    var s = read();
    if (!s || !user) return '';
    s.uid = user.uid;
    s.fbEmail = user.email || null;
    save(s);
    return user.uid;
  }

  /* A token good right now. The SDK caches it and refreshes it on its own; this
     only asks for one and writes the uid onto the session. */
  function fbToken() {
    if (!firebaseOn()) return Promise.resolve('');
    var app = fbInit();
    if (!app) return Promise.resolve('');
    var u = window.firebase.auth().currentUser;
    if (!u) return Promise.resolve('');
    saveFbUser(u);
    return u.getIdToken().catch(function () { return u.getIdToken(true); })
      .then(function (t) {
        var s = read();
        if (s) { s.fbToken = t; save(s); }
        return t;
      })
      .catch(function () { return ''; });
  }

  /* Sign-in through Firebase, so the token, the persistence and the refresh all
     belong to it. A browser that blocks the popup falls back to the redirect. */
  function signInFirebase() {
    var app = fbInit();
    if (!app) return Promise.reject(new Error('no-firebase'));
    var auth = window.firebase.auth();
    var provider = new window.firebase.auth.GoogleAuthProvider();
    return auth.signInWithPopup(provider).catch(function (e) {
      if (e && (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment')) {
        return auth.signInWithRedirect(provider).then(function () { return null; });
      }
      throw e;
    }).then(function (res) {
      if (!res || !res.user) return null;
      var user = res.user;
      write({ email: user.email, name: user.displayName || user.email,
        picture: user.photoURL || null, sub: user.uid });
      saveFbUser(user);
      return fbToken().then(function () { return read(); });
    });
  }

  function signOut() {
    localStorage.removeItem(SESSION);
    // the Firebase user lives in the SDK's own storage; leaving it there would
    // let the next page load find a user with no session, which is a state
    // nothing in the app is built for
    try { if (firebaseOn()) window.firebase.auth().signOut(); } catch (e) {}
  }

  // The camera is only reachable with a named account.
  function requireSession() {
    var s = read();
    if (!named(s)) {
      location.replace('login.html');
      return null;
    }
    return s;
  }

  function decodeJwt(token) {
    var part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    var json = decodeURIComponent(atob(part).split('').map(function (c) {
      return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
    }).join(''));
    return JSON.parse(json);
  }

  function loadGis() {
    if (window.google && window.google.accounts) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.defer = true;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('gis failed to load')); };
      document.head.appendChild(s);
    });
  }

  // Resolves with the stored session, or rejects with a readable reason.
  function signInGoogle() {
    if (!CONFIG.googleClientId) return Promise.reject(new Error('no-client-id'));
    return loadGis().then(function () {
      return new Promise(function (resolve, reject) {
        window.google.accounts.id.initialize({
          client_id: CONFIG.googleClientId,
          callback: function (res) {
            try {
              var p = decodeJwt(res.credential);
              resolve(write({ email: p.email, name: p.name, picture: p.picture, sub: p.sub }));
            } catch (e) { reject(e); }
          },
          auto_select: false,
          cancel_on_tap_outside: true
        });
        window.google.accounts.id.prompt(function (n) {
          if (n.isNotDisplayed && n.isNotDisplayed()) reject(new Error('google prompt blocked'));
          if (n.isSkippedMoment && n.isSkippedMoment()) reject(new Error('dismissed'));
        });
      });
    });
  }

  window.FaceGateAuth = {
    CONFIG: CONFIG,
    session: read,
    accountFor: accountFor,
    named: named,
    nameAccount: nameAccount,
    write: write,
    loadGis: loadGis,
    signInGoogle: signInGoogle,
    signOut: signOut,
    fbToken: fbToken,
    firebaseOn: firebaseOn,
    signInFirebase: signInFirebase,
    uid: function () { var s = read(); return (s && s.uid) || ''; },
    requireSession: requireSession,
    googleReady: function () { return !!CONFIG.googleClientId; }
  };
})();
