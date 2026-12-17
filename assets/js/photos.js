/* FaceGate — where a stranger's photo lives
   ------------------------------------------------------------------
   One call for the kiosk: upload(dataUrl) gives back {url, deleteUrl}.

   With an Imgbb key in config.js the frame goes to Imgbb and the teacher
   gets the returned link, which is what reaches another device. Without a
   key it stays on this device as a small local image, so the queue still
   works before the key exists.

   The image is deliberately small: 160px on the long side, JPEG. An Imgbb
   link is open to anyone who holds it, so the frame should be no more than
   what a teacher needs to recognise a face at a glance.

   remove() is the single call that deletes the hosted image, and the teacher's
   decision is the only thing that calls it: decide() writes the decision first,
   then deletes, so a failed delete can never cost him the decision.
*/

(function () {
  'use strict';

  var cfg = window.FaceGateConfig || {};
  var KEY = cfg.imgbbKey || '';

  function mode() { return KEY ? 'imgbb' : 'local'; }

  function upload(dataUrl) {
    if (!dataUrl) return Promise.resolve(null);
    if (!KEY) return Promise.resolve({ url: dataUrl, deleteUrl: null, local: true });

    var base64 = String(dataUrl).split(',')[1] || '';
    var form = new FormData();
    form.append('key', KEY);
    form.append('image', base64);
    form.append('name', 'facegate-' + Date.now().toString(36));

    return fetch('https://api.imgbb.com/1/upload', { method: 'POST', body: form })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.success || !j.data) throw new Error('imgbb refused the upload');
        return {
          url: j.data.display_url || j.data.url,
          thumb: j.data.thumb && j.data.thumb.url ? j.data.thumb.url : null,
          deleteUrl: j.data.delete_url || null,
          id: j.data.id || null,
          local: false
        };
      })
      .catch(function (e) {
        // A failed upload must not lose the notification: keep it local.
        console.warn('FaceGate photo upload failed, keeping it on the device:', e);
        return { url: dataUrl, deleteUrl: null, local: true };
      });
  }

  // One call. Safe to call with a local photo (it just resolves).
  function remove(photo) {
    if (!photo || !photo.deleteUrl) return Promise.resolve(false);
    return fetch(photo.deleteUrl, { method: 'GET' })
      .then(function (r) { return r.ok; })
      .catch(function () { return false; });
  }

  window.FaceGatePhotos = {
    mode: mode,
    upload: upload,
    remove: remove
  };
})();
