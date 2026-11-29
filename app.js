(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'fil.token';

  const state = {
    token: localStorage.getItem(TOKEN_KEY),
    me: null,
    contacts: new Map(), // id -> { id, name, last_body, last_at, unread }
    active: null,
    messages: new Map(), // contactId -> [msg]
    ws: null,
    retry: 0,
  };

  /* ---------- Utilitaires ---------- */
  async function api(path, opts = {}) {
    const res = await fetch('/api' + path, {
      method: opts.method || 'GET',
      headers: {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && state.token) { logout(); throw new Error('Session expirée'); }
    if (!res.ok) throw new Error(data.error || 'Erreur');
    return data;
  }

  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.classList.remove('hidden');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => t.classList.add('hidden'), 2600);
  }

  const hhmm = (ts) => new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
  function dayLabel(ts) {
    const d = new Date(ts), n = new Date();
    if (sameDay(d, n)) return "Aujourd'hui";
    const y = new Date(n); y.setDate(n.getDate() - 1);
    if (sameDay(d, y)) return 'Hier';
    return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: d.getFullYear() === n.getFullYear() ? undefined : 'numeric' });
  }
  function listTime(ts) {
    if (!ts) return '';
    return sameDay(ts, Date.now()) ? hhmm(ts) : new Date(ts).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
  }
  const initial = (name) => (name || '?').trim().charAt(0);

  /* ---------- Démarrage ---------- */
  async function boot() {
    registerSW();
    if (!state.token) return showJoin();
    try {
      state.me = await api('/me');
      startApp();
    } catch {
      showJoin();
    }
  }

  function showJoin() {
    $('app').classList.add('hidden');
    $('join').classList.remove('hidden');
    $('join-name').focus();
  }

  $('join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('join-error').textContent = '';
    try {
      const data = await api('/join', { method: 'POST', body: { name: $('join-name').value } });
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, data.token);
      state.me = data.user;
      startApp(true);
    } catch (err) {
      $('join-error').textContent = err.message;
    }
  });

  async function startApp(firstTime = false) {
    $('join').classList.add('hidden');
    $('app').classList.remove('hidden');
    await loadContacts();
    connectWS();
    refreshPushSubscription();
    const c = Number(new URLSearchParams(location.search).get('c'));
    if (c && state.contacts.has(c)) openChat(c);
    if (c) history.replaceState(null, '', '/');
    if (firstTime) openProfile();
  }

  function logout() {
    localStorage.removeItem(TOKEN_KEY);
    state.token = null;
    state.me = null;
    state.contacts.clear();
    state.messages.clear();
    state.active = null;
    if (state.ws) { state.ws.onclose = null; state.ws.close(); }
    $('dlg-me').close?.();
    showJoin();
  }

  /* ---------- Contacts ---------- */
  async function loadContacts() {
    const list = await api('/contacts');
    state.contacts = new Map(list.map((c) => [c.id, c]));
    renderContacts();
  }

  function renderContacts() {
    const ul = $('contact-list');
    ul.textContent = '';
    const items = [...state.contacts.values()].sort((a, b) => (b.last_at || 0) - (a.last_at || 0) || a.name.localeCompare(b.name));
    $('empty-list').classList.toggle('hidden', items.length > 0);
    for (const c of items) {
      const li = document.createElement('li');
      li.className = 'contact' + (c.id === state.active ? ' active' : '');
      li.innerHTML = '<div class="avatar"></div><div class="c-main"><div class="c-top"><span class="c-name"></span><span class="c-time"></span></div><div class="c-bottom"><span class="c-last"></span></div></div>';
      li.querySelector('.avatar').textContent = initial(c.name);
      li.querySelector('.c-name').textContent = c.name;
      li.querySelector('.c-time').textContent = listTime(c.last_at);
      li.querySelector('.c-last').textContent = c.last_body || 'Dis bonjour';
      if (c.unread > 0) {
        const b = document.createElement('span');
        b.className = 'badge';
        b.textContent = c.unread > 99 ? '99+' : c.unread;
        li.querySelector('.c-bottom').appendChild(b);
      }
      li.addEventListener('click', () => openChat(c.id));
      ul.appendChild(li);
    }
    const total = items.reduce((n, c) => n + c.unread, 0);
    document.title = total ? `(${total}) fil` : 'fil';
    if ('setAppBadge' in navigator) (total ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch(() => {});
  }

  /* ---------- Conversation ---------- */
  async function openChat(id) {
    const c = state.contacts.get(id);
    if (!c) return;
    state.active = id;
    $('app').classList.add('in-chat');
    $('chat-empty').classList.add('hidden');
    $('chat-view').classList.remove('hidden');
    $('chat-name').textContent = c.name;
    $('chat-avatar').textContent = initial(c.name);
    $('messages').textContent = '';
    renderContacts();
    try {
      const msgs = await api('/messages/' + id);
      if (state.active !== id) return;
      state.messages.set(id, msgs);
      renderMessages();
      markRead(id);
    } catch (e) { toast(e.message); }
    if (matchMedia('(pointer:fine)').matches) $('input').focus();
  }

  function closeChat() {
    state.active = null;
    $('app').classList.remove('in-chat');
    $('chat-view').classList.add('hidden');
    $('chat-empty').classList.remove('hidden');
    renderContacts();
  }
  $('btn-back').addEventListener('click', closeChat);

  function renderMessages(stick = true) {
    const box = $('messages');
    const msgs = state.messages.get(state.active) || [];
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    box.textContent = '';
    let prev = null;
    for (const m of msgs) {
      if (!prev || !sameDay(prev.at, m.at)) {
        const d = document.createElement('div');
        d.className = 'day';
        d.textContent = dayLabel(m.at);
        box.appendChild(d);
        prev = null;
      }
      const el = document.createElement('div');
      const mine = m.from === state.me.id;
      const cont = prev && prev.from === m.from && m.at - prev.at < 5 * 60 * 1000;
      el.className = `msg ${mine ? 'out' : 'in'}${cont ? ' cont' : (prev ? ' gap' : '')}${m.pending ? ' pending' : ''}`;
      el.textContent = m.body;
      const t = document.createElement('time');
      t.textContent = hhmm(m.at);
      el.appendChild(t);
      box.appendChild(el);
      prev = m;
    }
    if (stick || nearBottom) box.scrollTop = box.scrollHeight;
  }

  async function markRead(id) {
    const c = state.contacts.get(id);
    if (c && c.unread) { c.unread = 0; renderContacts(); }
    api('/read/' + id, { method: 'POST' }).catch(() => {});
  }

  /* ---------- Envoi ---------- */
  const input = $('input');
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; }
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && matchMedia('(pointer:fine)').matches) {
      e.preventDefault();
      $('composer').requestSubmit();
    }
  });

  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const body = input.value.trim();
    if (!body || state.active == null) return;
    if (!state.ws || state.ws.readyState !== 1) return toast('Reconnexion en cours…');
    const cid = Math.random().toString(36).slice(2);
    const list = state.messages.get(state.active) || [];
    list.push({ id: 'p' + cid, cid, from: state.me.id, to: state.active, body, at: Date.now(), pending: true });
    state.messages.set(state.active, list);
    state.ws.send(JSON.stringify({ type: 'send', to: state.active, body, cid }));
    input.value = '';
    autosize();
    renderMessages();
  });

  /* ---------- WebSocket ---------- */
  function connectWS() {
    if (!state.token) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    state.ws = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token: state.token, visible: document.visibilityState === 'visible' }));
    };
    ws.onmessage = (ev) => {
      const data = JSON.parse(ev.data);
      if (data.type === 'ready') {
        const reconnect = state.retry > 0;
        state.retry = 0;
        if (reconnect) resync();
      } else if (data.type === 'unauthorized') {
        logout();
      } else if (data.type === 'message') {
        onMessage(data.message);
      } else if (data.type === 'contact') {
        state.contacts.set(data.contact.id, { ...data.contact, last_body: null, last_at: null, unread: 0 });
        renderContacts();
        toast(`${data.contact.name} t'a ajouté`);
      } else if (data.type === 'error') {
        toast(data.error);
      }
    };
    ws.onclose = () => {
      if (!state.token) return;
      state.retry++;
      setTimeout(connectWS, Math.min(1000 * 2 ** Math.min(state.retry, 5), 20000));
    };
  }

  async function resync() {
    await loadContacts().catch(() => {});
    if (state.active != null) {
      try {
        state.messages.set(state.active, await api('/messages/' + state.active));
        renderMessages();
        markRead(state.active);
      } catch {}
    }
  }

  function onMessage(m) {
    const other = m.from === state.me.id ? m.to : m.from;
    const list = state.messages.get(other) || [];
    const i = m.cid ? list.findIndex((x) => x.cid === m.cid) : -1;
    if (i >= 0) list[i] = m; else if (!list.some((x) => x.id === m.id)) list.push(m);
    state.messages.set(other, list);

    const c = state.contacts.get(other);
    if (c) {
      c.last_body = m.body;
      c.last_at = m.at;
      const viewing = state.active === other && document.visibilityState === 'visible';
      if (m.from !== state.me.id) {
        if (viewing) markRead(other); else c.unread++;
      }
    } else {
      loadContacts();
    }
    renderContacts();
    if (state.active === other) renderMessages(m.from === state.me.id);
  }

  // Dit au serveur si la page est visible : sinon il enverra une notification
  function sendPresence() {
    if (state.ws && state.ws.readyState === 1) {
      state.ws.send(JSON.stringify({ type: 'presence', visible: document.visibilityState === 'visible' }));
    }
    if (document.visibilityState === 'visible' && state.active != null) markRead(state.active);
  }
  document.addEventListener('visibilitychange', sendPresence);
  window.addEventListener('focus', sendPresence);
  window.addEventListener('blur', () => {
    if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify({ type: 'presence', visible: false }));
  });

  /* ---------- Ajouter quelqu'un ---------- */
  const dlgAdd = $('dlg-add');
  $('btn-add').addEventListener('click', () => {
    $('add-code').value = '';
    $('add-error').textContent = '';
    dlgAdd.showModal();
    $('add-code').focus();
  });
  $('add-code').addEventListener('input', (e) => {
    let v = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (v.length > 4) v = v.slice(0, 4) + '-' + v.slice(4);
    e.target.value = v;
  });
  $('add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('add-error').textContent = '';
    try {
      const { contact } = await api('/contacts', { method: 'POST', body: { code: $('add-code').value } });
      dlgAdd.close();
      if (!state.contacts.has(contact.id)) state.contacts.set(contact.id, { ...contact, last_body: null, last_at: null, unread: 0 });
      renderContacts();
      openChat(contact.id);
    } catch (err) {
      $('add-error').textContent = err.message;
    }
  });
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

  /* ---------- Profil ---------- */
  const dlgMe = $('dlg-me');
  function openProfile() {
    $('my-code').textContent = state.me.code;
    $('my-name').value = state.me.name;
    updateNotifUI();
    dlgMe.showModal();
  }
  $('btn-me').addEventListener('click', openProfile);
  $('btn-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(state.me.code); toast('Code copié'); }
    catch { toast('Sélectionne et copie le code à la main'); }
  });
  $('btn-save-me').addEventListener('click', async () => {
    const name = $('my-name').value.trim();
    if (name && name !== state.me.name) {
      try { await api('/me', { method: 'PATCH', body: { name } }); state.me.name = name; } catch (e) { toast(e.message); }
    }
    dlgMe.close();
  });
  $('btn-logout').addEventListener('click', () => {
    if (confirm("Te déconnecter ? Ce compte sera perdu : il n'y a pas de mot de passe pour le récupérer.")) logout();
  });

  /* ---------- Notifications push ---------- */
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  function updateNotifUI() {
    const status = $('notif-status'), btn = $('btn-notif');
    btn.classList.remove('hidden');
    if (isIOS && !isStandalone) {
      status.textContent = "Sur iPhone : touche Partager, puis « Sur l'écran d'accueil », et rouvre fil depuis l'icône. Ensuite tu pourras activer les notifications.";
      btn.classList.add('hidden');
    } else if (!pushSupported) {
      status.textContent = "Ce navigateur ne gère pas les notifications.";
      btn.classList.add('hidden');
    } else if (Notification.permission === 'granted') {
      status.textContent = 'Notifications activées sur cet appareil.';
      btn.classList.add('hidden');
    } else if (Notification.permission === 'denied') {
      status.textContent = 'Notifications bloquées. Autorise-les dans les réglages du navigateur ou du téléphone.';
      btn.classList.add('hidden');
    } else {
      status.textContent = 'Reçois un message même quand fil est fermé.';
    }
  }

  function b64ToUint8(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  async function subscribePush() {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { key } = await api('/push/key');
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToUint8(key) });
    }
    await api('/push/subscribe', { method: 'POST', body: sub.toJSON() });
  }

  async function refreshPushSubscription() {
    if (!pushSupported || Notification.permission !== 'granted') return;
    try { await subscribePush(); } catch (e) { console.warn('push', e); }
  }

  $('btn-notif').addEventListener('click', async () => {
    try {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') { await subscribePush(); toast('Notifications activées'); }
    } catch (e) { toast("Impossible d'activer les notifications"); console.warn(e); }
    updateNotifUI();
  });

  /* ---------- Service worker ---------- */
  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'open' && e.data.contact && state.contacts.has(e.data.contact)) openChat(e.data.contact);
    });
  }

  boot();
})();
