(() => {
  'use strict';

  // =========================================================================
  // Constantes
  // =========================================================================

  const ROLE = {
    murderer: {
      name: 'ASESINO', icon: '🔪', cls: 'murderer',
      desc: 'Mata escaneando el QR de tus objetivos. Recarga: 1 s. No puedes coger la pistola caída. Ganas si eliminas a todos.',
    },
    sheriff: {
      name: 'SHERIFF', icon: '⭐', cls: 'sheriff',
      desc: 'Dispara escaneando QRs. Si aciertas al asesino, gana el bando bueno. Si matas a un inocente, mueres y sueltas la pistola. Recarga: 3 s.',
    },
    innocent: {
      name: 'INOCENTE', icon: '😇', cls: 'innocent',
      desc: 'Tienes un escudo de 3 s (un solo uso). Si el sheriff muere, corre a su móvil y escanea su QR para coger la pistola.',
    },
  };

  // Insignias fijas impresas: mm2://player/1 ... mm2://player/5
  const TARGET_RE = /^mm2:\/\/player\/([1-5])$/;
  // QR temporal que aparece en el móvil del sheriff muerto
  const PICKUP_RE = /^mm2:\/\/pickup\/([A-Z0-9]{4})\/([a-f0-9]{24})$/;

  const STORAGE_NAME = 'mm2.name';
  const STORAGE_SESSION = 'mm2.session';
  const SLOTS = 5;

  const $ = (id) => document.getElementById(id);

  function defaultCamera() {
    return {
      active: false, mode: null, stream: null, scanTimer: null,
      target: null, hint: '', hintUntil: 0, busy: false, error: '',
    };
  }

  const S = {
    socket: null,
    room: null,
    clockOffset: 0,
    session: null,       // { code, playerId }
    joinPreview: null,   // { code, players }
    pendingAction: false,
    camera: defaultCamera(),
    shieldExpiredShown: 0,
  };

  let scanCanvas = null;
  let scanCtx = null;
  let audioCtx = null;

  // =========================================================================
  // Helpers
  // =========================================================================

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function normalizeCode(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  }

  function serverNow() {
    return Date.now() + S.clockOffset;
  }

  function currentName() {
    const el = $('nameInput');
    return el ? el.value.trim() : '';
  }

  function shareLink(code) {
    return `${location.origin}${location.pathname}?sala=${encodeURIComponent(code)}`;
  }

  function setUrlRoom(code) {
    try {
      const url = new URL(location.href);
      url.searchParams.set('sala', code);
      history.replaceState(null, '', url);
    } catch (e) { /* ignore */ }
  }

  function clearUrlRoom() {
    try {
      const url = new URL(location.href);
      url.searchParams.delete('sala');
      history.replaceState(null, '', url);
    } catch (e) { /* ignore */ }
  }

  function saveSession(session) {
    S.session = session;
    try {
      if (session) sessionStorage.setItem(STORAGE_SESSION, JSON.stringify(session));
      else sessionStorage.removeItem(STORAGE_SESSION);
    } catch (e) { /* ignore */ }
  }

  function clearSession() {
    stopCamera();
    saveSession(null);
    S.room = null;
    S.joinPreview = null;
    clearUrlRoom();
  }

  // =========================================================================
  // Sonido y toasts
  // =========================================================================

  function ensureAudio() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        try { audioCtx = new AC(); } catch (e) { audioCtx = null; }
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  }

  function beep(freq, dur, type, gain, delay) {
    if (!audioCtx) return;
    try {
      const t0 = audioCtx.currentTime + (delay || 0);
      const osc = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain || 0.06, t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g);
      g.connect(audioCtx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    } catch (e) { /* ignore */ }
  }

  function playSoundFor(type) {
    if (!audioCtx) return;
    if (type === 'gun' || type === 'shot') {
      beep(150, 0.16, 'square', 0.1, 0);
      beep(70, 0.22, 'sawtooth', 0.09, 0.02);
    } else if (type === 'death') {
      beep(392, 0.22, 'sawtooth', 0.05, 0);
      beep(196, 0.34, 'sawtooth', 0.05, 0.14);
    } else if (type === 'shield') {
      beep(740, 0.12, 'sine', 0.08, 0);
      beep(1180, 0.18, 'sine', 0.07, 0.1);
    } else if (type === 'sheriff') {
      beep(523, 0.12, 'triangle', 0.08, 0);
      beep(784, 0.2, 'triangle', 0.08, 0.1);
    } else if (type === 'win') {
      [523, 659, 784, 1047].forEach((f, i) => beep(f, 0.18, 'triangle', 0.08, i * 0.12));
    } else if (type === 'error') {
      beep(180, 0.16, 'square', 0.05, 0);
    } else {
      beep(620, 0.07, 'sine', 0.04, 0);
    }
  }

  function vibrate(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* ignore */ }
  }

  function showToast(text, type = 'info') {
    const wrap = $('toasts');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = `toast t-${type}`;
    el.textContent = text;
    el.addEventListener('click', () => el.remove());
    wrap.appendChild(el);
    while (wrap.children.length > 4) wrap.firstElementChild.remove();
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 300);
    }, 5200);
    playSoundFor(type);
    if (type === 'gun' || type === 'win') vibrate([120, 60, 120]);
    else if (type === 'death' || type === 'shot') vibrate(80);
  }

  // =========================================================================
  // Comunicación con el servidor
  // =========================================================================

  function emitAck(event, payload, cb) {
    if (!S.socket) {
      if (cb) cb({ ok: false, message: 'Sin conexión.' });
      return;
    }
    S.socket.timeout(6000).emit(event, payload, (err, res) => {
      if (err) {
        if (cb) cb({ ok: false, message: 'El servidor no responde. Revisa tu conexión.' });
        return;
      }
      if (cb) cb(res || { ok: false, message: 'Sin respuesta del servidor.' });
    });
  }

  function emitAction(event, payload = {}) {
    if (!S.socket || !S.room) return;
    emitAck(event, payload, (res) => {
      if (res && !res.ok) showToast(res.message || 'No se pudo hacer eso.', 'error');
    });
  }

  function connectSocket() {
    // polling primero y luego upgrade a WebSocket: funciona detrás de proxies
    // (Render, Cloudflare...) y en redes móviles que bloquean WS al inicio.
    S.socket = io({ transports: ['polling', 'websocket'] });

    S.socket.on('connect', () => {
      $('connBanner').classList.add('hidden');
      const urlCode = normalizeCode(new URLSearchParams(location.search).get('sala') || '');
      const sess = S.session;
      const targetCode = S.room ? S.room.code : (sess && urlCode === sess.code ? sess.code : null);
      if (sess && sess.playerId && targetCode && sess.code === targetCode) {
        S.socket.emit('joinRoom', { code: sess.code, playerId: sess.playerId, name: currentName() }, (res) => {
          if (!res || !res.ok) {
            clearSession();
            render();
            showToast((res && res.message) || 'No se pudo volver a entrar a la sala.', 'error');
          }
        });
      }
    });

    S.socket.on('disconnect', () => {
      $('connBanner').classList.remove('hidden');
    });

    S.socket.on('state', onState);

    S.socket.on('toast', (t) => {
      if (t && t.text) showToast(t.text, t.type || 'info');
    });

    S.socket.on('replaced', () => {
      clearSession();
      render();
      showToast('Abriste la sala en otra pestaña o dispositivo.', 'error');
    });
  }

  // =========================================================================
  // Estado
  // =========================================================================

  function onState(st) {
    S.clockOffset = (st.now || Date.now()) - Date.now();
    S.room = st;
    S.joinPreview = null;

    const sess = S.session;
    if (!sess || sess.code !== st.code || sess.playerId !== st.me.id) {
      saveSession({ code: st.code, playerId: st.me.id });
    }
    setUrlRoom(st.code);

    // La cámara solo puede estar abierta si sigo vivo y la acción tiene sentido.
    const cam = S.camera;
    if (cam.active) {
      const me = st.me;
      const stillAllowed = st.phase === 'playing' && me.alive && (
        cam.mode === 'shoot'
          ? (me.role === 'murderer' || me.role === 'sheriff')
          : (me.role === 'innocent' && st.gun.pending)
      );
      if (!stillAllowed) stopCamera();
    }

    render();
  }

  // =========================================================================
  // Render
  // =========================================================================

  function render() {
    const home = $('home');
    const app = $('app');
    if (!S.room) {
      home.classList.remove('hidden');
      app.classList.add('hidden');
      app.innerHTML = '';
      renderJoinSlots();
      return;
    }
    home.classList.add('hidden');
    app.classList.remove('hidden');

    const st = S.room;
    if (st.phase === 'lobby') app.innerHTML = viewLobby(st);
    else if (st.phase === 'reveal') app.innerHTML = viewReveal(st);
    else if (st.phase === 'playing') app.innerHTML = viewPlaying(st);
    else app.innerHTML = viewEnded(st);

    tick();
  }

  function renderHomeCreateSlots() {
    const wrap = $('createSlots');
    if (!wrap) return;
    let html = '';
    for (let n = 1; n <= SLOTS; n++) {
      html += `<button type="button" class="slot-btn" data-action="create" data-num="${n}">
        <span class="slot-num num-${n}">${n}</span>
        <span class="slot-label">Jugador ${n}</span>
        <span class="slot-sub">crear</span>
      </button>`;
    }
    wrap.innerHTML = html;
  }

  function renderJoinSlots() {
    const el = $('joinSlots');
    if (!el) return;
    if (!S.joinPreview) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const taken = new Map(S.joinPreview.players.map((p) => [p.num, p]));
    let html = `<div class="slot-title">Sala <b>${esc(S.joinPreview.code)}</b> — elige tu jugador:</div><div class="slot-grid">`;
    for (let n = 1; n <= SLOTS; n++) {
      const p = taken.get(n);
      if (p) {
        html += `<button type="button" class="slot-btn taken" disabled>
          <span class="slot-num num-${n}">${n}</span>
          <span class="slot-label">Jugador ${n}${p.name ? ' · ' + esc(p.name) : ''}</span>
          <span class="slot-sub">ocupado</span>
        </button>`;
      } else {
        html += `<button type="button" class="slot-btn free" data-action="join" data-num="${n}">
          <span class="slot-num num-${n}">${n}</span>
          <span class="slot-label">Jugador ${n}</span>
          <span class="slot-sub">libre</span>
        </button>`;
      }
    }
    html += '</div>';
    el.innerHTML = html;
    el.classList.remove('hidden');
  }

  function viewLobby(st) {
    const me = st.me;
    const players = st.players.slice().sort((a, b) => a.num - b.num);
    const connected = players.filter((p) => p.connected).length;
    const need = Math.max(0, st.settings.minPlayers - connected);

    return `
    <header class="topbar">
      <div class="room-pill">Sala <b>${esc(st.code)}</b></div>
      <button class="btn ghost small" data-action="leave" type="button">Salir</button>
    </header>

    <section class="card center">
      <div class="muted small">Comparte este código o enlace con tu grupo</div>
      <div class="code-big">${esc(st.code)}</div>
      <div class="row gap">
        <button class="btn small" data-action="copy-code" type="button">Copiar código</button>
        <button class="btn small" data-action="share-link" type="button">Copiar enlace</button>
      </div>
    </section>

    <section class="card">
      <h2 class="card-title">Jugadores <span class="count">${players.length}/${st.settings.maxSlots}</span></h2>
      <ul class="player-list">
        ${players.map((p) => `
          <li class="player-row ${p.num === me.num ? 'me' : ''}">
            <span class="num-badge num-${p.num}">${p.num}</span>
            <span class="player-name">Jugador ${p.num}${p.name ? ` · ${esc(p.name)}` : ''}${p.num === me.num ? ' <em>(tú)</em>' : ''}</span>
            ${p.isHost ? '<span class="tag gold">HOST</span>' : ''}
            ${!p.connected ? '<span class="tag">desconectado</span>' : ''}
          </li>`).join('')}
      </ul>
      ${me.isHost
        ? `<button class="btn primary big" data-action="start" type="button" ${need > 0 ? 'disabled' : ''}>
            ${need > 0 ? `Faltan ${need} jugador${need === 1 ? '' : 'es'} (mín. ${st.settings.minPlayers})` : '▶ Iniciar partida'}
          </button>`
        : '<div class="waiting">⏳ Esperando a que el host inicie la partida…</div>'}
    </section>

    <section class="card">
      <h2 class="card-title">Cómo se juega</h2>
      <ol class="rules">
        <li>Cada uno coge su tarjeta impresa <b>Jugador N</b> (o muestra el QR grande de su móvil).</li>
        <li>Al empezar, cada móvil te dice en secreto tu rol: <b>🔪 Asesino</b>, <b>⭐ Sheriff</b> o <b>😇 Inocente</b>.</li>
        <li>El asesino y el sheriff abren la <b>cámara</b>, apuntan al QR de su objetivo y pulsan <b>DISPARAR</b>.</li>
        <li>El asesino recarga en <b>1 s</b>. El sheriff recarga en <b>3 s</b> y, si mata a un inocente, muere y suelta la pistola.</li>
        <li>Los inocentes tienen <b>un escudo de 3 s</b>. Si cae el sheriff, ve a su móvil y escanea su QR para coger la pistola.</li>
      </ol>
      <p class="muted small">¿No tienes las tarjetas? <a href="/insignias.html" target="_blank" rel="noopener">Imprímelas aquí</a>: son 5 y sirven para siempre.</p>
    </section>`;
  }

  function viewReveal(st) {
    const me = st.me;
    const info = ROLE[me.role] || ROLE.innocent;
    return `
    <header class="topbar">
      <div class="room-pill">Sala <b>${esc(st.code)}</b></div>
      <div class="chip ${info.cls}">${info.icon} ${info.name}</div>
    </header>

    <section class="card center">
      <div class="muted small">Tu rol — que no lo vean los demás</div>
      <div class="reveal-box" data-hold>
        <div class="reveal-cover">👆 Mantén pulsado para ver tu rol</div>
        <div class="reveal-content role-${info.cls}">
          <div class="reveal-icon">${info.icon}</div>
          <div class="reveal-name">${info.name}</div>
          <p class="reveal-desc">${esc(info.desc)}</p>
        </div>
      </div>
      <div class="countdown">La ronda empieza en <b data-reveal-until="${st.revealEndsAt}">15.0</b> s</div>
      ${me.isHost
        ? '<button class="btn primary big" data-action="skip" type="button">Empezar ya</button>'
        : '<div class="waiting">Prepara tu cámara…</div>'}
    </section>

    <section class="card">
      <h2 class="card-title">Jugadores</h2>
      <div class="chips">
        ${st.players.map((p) => `<span class="mini-chip">${p.num} · ${esc(p.name || 'Jugador ' + p.num)}</span>`).join('')}
      </div>
    </section>`;
  }

  function shieldBlock(me) {
    const now = serverNow();
    if (me.shieldUsed && me.shieldUntil > now) {
      return `<section class="card shield-card active">
        <div class="alert-title">🛡️ Escudo activo</div>
        <div class="shield-timer">Te protege <b data-shield-until="${me.shieldUntil}">3.0</b> s</div>
        <p class="muted small">Si te disparan ahora, el disparo se bloquea.</p>
      </section>`;
    }
    if (me.shieldUsed) {
      return `<section class="card shield-card"><div class="muted">🛡️ Escudo agotado. Ya no puedes volver a usarlo.</div></section>`;
    }
    return `<section class="card shield-card">
      <div class="alert-title">🛡️ Escudo (1 uso)</div>
      <p class="muted small">Actívalo para bloquearte durante 3 segundos. Si nadie te dispara en ese tiempo, se gasta igualmente.</p>
      <button class="btn shield big" data-action="shield" type="button">🛡️ Activar escudo (3 s)</button>
    </section>`;
  }

  function aliveView(st, info) {
    const me = st.me;
    const gun = st.gun;
    let html = '';

    if (gun.pending && me.role === 'innocent') {
      html += `<section class="card gun-alert">
        <div class="alert-title">🔫 ¡PISTOLA CAÍDA!</div>
        <p>El sheriff (Jugador ${gun.byNum}${gun.byName ? ' · ' + esc(gun.byName) : ''}) ha muerto. <b>Ve a su móvil</b> y escanea el QR de su pantalla para coger la pistola.</p>
        <button class="btn danger big" data-action="pickup-cam" type="button">📷 Escanear pistola caída</button>
      </section>`;
    } else if (gun.pending) {
      html += `<div class="banner">🔫 Pistola caída en el móvil de Jugador ${gun.byNum}. Solo un inocente puede recogerla.</div>`;
    }

    if (me.role === 'murderer' || me.role === 'sheriff') {
      html += `<section class="card weapon-card">
        <div class="weapon-head">
          <span class="weapon-title">${me.role === 'murderer' ? '🔪 Tu arma: asesino' : '⭐ Tu arma: sheriff'}</span>
          <span class="cooldown" data-cd-text data-until="${me.cooldownUntil}" data-ready="✅ Listo">…</span>
        </div>
        <p class="muted small">${me.role === 'murderer'
          ? 'Abre la cámara y apunta al QR de tu objetivo. Si tiene escudo, el disparo se bloquea. Recarga: 1 s.'
          : 'Abre la cámara y apunta al QR. Si es el asesino, ganan; si es inocente, mueres tú. Recarga: 3 s.'}</p>
        <button class="btn primary big" data-action="shoot-cam" type="button">📷 Abrir cámara para disparar</button>
      </section>`;
    }

    if (me.role === 'innocent') {
      html += shieldBlock(me);
    }

    html += `<section class="card badge-card center">
      <div class="badge-title">Jugador ${me.num}</div>
      ${me.name ? `<div class="badge-name">${esc(me.name)}</div>` : ''}
      <img class="qr-img" src="/insignias/jugador-${me.num}.svg" alt="QR de Jugador ${me.num}" draggable="false">
      <div class="muted small">Tu insignia. Si no llevas la tarjeta impresa, muestra este QR para que te puedan apuntar.</div>
    </section>`;

    return html;
  }

  function deadView(st, info) {
    const me = st.me;
    if (me.pickup) {
      return `<section class="card center pickup-card">
        <div class="dead-title">💀 Has muerto</div>
        <p class="muted">Eras <b>SHERIFF</b>. Tu pistola ha caído al suelo.</p>
        <div class="alert-title">🔫 PISTOLA CAÍDA</div>
        <p>Muestra esta pantalla a un <b>inocente</b> para que escanee el QR y recoja tu pistola. No dejes que la escanee el asesino.</p>
        <img class="qr-img qr-pickup" src="${me.pickup.dataUrl}" alt="QR de pistola caída" draggable="false">
        <div class="muted small">Jugador ${me.num} · Pistola sin recoger</div>
      </section>`;
    }
    let extra = '';
    if (me.role === 'sheriff' && st.gun.dropped && st.gun.pickedUpByNum) {
      extra = `<div class="banner">⭐ Jugador ${st.gun.pickedUpByNum}${st.gun.pickedUpByName ? ' · ' + esc(st.gun.pickedUpByName) : ''} recogió tu pistola y ahora es sheriff.</div>`;
    }
    return `<section class="card center">
      <div class="dead-title">💀 Estás muerto</div>
      <p class="muted">Eras <b>${info.icon} ${info.name}</b>. Observa la partida: no puedes disparar ni usar la cámara.</p>
      ${extra}
    </section>`;
  }

  function viewPlaying(st) {
    const me = st.me;
    const info = ROLE[me.role] || ROLE.innocent;
    const players = st.players.slice().sort((a, b) => a.num - b.num);
    const feed = st.events.slice().reverse();

    return `
    <header class="topbar">
      <div class="room-pill">Sala <b>${esc(st.code)}</b></div>
      <div class="chip ${info.cls}">${info.icon} ${info.name} · J${me.num}</div>
    </header>

    ${me.alive ? aliveView(st, info) : deadView(st, info)}

    <section class="card">
      <h2 class="card-title">Jugadores</h2>
      <ul class="player-list">
        ${players.map((p) => `
          <li class="player-row ${p.alive ? '' : 'dead'} ${p.num === me.num ? 'me' : ''}">
            <span class="num-badge num-${p.num}">${p.num}</span>
            <span class="player-name">Jugador ${p.num}${p.name ? ` · ${esc(p.name)}` : ''}${p.num === me.num ? ' <em>(tú)</em>' : ''}</span>
            <span class="state">${p.alive ? (p.connected ? '❤️' : '📴') : `💀 ${p.role && ROLE[p.role] ? ROLE[p.role].name : ''}`}</span>
          </li>`).join('')}
      </ul>
    </section>

    <section class="card">
      <h2 class="card-title">Sucesos</h2>
      <ul class="feed">
        ${feed.length
          ? feed.map((e) => `<li class="feed-item t-${esc(e.type)}">${esc(e.text)}</li>`).join('')
          : '<li class="muted small">Aún no ha pasado nada…</li>'}
      </ul>
    </section>

    <div class="bottom-actions">
      <button class="btn ghost small" data-action="leave" type="button">Salir de la partida</button>
    </div>`;
  }

  function viewEnded(st) {
    const me = st.me;
    const good = st.winner === 'good';
    const players = st.players.slice().sort((a, b) => a.num - b.num);
    const feed = st.events.slice().reverse();

    return `
    <header class="topbar">
      <div class="room-pill">Sala <b>${esc(st.code)}</b></div>
      <button class="btn ghost small" data-action="leave" type="button">Salir</button>
    </header>

    <section class="card center end-banner ${good ? 'good' : 'bad'}">
      <div class="end-icon">${good ? '🏆' : '🔪'}</div>
      <h2>${good ? '¡Gana el bando bueno!' : '¡Gana el asesino!'}</h2>
      <p>${esc(st.endReason)}</p>
    </section>

    <section class="card">
      <h2 class="card-title">Roles de esta ronda</h2>
      <ul class="player-list">
        ${players.map((p) => {
          const r = ROLE[p.role];
          return `<li class="player-row ${p.alive ? '' : 'dead'} ${p.num === me.num ? 'me' : ''}">
            <span class="num-badge num-${p.num}">${p.num}</span>
            <span class="player-name">Jugador ${p.num}${p.name ? ` · ${esc(p.name)}` : ''}${p.num === me.num ? ' <em>(tú)</em>' : ''}</span>
            <span class="tag ${r ? r.cls : ''}">${r ? r.icon + ' ' + r.name : ''}</span>
            <span class="state">${p.alive ? '❤️' : '💀'}</span>
          </li>`;
        }).join('')}
      </ul>
    </section>

    <section class="card">
      <h2 class="card-title">Sucesos</h2>
      <ul class="feed">
        ${feed.map((e) => `<li class="feed-item t-${esc(e.type)}">${esc(e.text)}</li>`).join('')}
      </ul>
    </section>

    ${me.isHost
      ? '<button class="btn primary big" data-action="start" type="button">🔁 Jugar otra ronda</button>'
      : '<div class="waiting">⏳ Esperando a que el host inicie otra ronda…</div>'}
    `;
  }

  // =========================================================================
  // Tick (cuentas atrás)
  // =========================================================================

  function tick() {
    const now = serverNow();

    document.querySelectorAll('[data-cd-text]').forEach((el) => {
      const rem = Math.max(0, (Number(el.dataset.until) || 0) - now);
      el.textContent = rem > 0 ? `Recargando… ${(rem / 1000).toFixed(1)} s` : (el.dataset.ready || '✅ Listo');
      el.classList.toggle('reloading', rem > 0);
    });

    document.querySelectorAll('[data-reveal-until]').forEach((el) => {
      const rem = Math.max(0, (Number(el.dataset.revealUntil) || 0) - now);
      el.textContent = (rem / 1000).toFixed(1);
    });

    document.querySelectorAll('[data-shield-until]').forEach((el) => {
      const until = Number(el.dataset.shieldUntil) || 0;
      const rem = Math.max(0, until - now);
      el.textContent = (rem / 1000).toFixed(1);
      // Si el escudo caduca sin que nos disparen, se muestra como agotado.
      if (rem <= 0 && S.room && S.room.me && S.room.me.shieldUntil === until && S.shieldExpiredShown !== until) {
        S.shieldExpiredShown = until;
        setTimeout(() => {
          if (S.room && S.room.me && S.room.me.shieldUntil === until) render();
        }, 0);
      }
    });

    tickCameraUI();
  }

  // =========================================================================
  // Acciones
  // =========================================================================

  function createRoom(num) {
    if (S.pendingAction) return;
    S.pendingAction = true;
    const name = currentName();
    try { localStorage.setItem(STORAGE_NAME, name); } catch (e) { /* ignore */ }
    emitAck('createRoom', { num, name }, (res) => {
      S.pendingAction = false;
      if (!res.ok) showToast(res.message || 'No se pudo crear la sala.', 'error');
    });
  }

  function peekRoom() {
    const code = normalizeCode($('codeInput').value);
    if (code.length < 4) {
      showToast('Escribe el código de 4 caracteres de la sala.', 'error');
      return;
    }
    emitAck('peekRoom', { code, playerId: S.session ? S.session.playerId : null }, (res) => {
      if (!res.ok) {
        S.joinPreview = null;
        renderJoinSlots();
        showToast(res.message || 'Sala no encontrada.', 'error');
        return;
      }
      // Si ya estaba en esa sala (misma sesión), vuelvo a entrar directamente.
      if (res.playerNum && S.session && S.session.code === res.code) {
        emitAck('joinRoom', { code: res.code, playerId: S.session.playerId, name: currentName() }, (r2) => {
          if (!r2.ok) showToast(r2.message || 'No se pudo volver a entrar.', 'error');
        });
        return;
      }
      if (res.phase !== 'lobby') {
        showToast(
          res.phase === 'ended'
            ? 'La partida ya terminó. Pide que inicien otra ronda o crea una sala nueva.'
            : 'La partida ya está en curso. Espera a la próxima ronda.',
          'error'
        );
        return;
      }
      S.joinPreview = { code: res.code, players: res.players };
      renderJoinSlots();
    });
  }

  function joinRoom(num) {
    if (S.pendingAction || !S.joinPreview) return;
    S.pendingAction = true;
    const code = S.joinPreview.code;
    const name = currentName();
    try { localStorage.setItem(STORAGE_NAME, name); } catch (e) { /* ignore */ }
    emitAck('joinRoom', { code, num, name }, (res) => {
      S.pendingAction = false;
      if (!res.ok) {
        showToast(res.message || 'No se pudo entrar a la sala.', 'error');
        emitAck('peekRoom', { code }, (r2) => {
          if (r2.ok && r2.phase === 'lobby') {
            S.joinPreview = { code: r2.code, players: r2.players };
          } else {
            S.joinPreview = null;
          }
          renderJoinSlots();
        });
      }
    });
  }

  function leaveRoom() {
    stopCamera();
    emitAck('leaveRoom', {}, () => {});
    clearSession();
    render();
  }

  async function copyText(text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast('Copiado: ' + text, 'info');
    } catch (e) {
      showToast('No se pudo copiar. Texto: ' + text, 'error');
    }
  }

  // =========================================================================
  // Cámara + escáner QR
  // =========================================================================

  async function openCamera(mode) {
    if (S.camera.active) return;
    const st = S.room;
    if (!st || st.phase !== 'playing') return;
    const me = st.me;
    if (!me.alive) { showToast('Estás muerto: no puedes usar la cámara.', 'error'); return; }
    if (mode === 'shoot' && !(me.role === 'murderer' || me.role === 'sheriff')) return;
    if (mode === 'pickup' && !(me.role === 'innocent' && st.gun.pending)) return;

    ensureAudio();
    const cam = defaultCamera();
    cam.active = true;
    cam.mode = mode;
    S.camera = cam;

    const badge = $('camBadge');
    badge.textContent = mode === 'shoot'
      ? `${ROLE[me.role].icon} ${ROLE[me.role].name} · Jugador ${me.num}`
      : `😇 INOCENTE · Jugador ${me.num}`;
    badge.className = `chip chip-dark ${me.role}`;

    $('camTarget').classList.add('hidden');
    const idle = $('camIdle');
    idle.classList.remove('hidden');
    idle.textContent = 'Iniciando cámara…';
    $('camHint').textContent = mode === 'shoot'
      ? 'Apunta al QR de tu objetivo'
      : 'Apunta al QR de la pistola caída (móvil del sheriff muerto)';

    $('camera').classList.remove('hidden');
    $('camera').setAttribute('aria-hidden', 'false');
    document.body.classList.add('cam-open');

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      cam.error = 'Tu navegador no permite usar la cámara aquí. Necesitas HTTPS y dar permiso.';
      tickCameraUI();
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      });
      if (S.camera !== cam || !cam.active) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      cam.stream = stream;
      const v = $('camVideo');
      v.srcObject = stream;
      await v.play();
      if (S.camera !== cam || !cam.active) return;

      if (!scanCanvas) {
        scanCanvas = document.createElement('canvas');
        scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
      }
      camScanLoop(cam);
    } catch (err) {
      console.warn('camera error', err);
      cam.error = 'No se pudo abrir la cámara. Da permiso de cámara y usa HTTPS.'
        + (err && err.name ? ` (${err.name})` : '');
      tickCameraUI();
    }
  }

  function stopCamera() {
    const cam = S.camera;
    if (cam) {
      cam.active = false;
      if (cam.scanTimer) clearTimeout(cam.scanTimer);
      if (cam.stream) {
        try { cam.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
      }
    }
    S.camera = defaultCamera();
    const v = $('camVideo');
    if (v) {
      try { v.pause(); } catch (e) { /* ignore */ }
      v.srcObject = null;
    }
    const overlay = $('camera');
    if (overlay) {
      overlay.classList.add('hidden');
      overlay.setAttribute('aria-hidden', 'true');
    }
    document.body.classList.remove('cam-open');
  }

  function camScanLoop(cam) {
    if (S.camera !== cam || !cam.active) return;
    try { camDetect(cam); } catch (err) { /* frame error: se ignora */ }
    cam.scanTimer = setTimeout(() => camScanLoop(cam), 90);
  }

  function camDetect(cam) {
    const v = $('camVideo');
    if (!v || v.readyState < 2 || !v.videoWidth || !scanCtx) return;
    const maxDim = 640;
    const scale = Math.min(1, maxDim / Math.max(v.videoWidth, v.videoHeight));
    const w = Math.max(1, Math.round(v.videoWidth * scale));
    const h = Math.max(1, Math.round(v.videoHeight * scale));
    if (scanCanvas.width !== w || scanCanvas.height !== h) {
      scanCanvas.width = w;
      scanCanvas.height = h;
    }
    scanCtx.drawImage(v, 0, 0, w, h);
    const img = scanCtx.getImageData(0, 0, w, h);
    if (typeof window.jsQR !== 'function') return;
    const code = window.jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
    if (!code || !code.data) return;
    camHandleScan(cam, code.data);
  }

  function camTempHint(cam, text) {
    cam.hint = text;
    cam.hintUntil = performance.now() + 2200;
  }

  function camHandleScan(cam, text) {
    const st = S.room;
    if (!st) return;

    const tm = TARGET_RE.exec(text);
    if (tm) {
      const num = Number(tm[1]);
      if (cam.mode === 'shoot') {
        const player = st.players.find((p) => p.num === num);
        if (!player) {
          camTempHint(cam, `El QR de Jugador ${num} no pertenece a esta sala.`);
          return;
        }
        cam.target = { kind: 'target', num, text, seenAt: performance.now() };
      } else {
        camTempHint(cam, 'Ese es el QR de un jugador. Busca el QR de la pistola caída en el móvil del sheriff muerto.');
      }
      return;
    }

    if (PICKUP_RE.test(text)) {
      if (cam.mode === 'pickup') {
        cam.target = { kind: 'pickup', text, seenAt: performance.now() };
      } else {
        camTempHint(cam, 'Esa es la pistola caída: solo los inocentes pueden recogerla.');
      }
      return;
    }

    camTempHint(cam, 'QR no reconocido. Debe ser una insignia de jugador (Jugador 1–5) o el QR de la pistola caída.');
  }

  function tickCameraUI() {
    const cam = S.camera;
    if (!cam.active) return;

    const nowP = performance.now();
    const now = serverNow();
    const defaultHint = cam.mode === 'shoot'
      ? 'Apunta al QR de tu objetivo'
      : 'Apunta al QR de la pistola caída (móvil del sheriff muerto)';
    $('camHint').textContent = (cam.hint && cam.hintUntil > nowP) ? cam.hint : defaultHint;

    const targetEl = $('camTarget');
    const idleEl = $('camIdle');

    if (cam.error) {
      targetEl.classList.add('hidden');
      idleEl.classList.remove('hidden');
      idleEl.textContent = '⚠️ ' + cam.error;
      return;
    }

    const target = cam.target;
    const fresh = target && (nowP - target.seenAt <= 3000);
    if (!fresh) {
      if (target) cam.target = null;
      targetEl.classList.add('hidden');
      idleEl.classList.remove('hidden');
      idleEl.textContent = 'Buscando QR…';
      return;
    }

    idleEl.classList.add('hidden');
    targetEl.classList.remove('hidden');

    const fireBtn = $('fireBtn');
    const labelEl = $('camTargetLabel');
    const nameEl = $('camTargetName');
    const subEl = $('camTargetSub');
    const st = S.room;
    const me = st ? st.me : null;

    if (target.kind === 'target') {
      labelEl.textContent = 'Objetivo detectado';
      nameEl.textContent = `Jugador ${target.num}`;
      const player = st ? st.players.find((p) => p.num === target.num) : null;
      const cdRem = Math.max(0, (me ? me.cooldownUntil : 0) - now);
      let sub = '';
      let disabled = false;
      let btnText = 'DISPARAR';

      if (!st || st.phase !== 'playing' || !me || !me.alive) {
        sub = 'La ronda ya terminó'; disabled = true;
      } else if (!player) {
        sub = 'Jugador no encontrado'; disabled = true;
      } else if (player.num === me.num) {
        sub = 'Eres tú… apunta a otro'; disabled = true;
      } else if (!player.alive) {
        sub = 'Ya está eliminado'; disabled = true;
      } else if (cdRem > 0) {
        sub = `Recargando… ${(cdRem / 1000).toFixed(1)} s`; disabled = true; btnText = 'RECARGANDO';
      } else {
        sub = player.name ? player.name : 'Listo para disparar';
      }
      if (cam.busy) { disabled = true; btnText = '…'; }

      subEl.textContent = sub;
      fireBtn.textContent = btnText;
      fireBtn.disabled = disabled;
      fireBtn.classList.toggle('reloading', cdRem > 0);
    } else {
      labelEl.textContent = 'Pistola caída';
      nameEl.textContent = st && st.gun.byNum ? `Jugador ${st.gun.byNum}` : 'Sheriff caído';
      let sub = '';
      let disabled = false;

      if (!st || st.phase !== 'playing' || !me || !me.alive) {
        sub = 'La ronda ya terminó'; disabled = true;
      } else if (!st.gun.pending) {
        sub = 'La pistola ya fue recogida'; disabled = true;
      } else if (me.role !== 'innocent') {
        sub = 'Solo los inocentes pueden recogerla'; disabled = true;
      } else {
        sub = 'Pulsa para cogerla y ser sheriff';
      }
      if (cam.busy) disabled = true;

      subEl.textContent = sub;
      fireBtn.textContent = cam.busy ? '…' : 'RECOGER PISTOLA';
      fireBtn.disabled = disabled;
      fireBtn.classList.remove('reloading');
    }
  }

  function handleFire() {
    const cam = S.camera;
    if (!cam.active || cam.busy) return;
    const target = cam.target;
    if (!target || performance.now() - target.seenAt > 3000) return;
    const st = S.room;
    const me = st ? st.me : null;
    if (!st || st.phase !== 'playing' || !me || !me.alive) return;

    if (target.kind === 'target') {
      if (serverNow() < me.cooldownUntil) return;
      cam.busy = true;
      tickCameraUI();
      emitAck('shoot', { scannedText: target.text }, (res) => {
        if (S.camera !== cam) return;
        cam.busy = false;
        if (!res.ok) showToast(res.message || 'No se pudo disparar.', 'error');
        tickCameraUI();
      });
    } else {
      cam.busy = true;
      tickCameraUI();
      emitAck('pickupGun', { scannedText: target.text }, (res) => {
        if (S.camera !== cam) return;
        cam.busy = false;
        if (res.ok) stopCamera();
        else {
          showToast(res.message || 'No se pudo recoger la pistola.', 'error');
          tickCameraUI();
        }
      });
    }
  }

  // =========================================================================
  // Eventos DOM
  // =========================================================================

  function bindEvents() {
    document.addEventListener('pointerdown', ensureAudio);

    document.addEventListener('click', (ev) => {
      const el = ev.target.closest('[data-action]');
      if (!el || el.disabled) return;
      const action = el.dataset.action;
      switch (action) {
        case 'create': createRoom(Number(el.dataset.num)); break;
        case 'join': joinRoom(Number(el.dataset.num)); break;
        case 'peek': peekRoom(); break;
        case 'start': emitAction('startGame'); break;
        case 'skip': emitAction('skipReveal'); break;
        case 'shield': emitAction('activateShield'); break;
        case 'shoot-cam': openCamera('shoot'); break;
        case 'pickup-cam': openCamera('pickup'); break;
        case 'leave': leaveRoom(); break;
        case 'copy-code': copyText(S.room ? S.room.code : ''); break;
        case 'share-link': copyText(S.room ? shareLink(S.room.code) : ''); break;
        default: break;
      }
    });

    // Mantener pulsado para revelar el rol
    const holdEnd = () => {
      document.querySelectorAll('[data-hold].show').forEach((b) => b.classList.remove('show'));
    };
    document.addEventListener('pointerdown', (ev) => {
      const box = ev.target.closest('[data-hold]');
      if (!box) return;
      ev.preventDefault();
      box.classList.add('show');
    });
    document.addEventListener('pointerup', holdEnd);
    document.addEventListener('pointercancel', holdEnd);
    window.addEventListener('blur', holdEnd);
    document.addEventListener('pointerleave', holdEnd, true);
    document.addEventListener('contextmenu', (ev) => {
      if (ev.target.closest('[data-hold]')) ev.preventDefault();
    });

    // Cámara
    $('camClose').addEventListener('click', stopCamera);
    $('fireBtn').addEventListener('click', handleFire);

    // Inicio: nombre y código
    $('nameInput').addEventListener('input', () => {
      try { localStorage.setItem(STORAGE_NAME, currentName()); } catch (e) { /* ignore */ }
    });
    $('codeInput').addEventListener('input', () => {
      const el = $('codeInput');
      el.value = normalizeCode(el.value);
      if (S.joinPreview && S.joinPreview.code !== el.value) {
        S.joinPreview = null;
        renderJoinSlots();
      }
    });
    $('codeInput').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        peekRoom();
      }
    });
  }

  // =========================================================================
  // Inicio
  // =========================================================================

  function init() {
    try { $('nameInput').value = localStorage.getItem(STORAGE_NAME) || ''; } catch (e) { /* ignore */ }

    try {
      const raw = sessionStorage.getItem(STORAGE_SESSION);
      if (raw) S.session = JSON.parse(raw);
    } catch (e) { S.session = null; }

    const urlCode = normalizeCode(new URLSearchParams(location.search).get('sala') || '');
    if (urlCode) $('codeInput').value = urlCode;

    renderHomeCreateSlots();
    bindEvents();
    connectSocket();
    setInterval(tick, 100);
  }

  init();
})();
