/* FaceGate — accounts
   ------------------------------------------------------------------
   Every teacher signs in with Google and gets his own account. The
   account is what separates one teacher's students, attendance and money
   from the next teacher's: the store is keyed by accountId, so nothing
   crosses between accounts even on one device.

   First sign-in asks for the account name (the centre's name). After
   that the session is kept on the device for 30 days so a phone that
   lives in the centre does not ask again every morning.

   Sign-in is Firebase Authentication's own Google provider: the SDK opens the
   popup, owns the user, the token and its refresh, and hands us the uid that
   Firestore rules check. There is no OAuth client id of our own to paste
   anywhere: the only thing a deployment needs is its domain listed in the
   Firebase project's Authorized domains.

   Until a Firebase project is configured, the login page offers a demo account
   so a lesson can be run on a device with no setup at all.
*/

(function () {
  'use strict';

  var SESSION = 'facegate.session';
  var ACCOUNTS = 'facegate.accounts';

  var SITE = window.FaceGateConfig || {};
  var CONFIG = {
    // Comes from config.js, the one place keys are pasted.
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

  /* With Firebase configured, Firebase decides whether this browser is signed
     in. Our own record only carries the name and the tenant key, and it lives
     for thirty days, so it can outlive the session it was written for: a phone
     signed out elsewhere, or a token Firebase has already dropped, would still
     find a session here and open a page that cannot save anything. So the page
     asks the SDK, and a browser with no user goes back to the sign-in card. */
  function watchFirebase() {
    if (!firebaseOn()) return;
    if (!fbInit()) return;
    var auth = window.firebase.auth();
    auth.onAuthStateChanged(function (u) {
      if (u) { saveFbUser(u); return; }
      // the SDK resolves the redirect result before it reports no user; give it
      // a moment so a sign-in that just completed is never mistaken for a stale
      // record
      setTimeout(function () {
        if (auth.currentUser) return;
        localStorage.removeItem(SESSION);
        if (location.pathname.indexOf('login') < 0) location.replace('login.html');
      }, 1200);
    });
  }

  window.FaceGateAuth = {
    CONFIG: CONFIG,
    session: read,
    accountFor: accountFor,
    named: named,
    nameAccount: nameAccount,
    write: write,
    signOut: signOut,
    fbToken: fbToken,
    firebaseOn: firebaseOn,
    signInFirebase: signInFirebase,
    watchFirebase: watchFirebase,
    uid: function () { var s = read(); return (s && s.uid) || ''; },
    requireSession: requireSession
  };
})();
