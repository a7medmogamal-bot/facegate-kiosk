/* FaceGate — the one place to paste keys.
   ------------------------------------------------------------------
   Fill these in and both sites pick them up. Nothing else needs editing.

   1. firebase  — Firebase console > Project settings > Your apps > SDK setup
                  and configuration. Paste the six values as they appear.
                  Empty means the sites run on this device's local storage,
                  which is how they work before Firebase is connected.

   2. imgbbKey  — not set here on a deployed site: build.mjs writes it into
                  assets/js/env.js from Vercel's IMGBB_KEY environment
                  variable, and this file reads it from there. Empty means an
                  unknown face stays on this device as a small local image
                  instead of being uploaded, so the notification still works.

   3. googleClientId — Google Cloud console > APIs & services > Credentials >
                  OAuth client ID (Web application). Add the site's domain
                  to Authorised JavaScript origins. Set it below, in this
                  file: it is a public identifier that ships in the browser
                  anyway, so it is not kept in a Vercel environment variable.
                  Empty means the Google sign-in button explains that it is
                  not configured yet.
*/

window.FaceGateConfig = {

  firebase: {
    apiKey: 'AIzaSyB38-Whi8OijB3t8VjH7eGCJfu8iXFKbs4',
    authDomain: 'facegatesystem.firebaseapp.com',
    projectId: 'facegatesystem',
    storageBucket: 'facegatesystem.firebasestorage.app',
    messagingSenderId: '834789890314',
    appId: '1:834789890314:web:8a42456284cac01665c2f3'
  },

  /* set by build.mjs through assets/js/env.js, from Vercel's environment */
  imgbbKey: (window.FaceGateEnv && window.FaceGateEnv.imgbbKey) || '',

  /* Only for the Firebase emulator suite, the local stand-in used by
     test/emulator-run.sh. Add ?emu=1 to the page's URL and the app talks to the
     emulators instead of Google. A deployed site never has that parameter, so
     these values are never used in front of a teacher. */
  emulator: /(?:^|[?&])emu=1/.test(location.search)
    ? { auth: 'http://127.0.0.1:9099', firestore: 'http://127.0.0.1:8181/v1', projectId: 'demo-facegate' }
    : null,

  /* paste the Google OAuth client id between these quotes, nothing else */
  googleClientId: ''

};
