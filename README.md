# FaceGate — the camera kiosk

This repository is the kiosk app itself, ready to serve. It is the only place a
face is ever taken.

- Entry: `index.html` (the camera screen). `/` serves it.
- Service worker cache: `facegate-kiosk-v16`
- There is no admin page, no admin script and no admin stylesheet here:
  `/admin.html` and `/assets/js/admin.js` are 404 on purpose.

## Vercel

- Framework Preset: **Other**
- Build Command: `node build.mjs kiosk` (it writes `assets/js/env.js` from the
  environment and leaves the files alone, because this tree is already built)
- Output Directory: `.`
- Environment variable: `IMGBB_KEY` — the only one. Without it a stranger's
  frame stays on the device instead of being uploaded.

Firebase keys are not environment variables: they live in `assets/js/config.js`
and both apps read the same file, which is what makes them talk to the same
Firebase project.

## What is in here

The camera screen, the face engine (`assets/js/face-engine.js`), its runtime
(`assets/vendor/ort/`) and the two models (`assets/models/`), the store and its
Firebase mirror, the sign-in page, and `measure.html` for measuring this phone's
own recognition distances.
