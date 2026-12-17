# FaceGate — camera kiosk

The phone that stands at the door. A student looks at the camera, the browser
recognises them on the device and marks them present. Nothing is sent anywhere
unless a stranger's face is photographed.

## Deploying it

Import this repository in Vercel and change nothing: it is a plain static site
at the root, no framework, no build, no output directory. That version runs
fully on the phone and keeps its data there.

To let a stranger's photo reach the teacher's phone from another device, add
the Imgbb key:

| Vercel field | Value |
| --- | --- |
| Build Command | `node build.mjs` |
| Output Directory | `.` |
| Environment Variable | `IMGBB_KEY` = the key from imgbb.com |

The build writes only `assets/js/env.js`. Everything else is already here.

## Sign-in

Firebase Authentication's own Google provider. There is no OAuth client id to
set: the site's domain only has to be listed in the Firebase project under
Authentication → Settings → Authorized domains.

## What this repository does not contain

No teacher dashboard, no admin page, no face models for enrolment: the engine
it ships is only what recognition needs. The dashboard is a separate site.
