/* FaceGate kiosk — the whole build step.
   ------------------------------------------------------------------
   Nothing is compiled and nothing is generated except one file. This
   repository already holds the site that is served; the build only writes
   assets/js/env.js, which the pages load before config.js.

   Vercel, only if you want the Imgbb key live:
     Build Command      node build.mjs
     Output Directory   .
     Environment        IMGBB_KEY

   Import the repository with the default settings and it works too: the
   committed env.js is empty, so an unknown face stays on the device as a
   small local image instead of being uploaded, and everything else is the
   same.

   Sign-in is Firebase Authentication's own Google provider, so there is no
   OAuth client id and nothing else is built here.
*/
import { writeFileSync } from 'node:fs';

const imgbb = (process.env.IMGBB_KEY || '').trim();

const js =
  '/* Written by build.mjs at build time. Do not edit by hand: the next build\n' +
  '   overwrites this file. The committed copy is empty. */\n' +
  'window.FaceGateEnv = ' + JSON.stringify({ imgbbKey: imgbb, app: 'kiosk' }) + ';\n';

writeFileSync(new URL('./assets/js/env.js', import.meta.url), js);
console.log('env.js written · imgbbKey ' + (imgbb ? 'set' : 'empty'));
