/* FaceGate — login page wiring
   The card itself is login-card.js, the same one the kiosk gate uses. This page
   is only the frame around it: it mounts the card, and sends a teacher who is
   already signed in straight to the camera.
*/

(function () {
  'use strict';

  var A = window.FaceGateAuth;
  var params = new URLSearchParams(location.search);

  window.FaceGateLoginCard.mount(document.querySelector('#card'), {
    hideDemo: params.get('demo') === '0',
    onSignedIn: function () { location.replace('index.html'); }
  });

  // Straight to the camera, as he asked: no dashboard in between.
  var s = A.session();
  if (s && A.named(s) && params.get('stay') !== '1') location.replace('index.html');
})();
