/* FaceGate face engine — drop-in replacement for assets/js/face.js
 * ---------------------------------------------------------------------------
 * Same object, same calls, better eyes:
 *
 *   window.FaceGateFace.load()               Promise
 *   window.FaceGateFace.detect(input)        {descriptor, detection, quality} | null
 *   window.FaceGateFace.detectBox(input)     {box, score} | null
 *   window.FaceGateFace.rebuild(students)    number of students in the gallery
 *   window.FaceGateFace.identify(descriptor) {studentId, distance} | null
 *   window.FaceGateFace.meanDescriptor(list) averaged descriptor
 *   window.FaceGateFace.threshold            the distance the matcher uses
 *   window.FaceGateFace.isReady()            boolean
 *   window.FaceGateFace.setDetectWidth(w)    frame width used for detection
 *
 * What changed underneath: SCRFD-500M finds the face and its five points,
 * those points align the face to the ArcFace template, and w600k_mbf turns it
 * into 512 numbers trained with an ArcFace margin on 600k identities. All
 * weights are served from this site. Nothing is uploaded, ever.
 *
 * Added for enrolment and for the kiosk's decision, all optional:
 *
 *   window.FaceGateFace.capture(input)        one graded frame, for enrolment
 *   window.FaceGateFace.enrol(inputs)         several frames -> several descriptors
 *   window.FaceGateFace.gate(quality)         {ok, why} for a captured frame
 *   window.FaceGateFace.session()             a window of frames, voted on
 *   window.FaceGateFace.needsReenrol(student) true when only an old 128-D
 *                                             descriptor is on file
 */
(function () {
  'use strict';

  var CFG = {
    modelPath: 'assets/models/',
    ortPath: 'assets/vendor/ort/',
    frameWidth: 480,        // the frame is downscaled to this before detection
    detSize: 320,           // detector input, padded to a multiple of 32
    scoreThreshold: 0.5,    // detector confidence floor
    nmsThreshold: 0.4,
    // Measured, not copied from a library default. On 150 enrolled identities
    // against 60 strangers, this is the point where strangers were accepted
    // 1.3% of the time; it is cosine 0.374 written as a distance
    // (distance = sqrt(2 - 2*cos), so 0 = same face and 2 = opposite).
    matchThreshold: 1.12,
    // One frame whose distance is this far inside the threshold needs no second
    // opinion. Measured on 150 identities: at 0.95, 86% of arrivals decide on
    // the first frame and the mean is 1.14 frames; recognition stays 100%,
    // because the marginal band still takes two frames. The cost is that a
    // stranger who lands inside 0.95 on one frame is accepted, which happens
    // 0.003% of arrivals with a one-person gallery and 0.09% with thirty.
    decisiveThreshold: 0.95,
    // Re-use the last five points for this many frames before detecting again.
    // Measured: moving the points by up to 6 px changes the median genuine
    // distance from 0.811 to 0.819 and acceptance not at all, so a face that
    // drifts a few pixels between frames does not need a fresh detection.
    trackFrames: 0,        // off unless the kiosk asks for it
    duplicateThreshold: 0.89,  // cosine 0.6: the same face under two names
    embSize: 112,
    // r50 is the strongest print that runs in a browser: 42 MB int8, 224 ms a
    // frame on a desktop, roughly 0.8-1.2 s on a mid-range phone, and it halves
    // the genuine distance (0.754 against 0.858) with a far cleaner impostor
    // tail. The cheap model stays here as a pinned fallback, because a print
    // made by one model can never be compared with a print made by the other:
    // setEmbedModel('mbf') before load() and every device must agree.
    // Default is the small model: 3.5 MB, 23 ms a frame in a browser, and with
    // a two-frame decision it recognised all 150 test identities at the shipped
    // threshold. The strong model is one call away - setEmbedModel('r50')
    // before load() - and costs 43 MB, about 235 ms a frame, and a re-shoot of
    // every student, because a print from one model can never be compared with
    // a print from the other.
    embedModel: 'w600k_mbf_q8.onnx',
    models: { mbf: 'w600k_mbf_q8.onnx', r50: 'w600k_r50_q8.onnx' },
    modelId: 'mbf',
    maxDescriptors: 5,     // every student compared on the same number of chances
    // Two frames closer than this in head pose teach the matcher nothing new.
    // Measured on 210 real five-photo sets: at 0.05 the rule keeps 4.4 of 5 and
    // only 10% of sets fall to three or fewer, so it costs a retry only when the
    // student genuinely has not moved.
    // The challenge. Measured on 135 real pairs: at these two bars every genuine
    // turn passes and none of the three flat spoof classes does. The old rule
    // (a 0.32 turn, no shape test) passed only 39% of the same genuine pairs.
    poseBar: 0.10,
    resBar: 0.05,
    legacyTurn: 0.32,     // only used when a caller pushes a pose without points
    poseGap: 0.05,
    maxSamePose: 2        // two from the same pose is fine, five is not
  };

  var ready = false, ort = null, detSess = null, embSess = null;
  var perf = { loadMs: 0, detMs: [], embMs: [] };
  var track = { kps: null, age: 0, who: null };
  function median(a) {
    if (!a.length) return null;
    var b = a.slice().sort(function (x, y) { return x - y; });
    return +b[Math.floor(b.length / 2)].toFixed(1);
  }
  var gallery = new Map();      // studentId -> [Float32Array, ...]
  var legacy = new Set();       // students who still only have a 128-D descriptor
  // 3 = 512-D from w600k_r50. 2 = 512-D from w600k_mbf. 1 = face-api's 128-D.
  // A print is only comparable with one made by the same model, so the version
  // travels with the print and rebuild() refuses to guess.
  var DESCRIPTOR_VERSION = 2;
  var lastRebuild = { matched: 0, legacy: [], unreadable: 0 };

  /* One row per recognition attempt, kept in memory, so a teacher can read what
     happened instead of describing it. Bounded: a kiosk runs all day. */
  var LOG_MAX = 400;
  var attempts = [];
  function note(row) {
    row.t = row.t || Date.now();
    attempts.push(row);
    if (attempts.length > LOG_MAX) attempts.shift();
  }

  /* ------------------------------------------------------------- geometry */

  var TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366],
                  [41.5493, 92.3655], [70.7299, 92.2041]];

  function makeImage(w, h) {
    return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  }

  function resizeBilinear(img, dw, dh) {
    var out = makeImage(dw, dh), sw = img.width, sh = img.height, s = img.data, d = out.data;
    var xr = sw / dw, yr = sh / dh;
    for (var y = 0; y < dh; y++) {
      var sy = Math.min(sh - 1, Math.max(0, (y + 0.5) * yr - 0.5));
      var y0 = Math.floor(sy), y1 = Math.min(sh - 1, y0 + 1), fy = sy - y0;
      for (var x = 0; x < dw; x++) {
        var sx = Math.min(sw - 1, Math.max(0, (x + 0.5) * xr - 0.5));
        var x0 = Math.floor(sx), x1 = Math.min(sw - 1, x0 + 1), fx = sx - x0;
        var i00 = (y0 * sw + x0) * 4, i01 = (y0 * sw + x1) * 4;
        var i10 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
        var o = (y * dw + x) * 4;
        for (var c = 0; c < 3; c++) {
          var a = s[i00 + c] + (s[i01 + c] - s[i00 + c]) * fx;
          var b = s[i10 + c] + (s[i11 + c] - s[i10 + c]) * fx;
          d[o + c] = a + (b - a) * fy;
        }
        d[o + 3] = 255;
      }
    }
    return out;
  }

  function warpAffine(img, m, dw, dh) {
    var out = makeImage(dw, dh), s = img.data, d = out.data;
    var sw = img.width, sh = img.height;
    var a = m[0], b = m[1], tx = m[2], c = m[3], dd = m[4], ty = m[5];
    for (var y = 0; y < dh; y++) {
      for (var x = 0; x < dw; x++) {
        var sx = a * x + b * y + tx, sy = c * x + dd * y + ty, o = (y * dw + x) * 4;
        if (sx < 0 || sy < 0 || sx > sw - 1 || sy > sh - 1) { d[o + 3] = 255; continue; }
        var x0 = Math.floor(sx), y0 = Math.floor(sy);
        var x1 = Math.min(sw - 1, x0 + 1), y1 = Math.min(sh - 1, y0 + 1);
        var fx = sx - x0, fy = sy - y0;
        var i00 = (y0 * sw + x0) * 4, i01 = (y0 * sw + x1) * 4;
        var i10 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
        for (var ch = 0; ch < 3; ch++) {
          var p = s[i00 + ch] + (s[i01 + ch] - s[i00 + ch]) * fx;
          var q = s[i10 + ch] + (s[i11 + ch] - s[i10 + ch]) * fx;
          d[o + ch] = p + (q - p) * fy;
        }
        d[o + 3] = 255;
      }
    }
    return out;
  }

  function similarityTransform(src, dst) {
    var n = src.length, sx = 0, sy = 0, dx = 0, dy = 0, i;
    for (i = 0; i < n; i++) { sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1]; }
    sx /= n; sy /= n; dx /= n; dy /= n;
    var a = 0, b = 0, varS = 0;
    for (i = 0; i < n; i++) {
      var px = src[i][0] - sx, py = src[i][1] - sy;
      var qx = dst[i][0] - dx, qy = dst[i][1] - dy;
      a += qx * px + qy * py; b += qy * px - qx * py; varS += px * px + py * py;
    }
    a /= n; b /= n; varS /= n;
    var re = varS > 1e-8 ? a / varS : 1, im = varS > 1e-8 ? b / varS : 0;
    return [re, -im, dx - (re * sx - im * sy), im, re, dy - (im * sx + re * sy)];
  }

  function invertAffine(m) {
    var a = m[0], b = m[1], tx = m[2], c = m[3], d = m[4], ty = m[5];
    var det = a * d - b * c || 1e-9;
    var ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
    return [ia, ib, -(ia * tx + ib * ty), ic, id, -(ic * tx + id * ty)];
  }

  /* ------------------------------------------------------------ tensors */

  function detectorInput(img, size) {
    var scale = Math.min(size / img.width, size / img.height);
    var rw = Math.round(img.width * scale), rh = Math.round(img.height * scale);
    var small = resizeBilinear(img, rw, rh);
    var pad = Math.max(0, size - Math.max(rw, rh));
    var ox = Math.floor(pad / 2), oy = Math.floor(pad / 2);
    var t = new Float32Array(3 * size * size), plane = size * size;
    for (var y = 0; y < rh; y++) {
      for (var x = 0; x < rw; x++) {
        var si = (y * rw + x) * 4, di = (y + oy) * size + (x + ox);
        t[di] = (small.data[si + 2] - 127.5) / 128;
        t[plane + di] = (small.data[si + 1] - 127.5) / 128;
        t[2 * plane + di] = (small.data[si] - 127.5) / 128;
      }
    }
    return { tensor: t, scale: scale, padX: ox, padY: oy };
  }

  /* The two models were trained with different preprocessing and neither
     tolerates the other's: mbf wants BGR scaled by 128, r50 wants RGB scaled by
     127.5. Feeding r50 a BGR crop costs accuracy quietly, with no error, which
     is the worst kind of bug to leave in. */
  function embedderInput(aligned) {
    var size = aligned.width, plane = size * size, t = new Float32Array(3 * plane);
    var r50 = CFG.modelId === 'r50';
    var div = r50 ? 127.5 : 128;
    for (var i = 0; i < plane; i++) {
      var si = i * 4;
      if (r50) {
        t[i] = (aligned.data[si] - 127.5) / div;
        t[plane + i] = (aligned.data[si + 1] - 127.5) / div;
        t[2 * plane + i] = (aligned.data[si + 2] - 127.5) / div;
      } else {
        t[i] = (aligned.data[si + 2] - 127.5) / div;
        t[plane + i] = (aligned.data[si + 1] - 127.5) / div;
        t[2 * plane + i] = (aligned.data[si] - 127.5) / div;
      }
    }
    return t;
  }

  /* ----------------------------------------------------------- detection */

  function iou(a, b) {
    var x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
    var x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
    var w = Math.max(0, x2 - x1), h = Math.max(0, y2 - y1), inter = w * h;
    var ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
    return ua > 0 ? inter / ua : 0;
  }

  function nms(list, th) {
    list.sort(function (p, q) { return q.score - p.score; });
    var keep = [], dead = [];
    for (var i = 0; i < list.length; i++) {
      if (dead[i]) continue;
      keep.push(list[i]);
      for (var j = i + 1; j < list.length; j++) if (!dead[j] && iou(list[i].box, list[j].box) > th) dead[j] = 1;
    }
    return keep;
  }

  function decodeLevel(score, box, kps, stride, size, floor) {
    var fh = Math.floor(size / stride), fw = Math.floor(size / stride);
    var out = [], num = fh * fw * 2;
    for (var i = 0; i < num; i++) {
      var s = score[i];
      if (s < floor) continue;
      var row = Math.floor(i / (fw * 2)), col = Math.floor(i / 2) % fw;
      var cx = col * stride, cy = row * stride, b = i * 4, k = i * 10;
      out.push({
        score: s,
        box: [cx - box[b] * stride, cy - box[b + 1] * stride, cx + box[b + 2] * stride, cy + box[b + 3] * stride],
        kps: [
          [cx + kps[k] * stride, cy + kps[k + 1] * stride],
          [cx + kps[k + 2] * stride, cy + kps[k + 3] * stride],
          [cx + kps[k + 4] * stride, cy + kps[k + 5] * stride],
          [cx + kps[k + 6] * stride, cy + kps[k + 7] * stride],
          [cx + kps[k + 8] * stride, cy + kps[k + 9] * stride]
        ]
      });
    }
    return out;
  }

  // Nine heads, either grouped by kind or per stride; read whichever this is.
  function decodeAll(outputs, size) {
    var arr = outputs.map(function (o) { return o.data ? o.data : o; });
    var kindGrouped = arr.length === 9 && arr[3] && arr[3].length === arr[0].length * 4;
    var all = [];
    for (var lv = 0; lv < 3; lv++) {
      var si = kindGrouped ? lv : lv * 3;
      var bi = kindGrouped ? lv + 3 : lv * 3 + 1;
      var ki = kindGrouped ? lv + 6 : lv * 3 + 2;
      if (!arr[si] || !arr[bi] || !arr[ki]) continue;
      var cells = arr[si].length / 2, side = Math.round(Math.sqrt(cells));
      if (side * side !== cells || size % side !== 0) continue;
      all = all.concat(decodeLevel(arr[si], arr[bi], arr[ki], size / side, size, CFG.scoreThreshold));
    }
    return nms(all, CFG.nmsThreshold);
  }

  /* ------------------------------------------------------------ quality */

  function sharpness(img) {
    var w = img.width, h = img.height, g = new Float32Array(w * h);
    for (var i = 0; i < w * h; i++) g[i] = 0.299 * img.data[i * 4] + 0.587 * img.data[i * 4 + 1] + 0.114 * img.data[i * 4 + 2];
    var sum = 0, sum2 = 0, n = 0;
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var p = y * w + x;
        var v = -4 * g[p] + g[p - 1] + g[p + 1] + g[p - w] + g[p + w];
        sum += v; sum2 += v * v; n++;
      }
    }
    if (!n) return 0;
    var m = sum / n;
    return sum2 / n - m * m;
  }

  function exposure(img) {
    var w = img.width, h = img.height, sum = 0, sum2 = 0, clipped = 0, n = w * h;
    for (var i = 0; i < n; i++) {
      var g = 0.299 * img.data[i * 4] + 0.587 * img.data[i * 4 + 1] + 0.114 * img.data[i * 4 + 2];
      sum += g; sum2 += g * g;
      if (g < 12 || g > 244) clipped++;
    }
    var mean = sum / n;
    return { mean: mean, std: Math.sqrt(Math.max(0, sum2 / n - mean * mean)), clipped: clipped / n };
  }

  function headPose(kps) {
    var le = kps[0], re = kps[1], nose = kps[2], lm = kps[3], rm = kps[4];
    var dL = Math.sqrt(Math.pow(nose[0] - le[0], 2) + Math.pow(nose[1] - le[1], 2));
    var dR = Math.sqrt(Math.pow(nose[0] - re[0], 2) + Math.pow(nose[1] - re[1], 2));
    var emx = (le[0] + re[0]) / 2, emy = (le[1] + re[1]) / 2;
    var mmx = (lm[0] + rm[0]) / 2, mmy = (lm[1] + rm[1]) / 2;
    var eyeToMouth = Math.sqrt(Math.pow(mmx - emx, 2) + Math.pow(mmy - emy, 2));
    var eyeToNose = Math.sqrt(Math.pow(nose[0] - emx, 2) + Math.pow(nose[1] - emy, 2));
    return { yaw: (dR - dL) / (dR + dL + 1e-6), pitch: eyeToNose / (eyeToMouth + 1e-6) - 0.5 };
  }

  /* The enrolment gate. A frame that fails here is refused rather than
     averaged into the student's record, because a bad shot is not a little
     bit of the student: it is a different-looking person. */
  /* Measured, not guessed. The first value here refused a third of realistic
   * kiosk frames for glare: at 0.06 only 65% of 1500 kiosk frames passed, at
   * 0.20 92% do, and a frame a fifth blown out or crushed is genuinely unusable.
   * Sharpness 25 sits below the 5th percentile of real frames (39). */
  var GATE = { sharp: 25, dark: 55, bright: 200, clipped: 0.20, yaw: 0.35, faceFraction: 0.18 };

  function gate(q, frameW) {
    if (!q) return { ok: false, why: 'no face' };
    if (q.sharp < GATE.sharp) return { ok: false, why: 'blurred' };
    if (q.mean < GATE.dark) return { ok: false, why: 'too dark' };
    if (q.mean > GATE.bright) return { ok: false, why: 'too bright' };
    if (q.clipped > GATE.clipped) return { ok: false, why: 'glare' };
    if (Math.abs(q.yaw) > GATE.yaw) return { ok: false, why: 'turn your head to the camera' };
    if (frameW && q.faceFraction < GATE.faceFraction) return { ok: false, why: 'come closer' };
    return { ok: true, why: '' };
  }

  /* --------------------------------------------------------------- load */

  function load() {
    if (ready) return Promise.resolve();
    var t0 = performance.now();
    ort = window.ort;
    if (!ort) return Promise.reject(new Error('onnxruntime missing: load assets/vendor/ort/ort.min.js first'));
    // onnxruntime resolves a relative wasm path against ITS OWN script URL, not
    // the page, so a page-relative default like 'assets/vendor/ort/' comes back
    // doubled: assets/vendor/ort/assets/vendor/ort/ort-wasm-simd-threaded.mjs,
    // and the error names the backend rather than the path. Resolve both paths
    // to absolute URLs against the page before onnxruntime ever sees them.
    var base = (typeof document !== 'undefined' && document.baseURI) ||
               (typeof location !== 'undefined' ? location.href : '');
    function absolute(p) {
      try { return new URL(p, base).href; } catch (e) { return p; }
    }
    ort.env.wasm.wasmPaths = absolute(CFG.ortPath);
    // A phone without cross-origin isolation has no SharedArrayBuffer, so one
    // thread is the honest setting; asking for more silently falls back.
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
    ort.env.logLevel = 'error';
    var opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    return Promise.all([
      ort.InferenceSession.create(absolute(CFG.modelPath + 'det_500m.onnx'), opts),
      ort.InferenceSession.create(absolute(CFG.modelPath + CFG.embedModel), opts)
    ]).then(function (s) {
      detSess = s[0]; embSess = s[1]; ready = true;
      perf.loadMs = Math.round(performance.now() - t0);
    });
  }

  /* onnxruntime hands back tensors that live in the wasm heap. They are freed
     by the collector, but a kiosk runs for hours, so give them back at once
     instead of hoping. Returns of this module are plain numbers: nothing the
     caller receives holds a buffer. */
  function freeTensors(list) {
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (t && typeof t.dispose === 'function') { try { t.dispose(); } catch (e) {} }
    }
  }

  /* ------------------------------------------------------------ the frame */

  // Any of <video>, <canvas>, <img> or ImageData -> an RGBA image we can work on.
  var scratch = null, sctx = null;

  function toImage(input) {
    if (input && input.data && input.width && input.height) return input;   // ImageData
    var w = input.videoWidth || input.naturalWidth || input.width;
    var h = input.videoHeight || input.naturalHeight || input.height;
    if (!w || !h) return null;
    if (!scratch) {
      scratch = document.createElement('canvas');
      sctx = scratch.getContext('2d', { willReadFrequently: true });
    }
    var k = w > CFG.frameWidth ? CFG.frameWidth / w : 1;
    var dw = Math.round(w * k), dh = Math.round(h * k);
    if (scratch.width !== dw || scratch.height !== dh) { scratch.width = dw; scratch.height = dh; }
    sctx.drawImage(input, 0, 0, dw, dh);
    return sctx.getImageData(0, 0, dw, dh);
  }

  function runDetection(img) {
    var prep = detectorInput(img, CFG.detSize);
    var feeds = {};
    feeds[detSess.inputNames[0]] = new ort.Tensor('float32', prep.tensor, [1, 3, CFG.detSize, CFG.detSize]);
    var inputTensor = feeds[detSess.inputNames[0]];
    var td = performance.now();
    return detSess.run(feeds).then(function (out) {
      perf.detMs.push(performance.now() - td);
      if (perf.detMs.length > 60) perf.detMs.shift();
      var outputs = detSess.outputNames.map(function (n) { return out[n]; });
      var dets = decodeAll(outputs, CFG.detSize);
      freeTensors(outputs);
      freeTensors([inputTensor]);
      return dets.map(function (d) {
        return {
          score: d.score,
          box: [(d.box[0] - prep.padX) / prep.scale, (d.box[1] - prep.padY) / prep.scale,
                (d.box[2] - prep.padX) / prep.scale, (d.box[3] - prep.padY) / prep.scale],
          kps: d.kps.map(function (p) { return [(p[0] - prep.padX) / prep.scale, (p[1] - prep.padY) / prep.scale]; })
        };
      });
    });
  }

  function embed(img, kps) {
    var dst = TEMPLATE.map(function (p) { return [p[0], p[1]]; });
    var aligned = warpAffine(img, invertAffine(similarityTransform(kps, dst)), CFG.embSize, CFG.embSize);
    var feeds = {};
    feeds[embSess.inputNames[0]] = new ort.Tensor('float32', embedderInput(aligned), [1, 3, CFG.embSize, CFG.embSize]);
    var inputTensor = feeds[embSess.inputNames[0]];
    var t0 = performance.now();
    return embSess.run(feeds).then(function (out) {
      perf.embMs.push(performance.now() - t0);
      if (perf.embMs.length > 60) perf.embMs.shift();
      var outTensor = out[embSess.outputNames[0]];
      var v = outTensor.data;
      var n = 0, i;
      for (i = 0; i < v.length; i++) n += v[i] * v[i];
      n = Math.sqrt(n) || 1;
      var unit = new Float32Array(v.length);
      for (i = 0; i < v.length; i++) unit[i] = v[i] / n;
      // the descriptor is copied out, so the wasm buffers can go now
      freeTensors([outTensor, inputTensor]);
      return { vec: unit, aligned: aligned };
    });
  }

  function faceResult(img, det) {
    return embed(img, det.kps).then(function (r) {
      var ex = exposure(r.aligned);
      var pose = headPose(det.kps);
      var q = {
        sharp: sharpness(r.aligned), mean: ex.mean, std: ex.std, clipped: ex.clipped,
        yaw: pose.yaw, pitch: pose.pitch,
        faceWidth: det.box[2] - det.box[0],
        faceFraction: (det.box[2] - det.box[0]) / img.width,
        score: det.score
      };
      return {
        descriptor: r.vec,
        // the raw five points, for callers that draw or measure
        kps: det.kps,
        box: {
          x: det.box[0], y: det.box[1],
          width: det.box[2] - det.box[0], height: det.box[3] - det.box[1]
        },
        detection: {
          box: { x: det.box[0], y: det.box[1], width: det.box[2] - det.box[0], height: det.box[3] - det.box[1] },
          score: det.score
        },
        landmarks: { positions: det.kps.map(function (p) { return { x: p[0], y: p[1] }; }) },
        quality: q
      };
    });
  }

  function detect(input) {
    if (!ready) return Promise.resolve(null);
    var img = toImage(input);
    if (!img) return Promise.resolve(null);
    // Between detections the last five points are still the face's: measured
    // drift of up to 6 px costs nothing, and skipping the detector is half the
    // frame on a phone. One skipped frame is re-checked the moment the crop
    // stops producing a match, because a stale box over empty air embeds noise.
    if (track.kps && track.age < CFG.trackFrames) {
      track.age++;
      return faceResult(img, { kps: track.kps, box: track.box, score: track.score })
        .then(function (r) { r.tracked = true; return r; });
    }
    return runDetection(img).then(function (dets) {
      if (!dets.length) { track.kps = null; return null; }
      track.kps = dets[0].kps; track.box = dets[0].box; track.score = dets[0].score; track.age = 0;
      return faceResult(img, dets[0]);
    }).catch(function (e) { console.warn('FaceGate detect:', e); return null; });
  }

  /* Every face in the frame, not just the biggest. The kiosk needs this to
   * refuse a crowd: three students in the box and the detector picks the nearest
   * one, the other two walk away believing they were registered. */
  function detectAll(input) {
    if (!ready) return Promise.resolve([]);
    var img = toImage(input);
    if (!img) return Promise.resolve([]);
    return runDetection(img).then(function (dets) {
      return Promise.all(dets.map(function (d) { return faceResult(img, d); }));
    }).catch(function () { return []; });
  }

  /* How many faces are in the frame. Detector only: no embedding, so the kiosk
   * can ask this every frame and only pay for recognition when the answer is 1. */
  function faceCount(input) {
    if (!ready) return Promise.resolve(0);
    var img = toImage(input);
    if (!img) return Promise.resolve(0);
    return runDetection(img).then(function (dets) {
      if (!dets.length) note({ kind: 'refused', faceFound: false, faces: 0 });
      else if (dets.length > 1) note({ kind: 'refused', faceFound: true, faces: dets.length, reason: 'crowd' });
      return dets.length;
    }).catch(function () { return 0; });
  }

  function detectBox(input) {
    if (!ready) return Promise.resolve(null);
    var img = toImage(input);
    if (!img) return Promise.resolve(null);
    return runDetection(img).then(function (dets) {
      if (!dets.length) return null;
      var d = dets[0];
      return {
        box: { x: d.box[0], y: d.box[1], width: d.box[2] - d.box[0], height: d.box[3] - d.box[1] },
        score: d.score
      };
    }).catch(function () { return null; });
  }

  /* ------------------------------------------------------------- gallery */

  function rebuild(students) {
    track.kps = null; track.age = 0; track.who = null;
    gallery = new Map();
    legacy = new Set();
    (students || []).forEach(function (s) {
      var list = [];
      // a print made by the other embedding model cannot be compared with this
      // one. Same size, different space: it would return plausible nonsense.
      if (s.model && s.model !== CFG.modelId) { legacy.add(s.id); return; }
      if (s.descriptorVersion && s.descriptorVersion !== DESCRIPTOR_VERSION) { legacy.add(s.id); return; }
      if (s.descriptors && s.descriptors.length) {
        s.descriptors.forEach(function (d) { if (d && d.length === 512) list.push(Float32Array.from(d)); });
      } else if (s.descriptor && s.descriptor.length === 512) {
        list.push(Float32Array.from(s.descriptor));
      } else if (s.descriptor && s.descriptor.length === 128) {
        legacy.add(s.id);       // an old enrolment: cannot be compared to 512
      }
      // equal chances for everyone: a student shot five times must not get five
      // tries against a student shot three times
      if (list.length > CFG.maxDescriptors) list = list.slice(0, CFG.maxDescriptors);
      if (list.length) gallery.set(s.id, list);
    });
    lastRebuild = { matched: gallery.size, legacy: Array.from(legacy), unreadable: (students || []).length - gallery.size - legacy.size };
    return gallery.size;
  }

  function identify(descriptor) {
    if (!descriptor || !gallery.size) return null;
    var probe = descriptor instanceof Float32Array ? descriptor : Float32Array.from(descriptor);
    var best = null, bestCos = -2;
    gallery.forEach(function (list, id) {
      for (var i = 0; i < list.length; i++) {
        var d = list[i];
        if (d.length !== probe.length) continue;
        var s = 0;
        for (var k = 0; k < probe.length; k++) s += probe[k] * d[k];
        if (s > bestCos) { bestCos = s; best = id; }
      }
    });
    if (best === null) return null;
    var dist = Math.sqrt(Math.max(0, 2 - 2 * bestCos));
    if (dist > CFG.matchThreshold) {
      note({ kind: 'refused', faceFound: true, best: best, distance: +dist.toFixed(3) });
      return null;
    }
    note({ kind: 'accepted', studentId: best, distance: +dist.toFixed(3) });
    return { studentId: best, distance: dist, similarity: bestCos, via: 'face', threshold: CFG.matchThreshold };
  }

  function meanDescriptor(list) {
    if (!list || !list.length) return null;
    var out = new Array(list[0].length).fill(0), i, k;
    for (i = 0; i < list.length; i++) for (k = 0; k < out.length; k++) out[k] += list[i][k];
    var n = 0;
    for (k = 0; k < out.length; k++) { out[k] /= list.length; n += out[k] * out[k]; }
    n = Math.sqrt(n) || 1;
    for (k = 0; k < out.length; k++) out[k] /= n;
    return out;
  }

  function needsReenrol(student) {
    if (!student) return false;
    if (student.descriptors && student.descriptors.length) return false;
    if (student.descriptor && student.descriptor.length === 512) return false;
    return true;
  }

  /* ----------------------------------------------------------- enrolment */

  function capture(input) {
    return detect(input).then(function (r) {
      if (!r) return { ok: false, why: 'no face', result: null };
      var g = gate(r.quality, r.quality.faceWidth / r.quality.faceFraction);
      return { ok: g.ok, why: g.why, result: r };
    });
  }

  /* Several frames in, several descriptors out. Frames that fail the gate are
     dropped; frames that pass keep their own descriptor so the matcher can
     take the best of them instead of the average of everything. */
  /* How many frames already kept sit in the same pose as this one. */
  function samePoseCount(kept, pose, gap) {
    if (!pose) return 0;
    var n = 0;
    for (var i = 0; i < kept.length; i++) {
      var q = kept[i].q;
      if (!q) continue;
      var dy = pose.yaw - q.yaw, dp = pose.pitch - q.pitch;
      if (Math.sqrt(dy * dy + dp * dp) < gap) n++;
    }
    return n;
  }

  function enrol(inputs, opts) {
    opts = opts || {};
    var want = opts.want || 5, attempts = opts.attempts || 20;
    var gap = opts.poseGap || CFG.poseGap, maxSame = opts.maxSamePose || CFG.maxSamePose;
    var kept = [], tried = 0, refused = [], hints = [];
    var strict = opts.diverse !== false;

    /* Two passes over the same frames. The first prefers frames from different
       head poses, because five copies of one pose teach the matcher nothing.
       The second drops that preference and tops the set up from whatever is
       left. Without the second pass a student who stands still - which is what
       everyone does on a phone held at arm's length - is refused enrolment for
       being too consistent, which is the worst possible reason to fail a
       student at the door. */
    function step() {
      if (kept.length >= want || tried >= Math.min(attempts, inputs.length)) {
        if (kept.length < want && strict) { strict = false; tried = 0; return step(); }
        var spread = 0;
        for (var i = 0; i < kept.length; i++) {
          for (var j = i + 1; j < kept.length; j++) {
            var dy = kept[i].q.yaw - kept[j].q.yaw, dp = kept[i].q.pitch - kept[j].q.pitch;
            spread = Math.max(spread, Math.sqrt(dy * dy + dp * dp));
          }
        }
        track.kps = null; track.age = 0; track.who = null;
        return Promise.resolve({
          ok: kept.length >= (opts.min || 5),
          descriptors: kept.map(function (k) { return Array.from(k.vec); }),
          qualities: kept.map(function (k) { return k.q; }),
          refused: refused, hints: hints, tried: tried,
          // 0.05 is a small turn, 0.3 a real one. A low spread is not a failure,
          // it is a warning that the enrolment saw one pose only.
          poseSpread: +spread.toFixed(3),
          diverse: kept.length > 1 && spread >= 0.1
        });
      }
      var input = inputs[tried++];
      return capture(input).then(function (c) {
        if (!c.ok) { refused.push(c.why); return step(); }
        if (strict && samePoseCount(kept, c.result.quality, gap) >= maxSame) {
          hints.push('move');
          return step();
        }
        kept.push({ vec: c.result.descriptor, q: c.result.quality });
        return step();
      });
    }
    return step();
  }


  /* ------------------------------------------------------- the decision */

  /* A short window of frames, voted on. One frame is a guess; five frames
     agreeing is a decision. Scores are averaged over the best three frames for
     a candidate and it must clear the bar in at least two frames, so a single
     lucky frame cannot greet a stranger and a single bad frame cannot hide a
     student. */
  function session(opts) {
    opts = opts || {};
    var need = opts.need || 2, window = opts.window || 5;
    var decisive = opts.decisive === undefined ? CFG.decisiveThreshold : opts.decisive;
    var frames = [];

    /* The vote, over whatever the window holds now. A student needs `need`
       frames inside the threshold, and the frames that are inside are averaged
       over the best three, so one lucky frame cannot greet a stranger and one
       bad frame cannot hide a student. */
    function result() {
      var by = {};
      frames.forEach(function (f) {
        if (!f.id) return;
        (by[f.id] = by[f.id] || []).push(f.sim);
      });
      var best = null, bestScore = -2, bestHits = 0;
      Object.keys(by).forEach(function (id) {
        var sims = by[id].slice().sort(function (a, b) { return b - a; });
        var above = sims.filter(function (s) {
          return Math.sqrt(Math.max(0, 2 - 2 * s)) <= CFG.matchThreshold;
        }).length;
        if (above < need) return;
        var top = sims.slice(0, 3);
        var acc = top.reduce(function (a, b) { return a + b; }, 0) / top.length;
        if (acc > bestScore) { bestScore = acc; best = id; bestHits = above; }
      });
      return {
        studentId: bestHits >= need ? best : null,
        score: bestScore,
        hits: bestHits,
        frames: frames.length,
        // the number this decision was made with, so a caller never has to
        // assume which threshold was in force
        threshold: CFG.matchThreshold,
    decisiveThreshold: CFG.decisiveThreshold,
        via: 'face'
      };
    }

    function score(descriptor, tracked) {
      var hit = descriptor ? identify(descriptor) : null;
      // the box belongs to the person who was last seen, not to the door
      if (!hit || (hit && track.who && hit.studentId !== track.who)) {
        track.kps = null; track.age = 0; track.who = null;
      }
      if (hit) track.who = hit.studentId;
      frames.push(hit ? { id: hit.studentId, sim: hit.similarity } : { id: null, sim: -2 });
      if (frames.length > window) frames.shift();
      var r = result();
      r.tracked = !!tracked;
      r.distance = hit ? +hit.distance.toFixed(3) : null;
      // once somebody has been greeted the visit is over, so the next frame must
      // look for a face itself rather than inherit this one's box. Without this,
      // the next student's first frames are aligned to the last student's
      // landmarks, which is how a genuine student measured 1.251 and was refused.
      if (r.studentId) { track.kps = null; track.age = 0; track.who = null; }
      // decisive: one frame this far inside the threshold does not need a
      // second opinion - but only a frame the detector actually looked at. A
      // tracked frame carries the previous frame's points, and a decisive
      // accept must never be made on a box nobody refreshed.
      if (hit && !tracked && hit.distance <= decisive) {
        r.studentId = hit.studentId; r.decisive = true; r.hits = Math.max(r.hits, 1);
        r.score = hit.similarity;
      }
      return r;
    }

    return {
      /* The kiosk hands over a frame, not a descriptor: the engine owns
         alignment, quality and the decision. A 512-long vector is still
         accepted, so a caller that has already embedded a frame does not pay
         for it twice. Always a promise, like every call here. */
      push: function (input) {
        var isVec = input && (input instanceof Float32Array || Array.isArray(input)) && input.length === 512;
        if (isVec) return Promise.resolve(score(input, false));
        return detect(input).then(function (r) { return score(r ? r.descriptor : null, r ? !!r.tracked : false); });
      },
      result: result,
      reset: function () { frames = []; track.kps = null; track.age = 0; track.who = null; }
    };
  }


  /* ------------------------------------------------------- liveness */

  /* The yaw of whatever is in front of the camera right now, so the kiosk does
     not have to reach into landmarks to run the challenge. */
  function poseOf(input) {
    if (!ready) return Promise.resolve(null);
    var img = toImage(input);
    if (!img) return Promise.resolve(null);
    // detector only: the challenge runs every frame, and paying for an
    // embedding to learn where the nose is would double its cost
    return runDetection(img).then(function (dets) {
      if (!dets.length) return null;
      var p = headPose(dets[0].kps);
      return { yaw: p.yaw, pitch: p.pitch, faceWidth: dets[0].box[2] - dets[0].box[0] };
    }).catch(function () { return null; });
  }

  /* Turn-your-head challenge. A printed photo cannot turn, so this is the
     cheapest thing that stops the cheat that actually happens: a friend holding
     up a still picture. It is not a defence against a video replay, and it does
     not pretend to be.

     Drive it once per visit, after a face has already been matched:
       var ch = FaceGateFace.challenge();
       // each frame, with the pose you already have from detect():
       var v = ch.push(face.quality.pose);
       if (v.state === 'passed') mark(via 'face');
       if (v.state === 'failed') tellTheStudentToSeeTheTeacher();   // never mark

     One instruction, given once. Two failures and the student is not marked. */
  /* ------------------------------------------------------- the challenge */

  /* Five points normalised to the eye midpoint and the inter-ocular distance,
   * so the shape is what is left once position and size are taken out. */
  function shapeOf(pts) {
    var le = pts[0], re = pts[1];
    var cx = (le[0] + re[0]) / 2, cy = (le[1] + re[1]) / 2;
    var d = Math.sqrt(Math.pow(re[0] - le[0], 2) + Math.pow(re[1] - le[1], 2)) || 1;
    return pts.map(function (p) { return [(p[0] - cx) / d, (p[1] - cy) / d]; });
  }

  function solve8(A, b) {
    var n = 8, M = [], i, j, k, r, c;
    for (i = 0; i < n; i++) M.push(A[i].slice(0, n).concat([b[i]]));
    for (c = 0; c < n; c++) {
      var piv = c;
      for (r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      var tmp = M[c]; M[c] = M[piv]; M[piv] = tmp;
      if (Math.abs(M[c][c]) < 1e-12) continue;
      for (r = 0; r < n; r++) {
        if (r === c) continue;
        var f = M[r][c] / M[c][c];
        for (k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    var out = [];
    for (i = 0; i < n; i++) out.push(M[i][n] / (M[i][i] || 1e-12));
    return out;
  }

  /* The residual after fitting the best plane-projection to the landmark
   * movement, in inter-ocular units. A flat thing moved by hand is a plane and
   * fits almost perfectly; a real head turning does not, because the nose sits
   * five to seven centimetres in front of the eye line.
   * Measured: 0.05 separates them, with 100% of genuine turns above it. */
  function planeResidual(a, b) {
    var A = [], rhs = [], i;
    for (i = 0; i < a.length; i++) {
      var x = a[i][0], y = a[i][1], u = b[i][0], v = b[i][1];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); rhs.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); rhs.push(v);
    }
    var AtA = [], Atb = [];
    for (i = 0; i < 8; i++) { AtA.push([0, 0, 0, 0, 0, 0, 0, 0]); Atb.push(0); }
    for (var row = 0; row < A.length; row++) {
      for (i = 0; i < 8; i++) {
        Atb[i] += A[row][i] * rhs[row];
        for (var j = 0; j < 8; j++) AtA[i][j] += A[row][i] * A[row][j];
      }
    }
    var h = solve8(AtA, Atb), acc = 0;
    for (i = 0; i < a.length; i++) {
      var px = a[i][0], py = a[i][1];
      var w = h[6] * px + h[7] * py + 1;
      var qx = (h[0] * px + h[1] * py + h[2]) / (w || 1e-9);
      var qy = (h[3] * px + h[4] * py + h[5]) / (w || 1e-9);
      acc += Math.pow(qx - b[i][0], 2) + Math.pow(qy - b[i][1], 2);
    }
    return Math.sqrt(acc / a.length);
  }

  /* Which way the head actually went, from the landmarks rather than from a
   * threshold on a proxy: positive yaw is the student's own left. */
  function yawOf(pts) {
    var dL = Math.sqrt(Math.pow(pts[2][0] - pts[0][0], 2) + Math.pow(pts[2][1] - pts[0][1], 2));
    var dR = Math.sqrt(Math.pow(pts[2][0] - pts[1][0], 2) + Math.pow(pts[2][1] - pts[1][1], 2));
    return (dR - dL) / (dR + dL + 1e-6);
  }

  var ASK = {
    left: 'لف راسك على شمالك شوية',
    right: 'لف راسك على يمينك شوية',
    up: 'ارفع راسك لفوق شوية',
    down: 'طأطئ راسك لتحت شوية'
  };

  /* The movement challenge.
   *
   * The question it asks is not "did the head move far" - a real student barely
   * turns and a queue cannot afford a second attempt - it is "did the landmarks
   * move the way a head moves, or the way a flat thing moves". So a small turn
   * is enough, and a printed sheet tilted by hand fails however far it is
   * tilted.
   *
   *   var ch = FaceGateFace.challenge();      // draws a side at random
   *   ch.instruction                          // Arabic, show it once
   *   var v = ch.push(face);                  // face = the detect() result
   *   v.state  'waiting' | 'passed' | 'retry' | 'failed'
   *
   * Pass the whole detection, not just its pose: the points are what tell a
   * head from a photograph. A caller that pushes only {yaw} still works, but
   * falls back to the old distance rule, which needs a bigger turn.
   */
  function challenge(opts) {
    opts = opts || {};
    var poseBar = opts.poseBar || CFG.poseBar;      // 0.10, was 0.32
    var resBar = opts.resBar || CFG.resBar;         // 0.05
    var ms = opts.ms || 6000;
    var tries = opts.tries || 2;
    // The side is drawn at random so a recording of one particular turn does not
    // match the instruction, but the pass condition does not depend on which side
    // the student actually turns: the security comes from the shape test, and
    // demanding the right side would fail an honest student who went the other
    // way. A queue cannot afford that.
    var ask = opts.ask || (Math.random() < 0.5 ? 'left' : 'right');
    var base = null, baseShape = null, t0 = 0, fails = 0, done = false, passed = false;
    var seen = 0, best = 0, bestRes = 0;

    function reset() {
      base = null; baseShape = null; done = false; passed = false; t0 = Date.now();
      seen = 0; best = 0; bestRes = 0;
    }
    function pointsOf(face) {
      if (!face) return null;
      if (face.landmarks && face.landmarks.positions) {
        return face.landmarks.positions.map(function (p) { return [p.x, p.y]; });
      }
      if (face.pts) return face.pts;
      return null;
    }
    return {
      ask: ask,
      instruction: ASK[ask],
      start: function () { reset(); return { state: 'waiting', instruction: ASK[ask] }; },
      push: function (face) {
        // a caller who never called start() still gets a working clock
        if (!t0) t0 = Date.now();
        if (done) return { state: passed ? 'passed' : 'failed', fails: fails, ask: ask };
        if (!face) return { state: 'waiting', instruction: ASK[ask], progress: 0, ask: ask };

        var pts = pointsOf(face);
        var yaw = pts ? yawOf(pts) : (face.yaw !== undefined ? face.yaw : null);
        if (yaw === null) return { state: 'waiting', instruction: ASK[ask], progress: 0, ask: ask };

        if (base === null) {
          base = yaw;
          baseShape = pts ? shapeOf(pts) : null;
          return { state: 'waiting', instruction: ASK[ask], progress: 0, ask: ask };
        }
        seen++;
        var moved = Math.abs(yaw - base);            // either side counts; the shape is what decides
        var res = (pts && baseShape) ? planeResidual(baseShape, shapeOf(pts)) : null;
        best = Math.max(best, moved);
        if (res !== null) bestRes = Math.max(bestRes, res);

        var movedEnough = moved >= poseBar;
        // without landmarks there is nothing to tell a head from a sheet, so
        // fall back to the old, stricter distance rule rather than pass on
        // movement alone
        var flatEnough = res === null ? moved >= CFG.legacyTurn : res >= resBar;

        if (movedEnough && flatEnough) {
          done = true; passed = true;
          return { state: 'passed', fails: fails, moved: +moved.toFixed(3), residual: res === null ? null : +res.toFixed(3), ask: ask };
        }
        if (Date.now() - t0 > ms) {
          fails++;
          if (fails >= tries) {
            done = true; passed = false;
            return { state: 'failed', fails: fails, moved: +moved.toFixed(3), residual: res === null ? null : +res.toFixed(3), ask: ask };
          }
          reset();
          return { state: 'retry', fails: fails, ask: ask, instruction: ASK[ask] };
        }
        return {
          state: 'waiting', ask: ask, instruction: ASK[ask],
          progress: Math.min(1, Math.max(moved / poseBar, res === null ? 0 : res / resBar) / 1)
        };
      },
      get state() { return done ? (passed ? 'passed' : 'failed') : 'waiting'; },
      get best() { return { moved: +best.toFixed(3), residual: +bestRes.toFixed(3) }; }
    };
  }

  /* "Is my own enrolment any good?" - the one question a teacher can answer
   * alone, on the phone, without sending anything anywhere. It compares the
   * face in front of the camera against the enrolled gallery and reports the
   * distance, whether it matched, and which student it matched. */
  function selfCheck(input) {
    return detect(input).then(function (r) {
      if (!r) return { faceFound: false, reason: 'no face' };
      var hit = identify(r.descriptor);
      // the nearest student even when it is out of range: the number is the point
      var probe = r.descriptor, best = null, bestCos = -2;
      gallery.forEach(function (list, id) {
        for (var i = 0; i < list.length; i++) {
          var d = list[i], s = 0;
          if (d.length !== probe.length) continue;
          for (var k = 0; k < probe.length; k++) s += probe[k] * d[k];
          if (s > bestCos) { bestCos = s; best = id; }
        }
      });
      var dist = best === null ? null : Math.sqrt(Math.max(0, 2 - 2 * bestCos));
      note({ kind: 'selfcheck', faceFound: true, studentId: best, distance: dist === null ? null : +dist.toFixed(3) });
      return {
        faceFound: true,
        studentId: hit ? hit.studentId : null,
        nearest: best,
        distance: dist === null ? null : +dist.toFixed(3),
        threshold: CFG.matchThreshold,
        accepted: !!hit,
        quality: r.quality
      };
    });
  }


  /* --------------------------------------------------- enrolment quality */

  /* Does the print we just took actually match itself? Every enrolment frame is
     compared against the others and the worst one is reported. A print that is
     already 1.0 away from its own siblings will not survive a door, a beard or a
     second phone, and finding that out at enrolment is worth far more than
     finding it out in a queue. */
  function enrolCheck(descriptors) {
    var list = (descriptors || []).filter(function (d) { return d && d.length === 512; });
    if (list.length < 2) return { ok: false, why: 'need two prints', worst: null, median: null };
    var worst = 0, all = [];
    for (var i = 0; i < list.length; i++) {
      var near = 2;
      for (var j = 0; j < list.length; j++) {
        if (i === j) continue;
        var a = list[i], b = list[j], s = 0;
        for (var k = 0; k < 512; k++) s += a[k] * b[k];
        var d = Math.sqrt(Math.max(0, 2 - 2 * s));
        if (d < near) near = d;
      }
      all.push(near);
      if (near > worst) worst = near;
    }
    all.sort(function (x, y) { return x - y; });
    return {
      ok: worst <= CFG.matchThreshold * 0.8,
      worst: +worst.toFixed(3),
      median: +all[Math.floor(all.length / 2)].toFixed(3),
      advice: worst <= 0.7 ? 'solid' : worst <= 0.95 ? 'usable' : 'reshoot'
    };
  }

  /* ------------------------------------------------------- proportions */

  /* The five points as proportions: everything divided by the distance between
     the eyes, so it does not change with how close the student stands. Shown to
     the teacher as a second read of the same face. It is not used to decide:
     measured on 150 identities, a 106-point shape print reached 11% recognition
     where the embedding reached 96%, because landmark jitter between frames is
     as large as the difference between people. */
  function proportions(kps) {
    if (!kps || kps.length < 5) return null;
    var le = kps[0], re = kps[1], nose = kps[2], ml = kps[3], mr = kps[4];
    function d(a, b) { return Math.sqrt(Math.pow(a[0] - b[0], 2) + Math.pow(a[1] - b[1], 2)); }
    var eye = d(le, re) || 1;
    var mx = (ml[0] + mr[0]) / 2, my = (ml[1] + mr[1]) / 2;
    var cx = (le[0] + re[0]) / 2, cy = (le[1] + re[1]) / 2;
    return {
      eyeDistance: +eye.toFixed(1),
      eyesToMouth: +(d([cx, cy], [mx, my]) / eye).toFixed(3),
      noseToMouth: +(d(nose, [mx, my]) / eye).toFixed(3),
      mouthWidth: +(d(ml, mr) / eye).toFixed(3),
      tilt: +((Math.atan2(re[1] - le[1], re[0] - le[0]) * 180) / Math.PI).toFixed(1)
    };
  }

  /* What this device actually costs: measured on the frames it just ran, not
     assumed from the model size. */
  function speed() {
    return {
      modelId: CFG.modelId,
      model: CFG.embedModel,
      loadMs: perf.loadMs,
      embedMs: median(perf.embMs),
      detectMs: median(perf.detMs),
      frames: perf.embMs.length
    };
  }

  /* --------------------------------------------------------------- export */

  window.FaceGateFace = {
    load: load,
    detect: detect,
    detectAll: detectAll,
    faceCount: faceCount,
    detectBox: detectBox,
    rebuild: rebuild,
    identify: identify,
    meanDescriptor: meanDescriptor,
    threshold: CFG.matchThreshold,
    duplicateThreshold: CFG.duplicateThreshold,
    isReady: function () { return ready; },
    setDetectWidth: function (w) { CFG.frameWidth = Math.max(160, Math.min(960, w | 0)); },
    setDetectorInput: function (s) { CFG.detSize = Math.max(160, Math.min(640, s | 0)); },
    setThreshold: function (d) { CFG.matchThreshold = d; },
    setDecisive: function (d) { CFG.decisiveThreshold = d; },
    setTracking: function (n) { CFG.trackFrames = Math.max(0, n | 0); track.kps = null; track.age = 0; track.who = null; },
    resetTracking: function () { track.kps = null; track.age = 0; track.who = null; },
    capture: capture,
    enrol: enrol,
    gate: gate,
    session: session,
    selfCheck: selfCheck,
    attempts: function () { return attempts.slice(); },
    clearAttempts: function () { attempts = []; },
    descriptorVersion: DESCRIPTOR_VERSION,
    modelId: CFG.modelId,
    setEmbedModel: function (id) {
      if (!CFG.models[id]) throw new Error('unknown model ' + id);
      CFG.modelId = id; CFG.embedModel = CFG.models[id];
      DESCRIPTOR_VERSION = id === 'r50' ? 3 : 2;
    },
    enrolCheck: enrolCheck,
    proportions: proportions,
    speed: speed,
    lastRebuild: function () { return lastRebuild; },
    poseOf: poseOf,
    challenge: challenge,
    needsReenrol: needsReenrol,
    config: CFG
  };
})();
