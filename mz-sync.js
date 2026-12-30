/* Mäzeij Planning: sign-in and sync between devices.
   Every page keeps saving to this browser as before. This file copies each
   saved "mz-" item to Supabase and brings changes from other devices back.
   With no Supabase settings in config.js, it does nothing and the suite
   works on one device only, exactly as before. */
(function () {
  var C = window.MZ_CONFIG || {};
  var ON = !!(C.supabaseUrl && C.supabaseAnonKey);
  var LS;
  try { LS = window.localStorage; } catch (e) { return; }

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
  if (!ON) return;

  var URL_ = C.supabaseUrl.replace(/\/$/, '');
  var KEY = C.supabaseAnonKey;
  var AUTH = 'mzsys-auth', META = 'mzsys-meta';
  var rawSet = Storage.prototype.setItem;

  function jget(k, d) { try { var v = LS.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function jset(k, v) { try { rawSet.call(LS, k, JSON.stringify(v)); } catch (e) {} }
  function hash(s) { var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h + ':' + s.length; }
  function isSynced(k) { return typeof k === 'string' && k.indexOf('mz-') === 0; }

  // meta.v[key] = {h: hash of last synced value, t: server time}; meta.d = unsent keys
  var meta = jget(META, null) || { v: {}, d: {}, init: false };
  meta.v = meta.v || {}; meta.d = meta.d || {};
  function saveMeta() { jset(META, meta); }

  var pulled = false, pushTimer = null, busy = false;

  Storage.prototype.setItem = function (k, v) {
    rawSet.call(this, k, v);
    if (this === LS && isSynced(k)) markDirty(k, String(v));
  };
  function markDirty(k, v) {
    var m = meta.v[k];
    if (m && m.h === hash(v)) { if (meta.d[k]) { delete meta.d[k]; saveMeta(); } return; }
    meta.d[k] = 1; saveMeta();
    if (pulled) schedulePush();
  }
  function schedulePush() { clearTimeout(pushTimer); pushTimer = setTimeout(push, 800); }

  // ── Auth ──
  function session() { return jget(AUTH, null); }
  function authFetch(path, body) {
    return fetch(URL_ + '/auth/v1/' + path, {
      method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw j; return j; }); });
  }
  function keep(j) {
    var s = { access_token: j.access_token, refresh_token: j.refresh_token,
      expires_at: j.expires_at || (Math.floor(Date.now() / 1000) + (j.expires_in || 3600)),
      user: j.user ? { id: j.user.id, email: j.user.email } : (session() || {}).user };
    jset(AUTH, s); return s;
  }
  function token() {
    var s = session();
    if (!s) return Promise.reject({ signin: true });
    if (s.expires_at - 60 > Date.now() / 1000) return Promise.resolve(s.access_token);
    return authFetch('token?grant_type=refresh_token', { refresh_token: s.refresh_token })
      .then(function (j) { return keep(j).access_token; })
      .catch(function (e) {
        if (e && (e.error || e.error_code || e.code)) { LS.removeItem(AUTH); showSignIn(); throw { signin: true }; }
        throw e;
      });
  }
  function rest(method, path, body, extra) {
    return token().then(function (t) {
      var h = { apikey: KEY, Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' };
      for (var k in (extra || {})) h[k] = extra[k];
      return fetch(URL_ + '/rest/v1/' + path, { method: method, headers: h, body: body ? JSON.stringify(body) : undefined, keepalive: method !== 'GET' });
    }).then(function (r) {
      if (r.status === 401) { LS.removeItem(AUTH); showSignIn(); throw { signin: true }; }
      if (!r.ok) throw { status: r.status };
      return r.status === 204 ? [] : r.json();
    });
  }

  // ── Pull from Supabase, then push what is unsent ──
  function sync() {
    if (busy || !session()) return;
    busy = true;
    rest('GET', 'planner_data?select=key,value,updated_at').then(function (rows) {
      var changed = false, seen = {};
      rows.forEach(function (r) {
        seen[r.key] = 1;
        var local = LS.getItem(r.key), m = meta.v[r.key];
        if (local === r.value) { meta.v[r.key] = { h: hash(r.value), t: r.updated_at }; delete meta.d[r.key]; return; }
        var remoteNewer = !m || r.updated_at > m.t;
        if (!meta.init || !meta.d[r.key] || remoteNewer) {
          rawSet.call(LS, r.key, r.value);
          meta.v[r.key] = { h: hash(r.value), t: r.updated_at };
          delete meta.d[r.key];
          changed = true;
        }
      });
      for (var i = 0; i < LS.length; i++) {
        var k = LS.key(i);
        if (isSynced(k) && !seen[k]) meta.d[k] = 1;
      }
      meta.init = true; pulled = true; saveMeta(); busy = false;
      if (changed) {
        var last = +(sessionStorage.getItem('mzsys-reload') || 0);
        if (Date.now() - last > 4000) { sessionStorage.setItem('mzsys-reload', Date.now()); location.reload(); return; }
      }
      push();
    }).catch(function () { busy = false; });
  }
  function push() {
    var keys = Object.keys(meta.d);
    if (!keys.length || !session()) return;
    var sent = {}, body = [];
    keys.forEach(function (k) { var v = LS.getItem(k); if (v !== null) { sent[k] = v; body.push({ key: k, value: v }); } else delete meta.d[k]; });
    if (!body.length) { saveMeta(); return; }
    rest('POST', 'planner_data?on_conflict=user_id,key', body,
      { Prefer: 'resolution=merge-duplicates,return=representation' })
      .then(function (rows) {
        rows.forEach(function (r) {
          meta.v[r.key] = { h: hash(sent[r.key]), t: r.updated_at };
          if (LS.getItem(r.key) === sent[r.key]) delete meta.d[r.key];
        });
        saveMeta();
      }).catch(function () {});
  }

  // ── Sign-in screen ──
  function showSignIn() {
    if (document.getElementById('mzsys-signin')) return;
    if (!document.body) { document.addEventListener('DOMContentLoaded', showSignIn); return; }
    var d = document.createElement('div');
    d.id = 'mzsys-signin';
    d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-labelledby', 'mzsys-h');
    d.innerHTML =
      '<style>#mzsys-signin{position:fixed;inset:0;z-index:9999;background:#2A1E14;display:flex;align-items:center;justify-content:center;padding:24px 16px;font-family:Inter,sans-serif}' +
      '#mzsys-signin form{background:#F5EEE2;border-radius:10px;padding:28px 22px;width:100%;max-width:360px}' +
      '#mzsys-signin h1{font-family:"Playfair Display","Cormorant Garamond",serif;font-size:26px;color:#2A1E14;margin:0 0 4px;font-weight:700}' +
      '#mzsys-signin h1 em{font-weight:400;color:#A04E22}' +
      '#mzsys-signin p{font-size:12px;color:#7A6A5A;margin:0 0 18px;line-height:1.5}' +
      '#mzsys-signin label{display:block;font-size:11px;font-weight:600;color:#7A6A5A;margin:0 0 4px;letter-spacing:.04em}' +
      '#mzsys-signin input{display:block;width:100%;box-sizing:border-box;font-size:16px;padding:11px 12px;border:1px solid #D8CFC2;border-radius:6px;background:#FDFAF4;color:#2A1E14;margin:0 0 14px;font-family:inherit}' +
      '#mzsys-signin button{width:100%;min-height:44px;border:0;border-radius:6px;background:#A04E22;color:#fff;font-size:15px;font-weight:600;font-family:inherit;cursor:pointer}' +
      '#mzsys-err{color:#8B2E2E;font-size:12px;min-height:16px;margin:10px 0 0}</style>' +
      '<form novalidate><h1 id="mzsys-h">Mäzeij <em>Planning</em></h1>' +
      '<p>Sign in once on each device. Your calendar and lists then stay the same everywhere.</p>' +
      '<label for="mzsys-e">Email</label><input id="mzsys-e" type="email" autocomplete="username" required>' +
      '<label for="mzsys-p">Password</label><input id="mzsys-p" type="password" autocomplete="current-password" required>' +
      '<button type="submit">Sign in</button><div id="mzsys-err" role="alert"></div></form>';
    document.body.appendChild(d);
    var f = d.querySelector('form'), err = d.querySelector('#mzsys-err');
    f.addEventListener('submit', function (ev) {
      ev.preventDefault(); err.textContent = '';
      authFetch('token?grant_type=password', { email: f.querySelector('#mzsys-e').value.trim(), password: f.querySelector('#mzsys-p').value })
        .then(function (j) { keep(j); d.remove(); sync(); })
        .catch(function (e) { err.textContent = (e && e.error_description) || (e && e.msg) || 'Sign-in did not work. Check your connection and try again.'; });
    });
  }

  window.MZSync = {
    signOut: function () { LS.removeItem(AUTH); LS.removeItem(META); location.reload(); },
    sync: sync
  };

  function start() { if (session()) sync(); else showSignIn(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') sync(); else push(); });
  window.addEventListener('online', sync);
  window.addEventListener('pagehide', push);
})();
