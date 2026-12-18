/* FaceGate — the whole build step.
   ------------------------------------------------------------------
   The site is static, so this is the only thing that runs on Vercel. It takes
   the environment variables and writes them into assets/js/env.js, which the
   pages load before config.js.

   Three ways to run it:

     node build.mjs          one site with both apps in it, built in place.
                             This is what the first deployment uses; Output
                             Directory `.`.
     node build.mjs kiosk    the camera only, written to dist/kiosk.
                             No admin page and no admin code in the output.
     node build.mjs admin    the teacher's dashboard only, written to
                             dist/admin. No face engine and no models in the
                             output; it does not run one.

   For the two-project setup, Vercel runs one command per project and serves
   one output folder per project:

     kiosk   Build Command `node build.mjs kiosk`   Output Directory `dist/kiosk`
     admin   Build Command `node build.mjs admin`   Output Directory `dist/admin`

   Either way the pages read the same assets/js/config.js, so both projects
   talk to the same Firebase project. If a variable is missing the value is
   empty, and the app degrades the way it already does: photos stay on the
   device, the login page says Google is not set up yet, and the admin says it
   is not connected instead of showing an empty centre.
*/
import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const app = (process.argv[2] || '').trim().toLowerCase();

const imgbb = (process.env.IMGBB_KEY || '').trim();

function envSource(forApp) {
  return '/* Written by build.mjs at build time. Do not edit by hand: the next build\n' +
    '   overwrites this file. The committed copy is empty. */\n' +
    'window.FaceGateEnv = ' +
    JSON.stringify({ imgbbKey: imgbb, app: forApp }) + ';\n';
}

const envJs = envSource(app || 'both');

const report = 'env.js written · imgbbKey ' + (imgbb ? 'set' : 'empty');

/* A repo that is already the built app (the two public repos are exactly that)
   still carries this file and the documented build command, which on Vercel is
   `node build.mjs` with no argument at all. There is no source tree to copy
   from there: the app's own files are the root. So the build reads which app
   the tree is, writes env.js for that app, leaves every other file alone, and
   says what it decided. A bare run and an explicit argument both land here, so
   neither deploy can fail because a word was missing from a build command. */
const builtKiosk = existsSync(join(root, 'assets/js/kiosk.js')) && !existsSync(join(root, 'assets/js/admin.js'));
const builtAdmin = existsSync(join(root, 'assets/js/admin.js')) && !existsSync(join(root, 'assets/js/kiosk.js'));
const detected = builtKiosk ? 'kiosk' : builtAdmin ? 'admin' : '';

if (detected && (!app || app === detected)) {
  writeFileSync(join(root, 'assets/js/env.js'), envSource(detected));
  console.log('this tree is the built ' + detected + ' app' +
    (app ? '' : ' (worked out from the tree: no argument was given)') +
    ' · nothing else touched · ' + report);
  process.exit(0);
}

if (detected && app && app !== detected) {
  console.error('build.mjs: this tree is the built ' + detected + ' app, but "' + app +
    '" was asked for. Use no argument, or "' + detected + '".');
  process.exit(1);
}

/* ---------------- the one-site build: unchanged behaviour ---------------- */
if (!app) {
  writeFileSync(join(root, 'assets/js/env.js'), envJs);
  console.log(report);
  process.exit(0);
}

if (app !== 'kiosk' && app !== 'admin') {
  console.error('build.mjs: unknown app "' + app + '". Use kiosk or admin, or no argument for the one-site build.');
  process.exit(1);
}

/* ---------------- what each app is made of ---------------- */

// Both apps: the sign-in page and everything the store is built on.
const SHARED = [
  'login.html',
  'assets/css/fonts.css',
  'assets/css/login.css',
  'assets/css/picker.css',
  'assets/fonts/alex-arabic.woff2',
  'assets/fonts/alex-latin.woff2',
  'assets/js/config.js',
  'assets/js/auth.js',
  'assets/js/store.js',
  'assets/js/store-sync.js',
  'assets/js/photos.js',
  'assets/js/picker.js',
  'assets/js/login-card.js',
  'assets/js/login.js',
  'assets/vendor/firebase/firebase-app-compat.js',
  'assets/vendor/firebase/firebase-auth-compat.js',
  'assets/icons/icon-192.png',
  'assets/icons/icon-512.png',
  'assets/icons/maskable-512.png',
  'assets/icons/apple-touch-icon.png'
];

// The kiosk: the camera, the face engine, its runtime and its two models, and
// the diagnostic page (measure.html) on the same origin, so the person testing
// opens one URL on the phone and its numbers can be filed from there.
const KIOSK = SHARED.concat([
  'manifest.webmanifest',
  'measure.html',
  'assets/css/kiosk.css',
  'assets/js/face-engine.js',
  'assets/js/kiosk.js',
  'assets/vendor/ort/ort.min.js',
  'assets/vendor/ort/ort-wasm-simd-threaded.mjs',
  'assets/vendor/ort/ort-wasm-simd-threaded.wasm',
  'assets/models/det_500m.onnx',
  'assets/models/w600k_mbf_q8.onnx'
]);

// The teacher's dashboard: no camera, no capture, and none of the engine. A
// face is taken at the camera and nowhere else, so this project does not ship
// the runtime or the models at all: 15 MB of weights that no page here could
// use are 15 MB of the teacher's data plan.
const ADMIN = SHARED.concat([
  'assets/css/admin.css',
  'assets/js/insights.js',
  'assets/js/admin.js',
  'assets/js/vendor/qrcode.js'
]);

/* One number lives in two places: the engine's matchThreshold, and the copy the
   dashboard uses to group stranger alerts and to spot one face under two names.
   A build that let them drift would group the wrong faces and say nothing, so
   it stops here instead. */
const tEngine = (readFileSync(join(root, 'assets/js/face-engine.js'), 'utf8')
  .match(/matchThreshold:\s*([\d.]+)/) || [])[1];
const tAdmin = (readFileSync(join(root, 'assets/js/admin.js'), 'utf8')
  .match(/var FACE_THRESHOLD = ([\d.]+)/) || [])[1];
if (!tEngine || !tAdmin || Number(tEngine) !== Number(tAdmin)) {
  console.error('threshold drift: face-engine.js matchThreshold ' + tEngine +
    ' vs admin.js FACE_THRESHOLD ' + tAdmin + ' — fix the two numbers, then build.');
  process.exit(1);
}

const files = app === 'kiosk' ? KIOSK : ADMIN;
const entry = app === 'kiosk' ? 'index.html' : 'admin.html';
const out = join(root, 'dist', app);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const written = [];
for (const f of files) {
  const dst = join(out, f);
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(join(root, f), dst);
  written.push(f);
}

// The app's own entry is the root index of its project, so the two links are
// just the two domains: no /admin.html to remember, and no admin page inside
// the kiosk's output to find.
copyFileSync(join(root, entry), join(out, 'index.html'));
writeFileSync(join(out, 'assets/js/env.js'), envJs);

/* The diagnostic page loads the Firebase web config by itself, without
   config.js, so the same object is written here from config.js at build time
   instead of being copied by hand into a second file that can drift. */
if (app === 'kiosk') {
  const cfgSrc = readFileSync(join(root, 'assets/js/config.js'), 'utf8');
  const fb = (cfgSrc.match(/firebase:\s*\{([\s\S]*?)\},/) || [, ''])[1].trim();
  writeFileSync(join(out, 'assets/js/firebase-config.js'),
    '/* Written by build.mjs from assets/js/config.js. Do not edit by hand.\n' +
    '   measure.html reads this; the kiosk itself reads config.js. */\n' +
    'window.FACEGATE_FIREBASE = {\n  ' + fb + '\n};\n');
  written.push('assets/js/firebase-config.js');
}

/* A page that still asked for a file this app does not ship would load with a
   hole in it, so the tags pointing at files that are not in the output are
   removed: the kiosk stops pulling the QR library it never calls, and the
   dashboard stops asking for the face engine it was built without. */
for (const page of ['index.html', 'login.html']) {
  const p = join(out, page);
  const before = readFileSync(p, 'utf8');
  const after = before.replace(/[ \t]*<(script|link)\b[^>]*?(?:src|href)="([^"]+)"[^>]*>\s*(?:<\/script>)?\n?/g,
    (tag, kind, href) => (existsSync(join(out, href)) ? tag : ''));
  if (after !== before) writeFileSync(p, after);
}

// The service worker follows the app: one cache name per app so the two
// domains never share a cache, and a list built from the files actually
// written, so the kiosk never asks for an admin file it does not have and the
// admin never asks for a model that is not in its output.
const cache = 'facegate-' + app + '-v17';
const shell = ['.', 'index.html', 'assets/js/env.js']
  .concat(written.filter((f) => f !== 'index.html'))
  .map((f) => "  './" + f + "'")
  .join(',\n');

let sw = readFileSync(join(root, 'sw.js'), 'utf8');
sw = sw.replace(/const CACHE = '[^']+';/, "const CACHE = '" + cache + "';");
sw = sw.replace(/const SHELL = \[[\s\S]*?\];/, 'const SHELL = [\n' + shell + '\n];');
writeFileSync(join(out, 'sw.js'), sw);

const bytes = written.reduce((n, f) => n + statSync(join(out, f)).size, 0);
console.log('built ' + app + ' → dist/' + app + ' · ' + (written.length + 1) + ' files · ' +
  (bytes / 1048576).toFixed(2) + ' MB · cache ' + cache + ' · ' + report);
