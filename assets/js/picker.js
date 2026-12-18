/* FaceGate — the picker
   ------------------------------------------------------------------
   Every choice in the product is ours, not the browser's. A native <select>
   looks different on every phone, opens a wheel or a system list, and cannot
   be styled, so none is used anywhere: this is one control with one shape, a
   large row per choice, a tick on what is chosen now, and a tap outside that
   closes it.

   It is a button plus a hidden input, so the rest of the code keeps reading a
   plain value by id: nothing else in the app had to change.

     FaceGatePicker.mount(host, {
       id: 'fGroup',            // the hidden input's id
       title: 'اختار المجموعة',
       value: 'g_math',
       placeholder: 'من غير مجموعة',
       options: [{ value: '', label: 'من غير مجموعة' }, { value: 'g_math', label: 'رياضيات', note: 'سبت · 5:00 م' }],
       onChange: function (v) {}
     });
*/

(function () {
  'use strict';

  var sheet = null;
  var openApi = null;

  var TICK = '<svg class="pk-tick" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M20 6L9 17l-5-5"></path></svg>';
  var CHEV = '<svg class="pk-c" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M6 9l6 6 6-6"></path></svg>';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function build() {
    if (sheet) return sheet;
    sheet = document.createElement('div');
    sheet.className = 'pk-w';
    sheet.hidden = true;
    sheet.innerHTML =
      '<div class="pk-s" role="dialog" aria-modal="true" aria-labelledby="pkTitle">' +
        '<div class="pk-h"><b id="pkTitle"></b>' +
          '<button class="pk-x" type="button" aria-label="إغلاق">✕</button></div>' +
        '<div class="pk-list" role="listbox"></div>' +
      '</div>';
    document.body.appendChild(sheet);

    sheet.addEventListener('click', function (e) {
      if (e.target === sheet) close();
    });
    sheet.querySelector('.pk-x').addEventListener('click', close);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !sheet.hidden) close();
    });
    // A page that scrolls behind the sheet is a page the thumb can move by
    // accident, so the sheet owns the screen while it is open.
    sheet.addEventListener('touchmove', function (e) {
      if (!e.target.closest('.pk-list')) e.preventDefault();
    }, { passive: false });
    return sheet;
  }

  function close() {
    if (!sheet) return;
    sheet.hidden = true;
    if (openApi && openApi.el) openApi.el.setAttribute('aria-expanded', 'false');
    openApi = null;
  }

  function open(api) {
    build();
    openApi = api;
    api.el.setAttribute('aria-expanded', 'true');
    var title = sheet.querySelector('#pkTitle');
    title.textContent = api.title || 'اختار';
    var list = sheet.querySelector('.pk-list');
    var opts = api.list() || [];
    if (!opts.length) {
      list.innerHTML = '<p class="pk-empty">' + esc(api.empty || 'مفيش حاجة تختارها') + '</p>';
    } else {
      list.innerHTML = opts.map(function (o) {
        var on = String(o.value) === String(api.value());
        return '<button class="pk-r" type="button" role="option" data-v="' + esc(o.value) + '" ' +
          'aria-selected="' + (on ? 'true' : 'false') + '">' +
          '<span class="t"><b>' + esc(o.label) + '</b>' +
            (o.note ? '<em>' + esc(o.note) + '</em>' : '') + '</span>' + TICK + '</button>';
      }).join('');
      Array.prototype.forEach.call(list.querySelectorAll('.pk-r'), function (row) {
        row.addEventListener('click', function () {
          api.pick(row.dataset.v);
          close();
        });
      });
    }
    sheet.hidden = false;
    var on = list.querySelector('.pk-r[aria-selected="true"]');
    if (on && on.scrollIntoView) on.scrollIntoView({ block: 'center' });
  }

  function mount(host, opts) {
    opts = opts || {};
    host = (typeof host === 'string') ? document.querySelector(host) : host;
    if (!host) return null;
    host.innerHTML = '';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pk';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = '<span class="pk-v"></span>' + CHEV;

    var input = document.createElement('input');
    input.type = 'hidden';
    if (opts.id) input.id = opts.id;

    host.appendChild(btn);
    host.appendChild(input);

    var api = {
      el: btn,
      input: input,
      title: opts.title || 'اختار',
      empty: opts.empty || '',
      list: function () { return opts.options || []; },
      value: function () { return input.value; },
      pick: function (v) {
        api.set(v);
        if (typeof opts.onChange === 'function') opts.onChange(v);
      },
      set: function (v, silent) {
        input.value = (v == null) ? '' : String(v);
        paint();
        if (!silent && opts.onChange) opts.onChange(input.value);
      },
      setOptions: function (list) { opts.options = list || []; paint(); },
      open: function () { open(api); }
    };

    function paint() {
      var opts2 = opts.options || [];
      var hit = null;
      for (var i = 0; i < opts2.length; i++) {
        if (String(opts2[i].value) === input.value) { hit = opts2[i]; break; }
      }
      btn.querySelector('.pk-v').textContent = hit ? hit.label : (opts.placeholder || 'اختار');
      btn.dataset.empty = hit ? '0' : '1';
    }

    btn.addEventListener('click', function () { open(api); });

    if (opts.value != null) api.set(opts.value, true);
    else if (opts.options && opts.options.length) api.set(opts.options[0].value, true);
    else paint();

    return api;
  }

  window.FaceGatePicker = { mount: mount, close: close };
})();
