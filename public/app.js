(() => {
  'use strict';

  // =========================================================================
  // Constantes
  // =========================================================================

  const ROLE = {
    murderer: {
      name: 'ASESINO', icon: '🔪', cls: 'murderer',
      desc: 'Lanza cuchillos (recarga 2 s) o apuñala de cerca (melee). Tienes 3 poderes ofensivos de un uso: Instinto, Cuchillo ardiente y Furia. No puedes coger la pistola caída. Ganas si eliminas a todos.',
    },
    sheriff: {
      name: 'SHERIFF', icon: '⭐', cls: 'sheriff',
      desc: 'Dispara con la pistola usando la cámara AR (recarga 3 s). Si aciertas al asesino, gana el bando bueno. Si matas a un inocente, mueres y sueltas la pistola.',
    },
    innocent: {
      name: 'INOCENTE', icon: '😇', cls: 'innocent',
      desc: 'Tienes un escudo de 3 s (un solo uso). Si el sheriff muere, abre la cámara AR, apunta al cuerpo del sheriff caído y recoge su pistola.',
    },
  };

  const STORAGE_NAME = 'mm2.name';
  const STORAGE_SESSION = 'mm2.session';
  const SLOTS = 5;

  // Reconocimiento facial (face-api) y umbrales de coincidencia (distancia euclídea).
  const FACE_SIZE = 128;
  const FACE_STRONG = 0.5;
  const FACE_MAX = 0.56;

  // Altura mínima del cuerpo en el encuadre para considerar que está "cerca" (melee).
  const MELEE_CLOSE_H = 0.55;

  const MODEL_URLS = {
    face: '/models/face-api',
    coco: '/models/coco-ssd/model.json',
  };

  const $ = (id) => document.getElementById(id);

  function defaultCamera() {
    return {
      active: false,
      mode: null, // shoot | pickup
      manualMode: false,
      stream: null,
      coco: null,
      modelsReady: false,
      error: '',
      status: '',
      tracks: [],
      nextTrackId: 1,
      target: null, // { num, source: 'face'|'manual', trackId }
      hint: '',
      hintUntil: 0,
      busy: false,
      loopTimer: null,
      drawRaf: null,
      chipSig: '',
      lastAutoNum: null,
      sourceW: 0,
      sourceH: 0,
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

  // Estado del modal de registro facial.
  const faceReg = {
    active: false,
    ready: false,
    busy: false,
    stream: null,
    token: 0,
  };

  let audioCtx = null;
  let workCanvas = null;
  let workCtx = null;

  // Cachés de scripts y modelos (se cargan solo cuando hacen falta).
  const scriptCache = {};
  let faceModelsPromise = null;
  let arModelsPromise = null;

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
    closeFaceReg();
    saveSession(null);
    S.room = null;
    S.joinPreview = null;
    clearUrlRoom();
  }

  function playerTitle(p) {
    return `Jugador ${p.num}${p.name ? ` · ${p.name}` : ''}`;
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
    } else if (type === 'power') {
      beep(330, 0.12, 'sawtooth', 0.05, 0);
      beep(660, 0.16, 'triangle', 0.07, 0.08);
      beep(990, 0.2, 'triangle', 0.06, 0.16);
    } else if (type === 'win') {
      [523, 659, 784, 1047].forEach((f, i) => beep(f, 0.18, 'triangle', 0.08, i * 0.12));
    } else if (type === 'error') {
      beep(180, 0.16, 'square', 0.05, 0);
    } else {
      beep(620, 0.07, 'sine', 0.04, 0);
    }
  }

  function vibrate(pattern) {
    try {
      // Sin interacción previa del usuario, Chrome bloquea vibrate y lo marca
      // como error en consola; no hace falta insistir.
      if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
      if (navigator.vibrate) navigator.vibrate(pattern);
    } catch (e) { /* ignore */ }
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

    // El registro facial solo tiene sentido en lobby, revelación o fin de ronda.
    if (faceReg.active && !['lobby', 'reveal', 'ended'].includes(st.phase)) {
      closeFaceReg();
    }

    // La cámara solo puede estar abierta si sigo vivo y la acción tiene sentido.
    const cam = S.camera;
    if (cam.active) {
      const me = st.me;
      const stillAllowed = st.phase === 'playing' && me.alive && (
        cam.mode === 'shoot'
          ? (me.role === 'murderer' || me.role === 'sheriff')
          : (me.role === 'innocent' && st.gun.pending)
      );
      if (!stillAllowed) {
        stopCamera();
      } else if (cam.manualMode && cam.mode === 'pickup' && st.gun.pending) {
        cam.target = { num: st.gun.byNum, source: 'manual', trackId: null };
      }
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
    const connected = players.filter((p) => p.connected);
    const need = Math.max(0, st.settings.minPlayers - connected.length);
    const missingFaces = connected.filter((p) => !p.hasFace).length;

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
            ${p.hasFace ? '<span class="tag face">📸 cara ✓</span>' : '<span class="tag">sin cara</span>'}
            ${p.isHost ? '<span class="tag gold">HOST</span>' : ''}
            ${!p.connected ? '<span class="tag">desconectado</span>' : ''}
          </li>`).join('')}
      </ul>
      ${me.isHost
        ? `<button class="btn primary big" data-action="start" type="button" ${need > 0 ? 'disabled' : ''}>
            ${need > 0 ? `Faltan ${need} jugador${need === 1 ? '' : 'es'} (mín. ${st.settings.minPlayers})` : '▶ Iniciar partida'}
          </button>
          ${need === 0
            ? `<div class="muted small center-note">${missingFaces > 0
                ? `⚠️ ${missingFaces} jugador${missingFaces === 1 ? '' : 'es'} sin cara: se le${missingFaces === 1 ? 's' : ''} podrá identificar a mano.`
                : '✅ Todos tienen la cara registrada.'}</div>`
            : ''}`
        : '<div class="waiting">⏳ Esperando a que el host inicie la partida…</div>'}
    </section>

    <section class="card face-card ${me.hasFace ? 'done' : ''}">
      <div class="face-title">${me.hasFace ? '📸 Tu cara está registrada' : '📸 Registra tu cara'}</div>
      <p class="muted small">${me.hasFace
        ? 'La cámara AR de los demás podrá reconocerte y poner tu nombre sobre tu cuerpo.'
        : 'La cámara AR te reconocerá y pondrá tu nombre sobre tu cuerpo. Solo se guarda una huella de 128 números en la sala; no se guarda ninguna foto.'}</p>
      <button class="btn ${me.hasFace ? 'ghost' : 'primary'} manual-btn" data-action="face-reg" type="button">${me.hasFace ? '🔄 Volver a registrar mi cara' : '📸 Registrar mi cara'}</button>
    </section>

    <section class="card">
      <h2 class="card-title">Cómo se juega</h2>
      <ol class="rules">
        <li>Cada uno elige su número (<b>Jugador 1–5</b>). No hay que imprimir nada.</li>
        <li>Registra tu cara con la cámara frontal. No se guarda la foto: solo una huella facial de 128 números.</li>
        <li>Al empezar, cada móvil te dice en secreto tu rol: <b>🔪 Asesino</b>, <b>⭐ Sheriff</b> o <b>😇 Inocente</b>.</li>
        <li><b>Asesino:</b> lanza cuchillos (<b>recarga 2 s</b>) o apuñala de cerca (melee). Tiene 3 poderes ofensivos de un uso: <b>Instinto</b>, <b>Cuchillo ardiente</b> y <b>Furia</b>.</li>
        <li><b>Sheriff:</b> dispara con la pistola (<b>recarga 3 s</b>). Si mata a un inocente, muere y suelta la pistola.</li>
        <li>La <b>cámara AR</b> detecta cuerpos y reconoce caras para etiquetar a cada persona. Si no la reconoce, eliges el objetivo a mano.</li>
        <li><b>Inocente:</b> escudo de <b>3 s</b> de un solo uso. Si cae el sheriff, apunta con la cámara AR al cuerpo del sheriff caído y recoge la pistola dorada.</li>
      </ol>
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

    <section class="card ${me.hasFace ? 'face-card done' : 'face-card'}">
      ${me.hasFace
        ? '<div class="face-title">📸 Cara registrada</div><p class="muted small">La cámara AR podrá reconocerte y etiquetar tu cuerpo.</p>'
        : '<div class="face-title">📸 Aún no registraste tu cara</div><p class="muted small">Puedes registrarla ahora mismo. Si no, esta ronda se jugará con identificación manual.</p><button class="btn primary manual-btn" data-action="face-reg" type="button">📸 Registrar mi cara ahora</button>'}
    </section>

    <section class="card">
      <h2 class="card-title">Jugadores</h2>
      <div class="chips">
        ${st.players.map((p) => `<span class="mini-chip">${p.num} · ${esc(p.name || 'Jugador ' + p.num)}${p.hasFace ? ' 📸' : ''}</span>`).join('')}
      </div>
    </section>`;
  }

  function shieldBlock(me) {
    const now = serverNow();
    if (me.shieldUsed && me.shieldUntil > now) {
      return `<section class="card shield-card active">
        <div class="alert-title">🛡️ Escudo activo</div>
        <div class="shield-timer">Te protege <b data-shield-until="${me.shieldUntil}">3.0</b> s</div>
        <p class="muted small">Si te atacan ahora, el ataque se bloquea (salvo el Cuchillo ardiente del asesino).</p>
      </section>`;
    }
    if (me.shieldUsed) {
      return `<section class="card shield-card"><div class="muted">🛡️ Escudo agotado. Ya no puedes volver a usarlo.</div></section>`;
    }
    return `<section class="card shield-card">
      <div class="alert-title">🛡️ Escudo (1 uso)</div>
      <p class="muted small">Actívalo para bloquearte durante 3 segundos. Si nadie te ataca en ese tiempo, se gasta igualmente.</p>
      <button class="btn shield big" data-action="shield" type="button">🛡️ Activar escudo (3 s)</button>
    </section>`;
  }

  function powerButton(st, key, icon, title, desc) {
    const me = st.me;
    const pw = me.powers && me.powers[key];
    if (!pw) return '';
    const now = serverNow();
    const activeUntil = pw.activeUntil || 0;
    const active = activeUntil > now;
    let cls = '';
    let sub = desc;
    let disabled = false;
    if (active) {
      cls = 'active';
      sub = `${key === 'frenzy' ? '⚡ Activa' : '👁️ Activo'} <b data-power-until="${activeUntil}" data-power-kind="${key}">${Math.max(0, (activeUntil - now) / 1000).toFixed(1)}</b> s`;
      disabled = true;
    } else if (key === 'flame' && pw.armed) {
      cls = 'armed';
      sub = '🔥 Preparado: tu próximo ataque atraviesa el escudo.';
      disabled = true;
    } else if (pw.used) {
      cls = 'used';
      sub = key === 'flame' ? 'Ya lo consumiste en esta ronda.' : 'Ya usado en esta ronda.';
      disabled = true;
    }
    return `<button type="button" class="power-btn ${cls}" data-action="power" data-power="${key}" ${disabled ? 'disabled' : ''}>
      <span class="power-icon">${icon}</span>
      <span class="power-body">
        <span class="power-name">${title}</span>
        <span class="power-desc">${sub}</span>
      </span>
    </button>`;
  }

  function aliveView(st, info) {
    const me = st.me;
    const gun = st.gun;
    const now = serverNow();
    let html = '';

    if (me.role === 'murderer' && me.instinct) {
      const rem = Math.max(0, (me.instinct.until - now) / 1000);
      html += `<section class="card instinct-card">
        <div class="alert-title">👁️ Instinto activo</div>
        <p>El sheriff es <b>Jugador ${me.instinct.sheriffNum}${me.instinct.sheriffName ? ' · ' + esc(me.instinct.sheriffName) : ''}</b>.</p>
        <div class="muted small">Termina en <b data-power-until="${me.instinct.until}" data-power-kind="instinct">${rem.toFixed(1)}</b> s</div>
      </section>`;
    }

    if (gun.pending && me.role === 'innocent') {
      html += `<section class="card gun-alert">
        <div class="alert-title">🔫 ¡PISTOLA CAÍDA!</div>
        <p>El sheriff (Jugador ${gun.byNum}${gun.byName ? ' · ' + esc(gun.byName) : ''}) ha muerto. Su pistola dorada está junto a su cuerpo: abre la cámara AR y <b>apunta al cuerpo del sheriff caído</b> para recogerla.</p>
        <button class="btn danger big" data-action="pickup-cam" type="button">📷 Buscar pistola caída (AR)</button>
        <button class="btn ghost manual-btn" data-action="pickup-manual" type="button">🖐 Recoger en modo manual</button>
      </section>`;
    } else if (gun.pending) {
      html += `<div class="banner">🔫 Pistola caída junto al cuerpo de Jugador ${gun.byNum}${gun.byName ? ' · ' + esc(gun.byName) : ''}. Solo un inocente puede recogerla.</div>`;
    }

    if (me.role === 'murderer' || me.role === 'sheriff') {
      const flameArmed = !!(me.powers && me.powers.flame && me.powers.flame.armed);
      const frenzyActive = !!(me.powers && me.powers.frenzy && me.powers.frenzy.activeUntil > now);
      let weaponDesc;
      if (me.role === 'murderer') {
        weaponDesc = (flameArmed ? '🔥 Cuchillo ardiente preparado: tu próximo ataque atraviesa el escudo. ' : '')
          + (frenzyActive ? '⚡ FURIA activa: recarga de 0,6 s. ' : 'Lanza cuchillos (recarga 2 s) o apuñala de cerca (melee). ')
          + 'La cámara reconoce caras y etiqueta a cada persona; si falla, elige a mano. No puedes coger la pistola caída.';
      } else {
        weaponDesc = 'Dispara con la cámara AR (recarga 3 s). Si aciertas al asesino, gana el bando bueno; si matas a un inocente, mueres y sueltas la pistola.';
      }
      html += `<section class="card weapon-card">
        <div class="weapon-head">
          <span class="weapon-title">${me.role === 'murderer' ? '🔪 Tu arma: asesino' : '⭐ Tu arma: sheriff'}</span>
          <span class="cooldown" data-cd-text data-until="${me.cooldownUntil}" data-ready="✅ Listo">…</span>
        </div>
        <p class="muted small">${weaponDesc}</p>
        <button class="btn primary big" data-action="shoot-cam" type="button">📷 Abrir cámara AR para ${me.role === 'murderer' ? 'atacar' : 'disparar'}</button>
        <button class="btn ghost manual-btn" data-action="shoot-manual" type="button">🖐 ${me.role === 'murderer' ? 'Atacar' : 'Disparar'} en modo manual (sin cámara)</button>
      </section>`;
    }

    if (me.role === 'murderer') {
      html += `<section class="card powers-card">
        <h2 class="card-title">Poderes ofensivos <span class="count">1 uso por ronda</span></h2>
        <div class="power-list">
          ${powerButton(st, 'instinct', '👁️', 'Instinto asesino', 'Revela quién es el sheriff durante 10 s.')}
          ${powerButton(st, 'flame', '🔥', 'Cuchillo ardiente', 'Tu próximo ataque atraviesa el escudo del inocente.')}
          ${powerButton(st, 'frenzy', '⚡', 'Furia', 'Durante 8 s tus cuchillos recargan en 0,6 s.')}
        </div>
        <p class="muted small">Solo sirven para atacar: no te protegen de nada.</p>
      </section>`;
    }

    if (me.role === 'innocent') {
      html += shieldBlock(me);
    }

    return html;
  }

  function deadView(st, info) {
    const me = st.me;
    const gun = st.gun;
    if (me.role === 'sheriff' && gun.pending && gun.byNum === me.num) {
      return `<section class="card center pickup-card">
        <div class="dead-title">💀 Has muerto</div>
        <p class="muted">Eras <b>SHERIFF</b>. Tu pistola ha caído junto a tu cuerpo.</p>
        <div class="pickup-beacon" aria-hidden="true">🔫</div>
        <div class="alert-title">PISTOLA CAÍDA</div>
        <p>Mantén el móvil visible. Un <b>inocente</b> debe apuntar con la cámara AR a tu cuerpo para reconocerte y recoger la pistola dorada.</p>
        <div class="muted small">Jugador ${me.num}${me.name ? ' · ' + esc(me.name) : ''} · Pistola sin recoger</div>
      </section>`;
    }
    let extra = '';
    if (me.role === 'sheriff' && gun.dropped && gun.pickedUpByNum) {
      extra = `<div class="banner">⭐ Jugador ${gun.pickedUpByNum}${gun.pickedUpByName ? ' · ' + esc(gun.pickedUpByName) : ''} recogió tu pistola y ahora es sheriff.</div>`;
    }
    return `<section class="card center">
      <div class="dead-title">💀 Estás muerto</div>
      <p class="muted">Eras <b>${info.icon} ${info.name}</b>. Observa la partida: no puedes atacar ni usar la cámara.</p>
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

    <section class="card face-card ${me.hasFace ? 'done' : ''}">
      <div class="face-title">${me.hasFace ? '📸 Tu cara está registrada' : '📸 Registra tu cara para la próxima ronda'}</div>
      <p class="muted small">Tu huella facial se conserva mientras sigas en la sala.</p>
      <button class="btn ghost small manual-btn" data-action="face-reg" type="button">${me.hasFace ? '🔄 Actualizar mi cara' : '📸 Registrar mi cara'}</button>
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
      // Si el escudo caduca sin que nos ataquen, se muestra como agotado.
      if (rem <= 0 && S.room && S.room.me && S.room.me.shieldUntil === until && S.shieldExpiredShown !== until) {
        S.shieldExpiredShown = until;
        setTimeout(() => {
          if (S.room && S.room.me && S.room.me.shieldUntil === until) render();
        }, 0);
      }
    });

    document.querySelectorAll('[data-power-until]').forEach((el) => {
      const until = Number(el.dataset.powerUntil) || 0;
      const rem = Math.max(0, until - now);
      el.textContent = (rem / 1000).toFixed(1);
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
    closeFaceReg();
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
  // Carga diferida de librerías y modelos (todo servido desde la propia web)
  // =========================================================================

  function loadScript(src) {
    if (!scriptCache[src]) {
      scriptCache[src] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.async = true;
        s.onload = () => resolve();
        s.onerror = () => {
          delete scriptCache[src];
          try { s.remove(); } catch (e) { /* ignore */ }
          reject(new Error('No se pudo cargar ' + src));
        };
        document.head.appendChild(s);
      });
    }
    return scriptCache[src];
  }

  function getFaceModels(report) {
    const say = typeof report === 'function' ? report : () => {};
    if (!faceModelsPromise) {
      faceModelsPromise = (async () => {
        say('Cargando reconocimiento facial…');
        await loadScript('/vendor/face-api.js');
        const fa = window.faceapi;
        if (!fa) throw new Error('face-api no está disponible');
        await fa.nets.tinyFaceDetector.loadFromUri(MODEL_URLS.face);
        say('Cargando puntos de la cara…');
        await fa.nets.faceLandmark68Net.loadFromUri(MODEL_URLS.face);
        say('Cargando huella facial…');
        await fa.nets.faceRecognitionNet.loadFromUri(MODEL_URLS.face);
        return fa;
      })().catch((err) => {
        faceModelsPromise = null;
        throw err;
      });
    } else {
      say('Cargando reconocimiento facial…');
    }
    return faceModelsPromise;
  }

  function getArModels(report) {
    const say = typeof report === 'function' ? report : () => {};
    if (!arModelsPromise) {
      arModelsPromise = (async () => {
        say('Cargando motor de visión…');
        await loadScript('/vendor/tf.min.js');
        await loadScript('/vendor/coco-ssd.min.js');
        const faceP = getFaceModels(say);
        say('Cargando detector de cuerpos…');
        await window.tf.ready();
        if (!window.cocoSsd) throw new Error('coco-ssd no está disponible');
        const coco = await window.cocoSsd.load({
          base: 'lite_mobilenet_v2',
          modelUrl: MODEL_URLS.coco,
        });
        await faceP;
        return { coco };
      })().catch((err) => {
        arModelsPromise = null;
        throw err;
      });
    } else {
      say('Cargando visión AR…');
    }
    return arModelsPromise;
  }

  // =========================================================================
  // Registro facial (cámara frontal)
  // =========================================================================

  async function openFaceReg() {
    const st = S.room;
    if (!st) return;
    if (!['lobby', 'reveal', 'ended'].includes(st.phase)) {
      showToast('Solo puedes registrar tu cara en el lobby, durante la revelación o al terminar la ronda.', 'error');
      return;
    }
    if (faceReg.active) return;

    ensureAudio();
    faceReg.active = true;
    faceReg.ready = false;
    faceReg.busy = false;
    faceReg.stream = null;
    const token = ++faceReg.token;

    const modal = $('faceReg');
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('reg-open');
    $('regStatus').textContent = 'Cargando reconocimiento facial…';
    $('regCapture').disabled = true;
    const video = $('regVideo');
    video.srcObject = null;

    const camPromise = (navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
      ? navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'user' },
            width: { ideal: 640 },
            height: { ideal: 640 },
          },
        })
      : Promise.reject(new Error('Cámara no disponible'));

    const modelsPromise = getFaceModels((msg) => {
      if (faceReg.active && faceReg.token === token) $('regStatus').textContent = msg;
    });

    try {
      const [stream, fa] = await Promise.all([camPromise, modelsPromise]);
      if (!faceReg.active || faceReg.token !== token) {
        try { stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
        return;
      }
      faceReg.stream = stream;
      video.srcObject = stream;
      try { await video.play(); } catch (e) { /* ignore */ }
      if (!faceReg.active || faceReg.token !== token) return;
      faceReg.ready = true;
      faceReg.fa = fa;
      $('regStatus').textContent = 'Coloca tu cara en el centro y pulsa «Capturar mi cara».';
      $('regCapture').disabled = false;
    } catch (err) {
      if (!faceReg.active || faceReg.token !== token) return;
      console.warn('face registration error', err);
      $('regStatus').textContent = '⚠️ No se pudo abrir la cámara o cargar el reconocimiento facial. Necesitas HTTPS, permiso de cámara y conexión.';
      $('regCapture').disabled = true;
    }
  }

  function closeFaceReg() {
    faceReg.active = false;
    faceReg.ready = false;
    faceReg.busy = false;
    faceReg.token += 1;
    if (faceReg.stream) {
      try { faceReg.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
      faceReg.stream = null;
    }
    const video = $('regVideo');
    if (video) {
      try { video.pause(); } catch (e) { /* ignore */ }
      video.srcObject = null;
    }
    const modal = $('faceReg');
    if (modal) {
      modal.classList.add('hidden');
      modal.setAttribute('aria-hidden', 'true');
    }
    document.body.classList.remove('reg-open');
  }

  async function captureFace() {
    if (!faceReg.active || !faceReg.ready || faceReg.busy) return;
    const token = faceReg.token;
    faceReg.busy = true;
    $('regCapture').disabled = true;
    $('regStatus').textContent = 'Analizando tu cara…';

    const video = $('regVideo');
    const fa = faceReg.fa || window.faceapi;
    try {
      const opts = new fa.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.45 });
      const detections = await fa.detectAllFaces(video, opts).withFaceLandmarks().withFaceDescriptors();
      if (!faceReg.active || faceReg.token !== token) return;

      if (!detections || detections.length === 0) {
        $('regStatus').textContent = 'No se detecta la cara. Acércate, mira de frente y busca buena luz.';
        faceReg.busy = false;
        $('regCapture').disabled = false;
        return;
      }
      if (detections.length > 1) {
        $('regStatus').textContent = 'Hay más de una cara en la imagen. Registra solo la tuya.';
        faceReg.busy = false;
        $('regCapture').disabled = false;
        return;
      }

      const descriptor = Array.from(detections[0].descriptor, (v) => Math.round(v * 1e6) / 1e6);
      emitAck('registerFace', { descriptor }, (res) => {
        if (!faceReg.active || faceReg.token !== token) return;
        if (res && res.ok) {
          showToast('📸 Cara registrada. La cámara AR ya puede reconocerte.', 'info');
          closeFaceReg();
        } else {
          $('regStatus').textContent = '⚠️ ' + ((res && res.message) || 'No se pudo guardar tu cara.');
          faceReg.busy = false;
          $('regCapture').disabled = false;
        }
      });
    } catch (err) {
      console.warn('face capture error', err);
      if (faceReg.active && faceReg.token === token) {
        $('regStatus').textContent = '⚠️ Error al analizar la cara. Inténtalo de nuevo.';
        faceReg.busy = false;
        $('regCapture').disabled = false;
      }
    }
  }

  // =========================================================================
  // Motor AR: geometría, huellas y seguimiento de cuerpos
  // =========================================================================

  function clamp01(v) { return Math.min(1, Math.max(0, v)); }
  function lerp(a, b, k) { return a + (b - a) * k; }

  function boxIou(a, b) {
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    const x2 = Math.min(a.x + a.w, b.x + b.w);
    const y2 = Math.min(a.y + a.h, b.y + b.h);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    if (inter <= 0) return 0;
    const union = a.w * a.h + b.w * b.h - inter;
    return union > 0 ? inter / union : 0;
  }

  function boxCenter(b) {
    return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  }

  function trackBox(t, nowP) {
    const dur = t.dur || 0;
    const k = dur > 0 ? clamp01((nowP - t.t0) / dur) : 1;
    const e = 1 - Math.pow(1 - k, 3);
    return {
      x: lerp(t.from.x, t.to.x, e),
      y: lerp(t.from.y, t.to.y, e),
      w: lerp(t.from.w, t.to.w, e),
      h: lerp(t.from.h, t.to.h, e),
    };
  }

  function isFreshTrack(t, nowP) {
    return t.misses <= 1 && (nowP - t.lastSeen) < 2800;
  }

  function lockDistance(box) {
    const c = boxCenter(box);
    return Math.hypot(c.x - 0.5, (c.y - 0.42) * 0.8);
  }

  function faceDistance(a, b) {
    let sum = 0;
    for (let i = 0; i < FACE_SIZE; i++) {
      const d = a[i] - b[i];
      sum += d * d;
    }
    return Math.sqrt(sum);
  }

  function matchFace(desc, gallery) {
    if (!desc || !gallery || !gallery.length) return null;
    let best = null;
    let second = Infinity;
    for (const g of gallery) {
      if (!g.descriptor || g.descriptor.length !== FACE_SIZE) continue;
      const dist = faceDistance(desc, g.descriptor);
      if (!best || dist < best.dist) {
        second = best ? best.dist : Infinity;
        best = { num: g.num, name: g.name, dist };
      } else if (dist < second) {
        second = dist;
      }
    }
    if (!best || best.dist > FACE_MAX) return null;
    const margin = second - best.dist;
    const strong = best.dist <= 0.46 || (best.dist <= FACE_STRONG && margin >= 0.05);
    return { num: best.num, name: best.name, dist: best.dist, strong };
  }

  function buildGallery(cam) {
    const st = S.room;
    if (!st) return [];
    return st.players
      .filter((p) => Array.isArray(p.faceDescriptor) && p.faceDescriptor.length === FACE_SIZE)
      .filter((p) => (cam.mode === 'pickup' ? true : (p.alive && p.num !== st.me.num)))
      .map((p) => ({ num: p.num, name: p.name || '', descriptor: p.faceDescriptor }));
  }

  function applyFaceMatch(cam, track, descriptor) {
    if (!descriptor) return; // sin cara visible: conservamos la identidad anterior
    const m = matchFace(descriptor, cam.gallery);
    if (m) {
      if (m.strong) {
        track.num = m.num;
        track.conf = m.dist;
        track.candNum = null;
        track.candCount = 0;
        track.mismatch = 0;
      } else if (track.num === m.num) {
        track.mismatch = 0;
        track.candNum = null;
        track.candCount = 0;
      } else if (track.candNum === m.num) {
        track.candCount += 1;
        if (track.candCount >= 2) {
          track.num = m.num;
          track.conf = m.dist;
          track.candNum = null;
          track.candCount = 0;
          track.mismatch = 0;
        }
      } else {
        track.candNum = m.num;
        track.candCount = 1;
        track.mismatch = 0;
      }
    } else {
      // Hay una cara visible pero no coincide con nadie registrado.
      track.mismatch += 1;
      track.candNum = null;
      track.candCount = 0;
      if (track.mismatch >= 2) track.num = null;
    }
  }

  function sanitizeTracks(cam) {
    const st = S.room;
    if (!st) return;
    for (const t of cam.tracks) {
      if (t.num == null) continue;
      const p = st.players.find((pl) => pl.num === t.num);
      let ok = !!p;
      if (cam.mode === 'shoot') ok = ok && p.alive && p.num !== st.me.num;
      if (!ok) {
        t.num = null;
        t.name = '';
        t.candNum = null;
        t.candCount = 0;
      } else {
        t.name = p.name || '';
      }
    }
  }

  function updateTracks(cam, persons, nowP) {
    const oldTracks = cam.tracks;
    for (const t of oldTracks) t.matched = false;
    const usedIds = new Set();
    const created = [];

    for (const person of persons) {
      const box = person.box;
      let best = null;
      let bestScore = -Infinity;
      for (const t of oldTracks) {
        if (t.matched) continue;
        const iou = boxIou(box, t.to);
        const c1 = boxCenter(box);
        const c2 = boxCenter(t.to);
        const cd = Math.hypot(c1.x - c2.x, c1.y - c2.y);
        if (iou >= 0.12 || cd <= 0.22) {
          const score = iou - cd * 0.25;
          if (score > bestScore) {
            bestScore = score;
            best = t;
          }
        }
      }
      if (best) {
        best.matched = true;
        usedIds.add(best.id);
        const prev = trackBox(best, nowP);
        best.from = { x: prev.x, y: prev.y, w: prev.w, h: prev.h };
        best.to = box;
        best.t0 = nowP;
        best.dur = 380;
        best.misses = 0;
        best.lastSeen = nowP;
        best.score = person.score;
        applyFaceMatch(cam, best, person.descriptor);
      } else {
        const t = {
          id: cam.nextTrackId++,
          from: { x: box.x, y: box.y, w: box.w, h: box.h },
          to: { x: box.x, y: box.y, w: box.w, h: box.h },
          t0: nowP,
          dur: 0,
          misses: 0,
          lastSeen: nowP,
          score: person.score,
          matched: true,
          num: null,
          name: '',
          conf: 0,
          candNum: null,
          candCount: 0,
          mismatch: 0,
        };
        applyFaceMatch(cam, t, person.descriptor);
        created.push(t);
      }
    }

    const nextTracks = [];
    for (const t of oldTracks) {
      if (!t.matched) t.misses += 1;
      if (t.matched || t.misses <= 2) nextTracks.push(t);
    }
    for (const t of created) nextTracks.push(t);
    cam.tracks = nextTracks;
    sanitizeTracks(cam);
  }

  function lockFeedback() {
    ensureAudio();
    beep(980, 0.05, 'sine', 0.06, 0);
    beep(1320, 0.07, 'sine', 0.05, 0.055);
    vibrate(28);
  }

  function updateAutoTarget(cam) {
    const st = S.room;
    if (!st || !st.me.alive) {
      cam.target = null;
      return;
    }
    const nowP = performance.now();
    const fresh = cam.tracks.filter((t) => isFreshTrack(t, nowP));

    if (cam.mode === 'shoot') {
      if (cam.target && cam.target.source === 'manual') {
        const p = st.players.find((pl) => pl.num === cam.target.num);
        if (!p || !p.alive || p.num === st.me.num) {
          cam.target = null;
        } else {
          const tr = fresh.find((t) => t.num === cam.target.num);
          cam.target.trackId = tr ? tr.id : null;
        }
        return;
      }
      const candidates = fresh.filter((t) => {
        if (t.num == null || t.num === st.me.num) return false;
        const p = st.players.find((pl) => pl.num === t.num);
        return !!(p && p.alive);
      });
      if (!candidates.length) {
        cam.target = null;
        cam.lastAutoNum = null;
        return;
      }
      candidates.sort((a, b) => lockDistance(trackBox(a, nowP)) - lockDistance(trackBox(b, nowP)));
      const best = candidates[0];
      if (!cam.target || cam.target.source !== 'face' || cam.target.num !== best.num || cam.target.trackId !== best.id) {
        cam.target = { num: best.num, source: 'face', trackId: best.id };
        if (cam.lastAutoNum !== best.num) {
          cam.lastAutoNum = best.num;
          lockFeedback();
        }
      }
      return;
    }

    // Modo recogida: solo se fija si reconoce al sheriff caído.
    const gun = st.gun;
    if (!gun.pending) {
      cam.target = null;
      cam.lastAutoNum = null;
      return;
    }
    const tr = fresh.find((t) => t.num === gun.byNum);
    if (tr) {
      if (!cam.target || cam.target.trackId !== tr.id || cam.target.num !== gun.byNum) {
        cam.target = { num: gun.byNum, source: 'face', trackId: tr.id };
        if (cam.lastAutoNum !== gun.byNum) {
          cam.lastAutoNum = gun.byNum;
          lockFeedback();
        }
      }
    } else {
      cam.target = null;
      cam.lastAutoNum = null;
    }
  }

  // =========================================================================
  // Cámara AR
  // =========================================================================

  function clearArCanvas() {
    const c = $('arCanvas');
    if (!c) return;
    try {
      const ctx = c.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, c.width, c.height);
    } catch (e) { /* ignore */ }
  }

  function arBadge(mode, me) {
    const badge = $('camBadge');
    if (mode === 'shoot') {
      const info = ROLE[me.role] || ROLE.innocent;
      badge.textContent = `${info.icon} ${info.name} · J${me.num}`;
      badge.className = `chip chip-dark ${info.cls}`;
    } else {
      badge.textContent = `😇 INOCENTE · J${me.num}`;
      badge.className = 'chip chip-dark innocent';
    }
  }

  async function openCamera(mode, opts = {}) {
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
    cam.manualMode = !!opts.manual;
    S.camera = cam;

    arBadge(mode, me);
    $('camHint').textContent = '';
    $('camTarget').classList.add('hidden');
    const idle = $('camIdle');
    idle.classList.remove('hidden', 'error');
    $('camIdleText').textContent = 'Iniciando cámara…';
    $('camFallbackBtn').classList.add('hidden');
    $('camChips').innerHTML = '';
    cam.chipSig = '';
    const overlay = $('camera');
    overlay.classList.remove('hidden');
    overlay.classList.toggle('manual', cam.manualMode);
    overlay.setAttribute('aria-hidden', 'false');
    $('camManual').classList.toggle('hidden', cam.manualMode);
    document.body.classList.add('cam-open');
    clearArCanvas();

    if (cam.manualMode) {
      enterManualMode(cam, true);
      return;
    }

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
      if (S.camera !== cam || !cam.active || cam.manualMode) {
        try { stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
        return;
      }
      cam.stream = stream;
      const v = $('camVideo');
      v.srcObject = stream;
      try { await v.play(); } catch (e) { /* ignore */ }
      if (S.camera !== cam || !cam.active || cam.manualMode) return;
    } catch (err) {
      console.warn('camera error', err);
      if (S.camera !== cam) return;
      cam.error = 'No se pudo abrir la cámara. Da permiso de cámara y usa HTTPS.'
        + (err && err.name ? ` (${err.name})` : '');
      tickCameraUI();
      return;
    }

    try {
      cam.status = 'Cargando visión AR…';
      tickCameraUI();
      const models = await getArModels((msg) => {
        if (S.camera !== cam || cam.manualMode) return;
        cam.status = msg;
        tickCameraUI();
      });
      if (S.camera !== cam || !cam.active || cam.manualMode) return;
      cam.coco = models.coco;
      cam.modelsReady = true;
      cam.status = '';
      cam.error = '';
      startArLoop(cam);
      tickCameraUI();
    } catch (err) {
      console.warn('AR models error', err);
      if (S.camera !== cam || !cam.active || cam.manualMode) return;
      cam.error = 'No se pudo cargar el reconocimiento AR. Revisa tu conexión o usa el modo manual.';
      tickCameraUI();
    }
  }

  function stopArLoops(cam) {
    if (cam.loopTimer) {
      clearTimeout(cam.loopTimer);
      cam.loopTimer = null;
    }
    if (cam.drawRaf) {
      cancelAnimationFrame(cam.drawRaf);
      cam.drawRaf = null;
    }
  }

  function enterManualMode(cam, initial) {
    if (!cam || !cam.active) return;
    if (cam.busy) return;
    if (cam.manualMode && !initial) return;

    const wasManual = cam.manualMode;
    cam.manualMode = true;
    stopArLoops(cam);
    if (cam.stream) {
      try { cam.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
      cam.stream = null;
    }
    const v = $('camVideo');
    if (v) {
      try { v.pause(); } catch (e) { /* ignore */ }
      v.srcObject = null;
    }
    const overlay = $('camera');
    if (overlay) overlay.classList.add('manual');
    $('camManual').classList.add('hidden');
    cam.tracks = [];
    cam.error = '';
    cam.status = '';
    cam.busy = false;
    cam.lastAutoNum = null;
    clearArCanvas();

    const st = S.room;
    if (st && cam.mode === 'pickup' && st.gun.pending) {
      cam.target = { num: st.gun.byNum, source: 'manual', trackId: null };
    } else if (!wasManual) {
      cam.target = null;
    }
    tickCameraUI();
  }

  function stopCamera() {
    const cam = S.camera;
    if (cam) {
      cam.active = false;
      stopArLoops(cam);
      if (cam.stream) {
        try { cam.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
        cam.stream = null;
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
      overlay.classList.remove('manual');
      overlay.setAttribute('aria-hidden', 'true');
    }
    document.body.classList.remove('cam-open');
    clearArCanvas();
  }

  function startArLoop(cam) {
    if (S.camera !== cam || !cam.active || cam.manualMode) return;
    cam.drawRaf = requestAnimationFrame(() => arDrawFrame(cam));
    arDetectLoop(cam);
  }

  async function arDetectLoop(cam) {
    if (S.camera !== cam || !cam.active || cam.manualMode) return;
    const v = $('camVideo');
    if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) {
      cam.loopTimer = setTimeout(() => arDetectLoop(cam), 120);
      return;
    }
    const t0 = performance.now();
    try {
      await arAnalyzeFrame(cam, v, t0);
    } catch (err) {
      console.warn('AR analyze error', err);
    }
    if (S.camera !== cam || !cam.active || cam.manualMode) return;
    const elapsed = performance.now() - t0;
    const wait = Math.max(80, 220 - elapsed);
    cam.loopTimer = setTimeout(() => arDetectLoop(cam), wait);
  }

  async function arAnalyzeFrame(cam, video, nowP) {
    const fa = window.faceapi;
    if (!cam.coco || !fa) return;

    if (!workCanvas) {
      workCanvas = document.createElement('canvas');
      workCtx = workCanvas.getContext('2d', { willReadFrequently: true });
    }
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;

    const maxDim = 512;
    const scale = Math.min(1, maxDim / Math.max(vw, vh));
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    if (workCanvas.width !== w || workCanvas.height !== h) {
      workCanvas.width = w;
      workCanvas.height = h;
    }
    workCtx.drawImage(video, 0, 0, w, h);
    cam.sourceW = w;
    cam.sourceH = h;

    cam.gallery = buildGallery(cam);

    // 1) Detección de cuerpos (COCO-SSD) sobre el fotograma reducido.
    const predictions = await cam.coco.detect(workCanvas, 12, 0.45);
    const persons = predictions
      .filter((p) => p.class === 'person' && p.score >= 0.45)
      .map((p) => ({
        score: p.score,
        box: {
          x: clamp01(p.bbox[0] / w),
          y: clamp01(p.bbox[1] / h),
          w: clamp01(p.bbox[2] / w),
          h: clamp01(p.bbox[3] / h),
        },
      }));

    // 2) Detección de caras + huella facial (face-api) si hay caras registradas.
    let faces = [];
    if (cam.gallery.length > 0) {
      try {
        const opts = new fa.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.45 });
        faces = await fa.detectAllFaces(workCanvas, opts).withFaceLandmarks().withFaceDescriptors();
      } catch (err) {
        faces = [];
      }
    }

    // 3) Asociar cada cara con el cuerpo que la contiene (parte superior de la caja).
    const usedFaces = new Set();
    for (const person of persons) {
      const b = person.box;
      let bestIdx = -1;
      let bestDist = Infinity;
      faces.forEach((f, i) => {
        if (usedFaces.has(i)) return;
        const fb = f.detection.box;
        const cx = (fb.x + fb.width / 2) / w;
        const cy = (fb.y + fb.height / 2) / h;
        const inX = cx >= b.x - b.w * 0.18 && cx <= b.x + b.w * 1.18;
        const inY = cy >= b.y - b.h * 0.3 && cy <= b.y + b.h * 0.72;
        if (!inX || !inY) return;
        const d = Math.hypot(cx - (b.x + b.w / 2), cy - (b.y + b.h * 0.25));
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      });
      if (bestIdx >= 0) {
        usedFaces.add(bestIdx);
        person.descriptor = faces[bestIdx].descriptor;
      }
    }

    updateTracks(cam, persons, performance.now());
    updateAutoTarget(cam);
  }

  const AR_COLORS = {
    cyan: '#38c9ff',
    red: '#ff3b5c',
    gold: '#ffc93c',
    orange: '#ff9f43',
    white: 'rgba(255,255,255,0.86)',
  };

  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  function drawArCorners(ctx, x, y, w, h, color, opts) {
    const o = opts || {};
    const len = Math.min(o.len || 28, w * 0.3, h * 0.3);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = o.lineWidth || 3.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = color;
    ctx.shadowBlur = o.glow == null ? 10 : o.glow;
    ctx.beginPath();
    ctx.moveTo(x, y + len); ctx.lineTo(x, y); ctx.lineTo(x + len, y);
    ctx.moveTo(x + w - len, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + len);
    ctx.moveTo(x + w, y + h - len); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w - len, y + h);
    ctx.moveTo(x + len, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + h - len);
    ctx.stroke();
    if (o.frame) {
      ctx.shadowBlur = 0;
      ctx.globalAlpha = 0.32;
      ctx.lineWidth = 1.6;
      ctx.strokeRect(x, y, w, h);
    }
    ctx.restore();
  }

  function drawArTag(ctx, screenW, text, x, y, bg, fg) {
    ctx.save();
    ctx.font = '800 13px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    const padX = 9;
    const h = 27;
    const tw = Math.max(36, ctx.measureText(text).width);
    const w = Math.min(screenW - 12, tw + padX * 2);
    const tx = Math.min(Math.max(6, x), Math.max(6, screenW - w - 6));
    // Los botones superiores y la pista ocupan la franja alta: la etiqueta
    // nunca se dibuja por encima de ellos.
    const ty = Math.max(104, y);
    roundRectPath(ctx, tx, ty, w, h, 9);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = fg;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, tx + padX, ty + h / 2 + 0.6, w - padX * 2);
    ctx.restore();
  }

  function trackRank(cam, t) {
    const tr = cam.target;
    if (tr && (tr.trackId === t.id || (tr.source === 'manual' && tr.num != null && tr.num === t.num))) return 3;
    if (t.num != null) return 2;
    return 1;
  }

  function arDrawScene(cam) {
    const canvas = $('arCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const cw = canvas.clientWidth || window.innerWidth;
    const ch = canvas.clientHeight || window.innerHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.max(1, Math.round(cw * dpr));
    const ph = Math.max(1, Math.round(ch * dpr));
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    if (!cam.modelsReady || cam.manualMode || !cam.tracks.length || !cam.sourceW || !cam.sourceH) return;

    const st = S.room;
    const nowP = performance.now();
    const scale = Math.max(cw / cam.sourceW, ch / cam.sourceH);
    const offX = (cw - cam.sourceW * scale) / 2;
    const offY = (ch - cam.sourceH * scale) / 2;
    const toScreen = (b) => ({
      x: offX + b.x * cam.sourceW * scale,
      y: offY + b.y * cam.sourceH * scale,
      w: b.w * cam.sourceW * scale,
      h: b.h * cam.sourceH * scale,
    });

    const items = cam.tracks
      .map((t) => ({ t, box: trackBox(t, nowP) }))
      .sort((a, b) => trackRank(cam, a.t) - trackRank(cam, b.t));

    const gun = st ? st.gun : null;
    for (const { t, box } of items) {
      const s = toScreen(box);
      if (s.w < 8 || s.h < 8) continue;
      const sx = s.x;
      const sy = s.y;
      const sw = s.w;
      const sh = s.h;
      const cx = sx + sw / 2;
      const stale = t.misses > 0;
      ctx.globalAlpha = stale ? 0.6 : 1;

      const isPickupGold = cam.mode === 'pickup' && gun && gun.pending && t.num != null && t.num === gun.byNum;
      const autoLocked = !!(cam.target && cam.target.source === 'face' && cam.target.trackId === t.id && cam.target.num === t.num);
      const manualPicked = !!(cam.target && cam.target.source === 'manual' && t.num != null && cam.target.num === t.num);
      const who = t.num != null ? `Jugador ${t.num}${t.name ? ' · ' + t.name : ''}` : '';

      if (isPickupGold) {
        drawArCorners(ctx, sx, sy, sw, sh, AR_COLORS.gold, { glow: 24, lineWidth: 4, frame: true, len: 34 });
        // Pistola dorada flotando encima del cuerpo.
        const bob = Math.sin(nowP / 320) * 5;
        const gy = Math.max(70, sy - 8 + bob);
        ctx.save();
        ctx.font = '46px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        ctx.shadowColor = 'rgba(255,201,60,0.95)';
        ctx.shadowBlur = 24;
        ctx.fillText('🔫', cx, gy);
        ctx.restore();
        drawArTag(
          ctx, cw, `🔫 Pistola caída · J${t.num}${t.name ? ' · ' + t.name : ''}`,
          cx - 90, gy - 62, 'rgba(48,32,4,0.94)', '#ffe08a'
        );
        ctx.globalAlpha = 1;
        continue;
      }

      if (autoLocked) {
        drawArCorners(ctx, sx, sy, sw, sh, AR_COLORS.red, { glow: 22, lineWidth: 4.2, frame: true, len: 34 });
        // Línea de escaneo animada dentro del cuerpo fijado.
        ctx.save();
        ctx.beginPath();
        ctx.rect(sx + 3, sy + 3, Math.max(1, sw - 6), Math.max(1, sh - 6));
        ctx.clip();
        const scanY = sy + 8 + ((nowP / 1400) % 1) * Math.max(1, sh - 16);
        ctx.fillStyle = 'rgba(255,59,92,0.16)';
        ctx.fillRect(sx, scanY - 9, sw, 18);
        ctx.strokeStyle = 'rgba(255,150,168,0.95)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(sx + 4, scanY);
        ctx.lineTo(sx + sw - 4, scanY);
        ctx.stroke();
        ctx.restore();
        drawArTag(ctx, cw, `🎯 ${who}`, sx, sy - 34, 'rgba(255,45,85,0.94)', '#ffffff');
      } else if (manualPicked) {
        drawArCorners(ctx, sx, sy, sw, sh, AR_COLORS.orange, { glow: 18, lineWidth: 4, frame: true, len: 32 });
        drawArTag(ctx, cw, `🎯 ${who}`, sx, sy - 34, 'rgba(120,62,8,0.94)', '#ffe4bd');
      } else if (t.num != null) {
        drawArCorners(ctx, sx, sy, sw, sh, AR_COLORS.cyan, { glow: 9, lineWidth: 3.4, len: 28 });
        drawArTag(ctx, cw, who, sx, sy - 34, 'rgba(8,26,38,0.9)', '#c8f1ff');
      } else {
        drawArCorners(ctx, sx, sy, sw, sh, AR_COLORS.white, { glow: 5, lineWidth: 2.8, len: 24 });
        drawArTag(ctx, cw, '❓ Sin identificar', sx, sy - 34, 'rgba(20,16,34,0.9)', '#f4f0ff');
      }
      ctx.globalAlpha = 1;
    }
  }

  function arDrawFrame(cam) {
    if (S.camera !== cam || !cam.active || cam.manualMode) return;
    try { arDrawScene(cam); } catch (err) { /* frame error: se ignora */ }
    cam.drawRaf = requestAnimationFrame(() => arDrawFrame(cam));
  }

  // =========================================================================
  // Panel de la cámara AR y acciones de ataque/recogida
  // =========================================================================

  function getFreshTracks(cam, nowP) {
    return cam.tracks.filter((t) => isFreshTrack(t, nowP));
  }

  function hasCloseBody(cam, nowP) {
    return getFreshTracks(cam, nowP).some((t) => trackBox(t, nowP).h >= MELEE_CLOSE_H);
  }

  function canFireNow(cam, kind) {
    const st = S.room;
    if (!cam.active || cam.busy || !st || st.phase !== 'playing') return false;
    const me = st.me;
    if (!me || !me.alive) return false;
    const now = serverNow();
    const nowP = performance.now();
    const fresh = getFreshTracks(cam, nowP);

    if (cam.mode === 'shoot') {
      if (!(me.role === 'murderer' || me.role === 'sheriff')) return false;
      if (now < me.cooldownUntil) return false;
      if (!cam.target) return false;
      const p = st.players.find((pl) => pl.num === cam.target.num);
      if (!p || !p.alive || p.num === me.num) return false;
      if (!cam.manualMode && fresh.length === 0) return false;
      if (kind === 'melee') {
        if (me.role !== 'murderer') return false;
        if (cam.manualMode) return true; // el jugador decide si está cerca
        return hasCloseBody(cam, nowP);
      }
      return true;
    }

    // Recogida de pistola.
    if (me.role !== 'innocent' || !st.gun.pending) return false;
    if (!cam.target || cam.target.num !== st.gun.byNum) return false;
    if (cam.manualMode) return true;
    return fresh.some((t) => t.num === st.gun.byNum);
  }

  function renderCamChips(cam, st) {
    const wrap = $('camChips');
    if (!wrap) return;
    if (cam.mode !== 'shoot') {
      if (cam.chipSig !== 'off') {
        cam.chipSig = 'off';
        wrap.innerHTML = '';
        wrap.classList.add('hidden');
      }
      return;
    }
    const list = st && st.me
      ? st.players.filter((p) => p.alive && p.num !== st.me.num).sort((a, b) => a.num - b.num)
      : [];
    const selected = cam.target ? cam.target.num : 0;
    const sig = list.map((p) => `${p.num}:${p.name}:${p.hasFace ? 1 : 0}`).join('|') + '#' + selected;
    if (cam.chipSig === sig) return;
    cam.chipSig = sig;
    wrap.classList.remove('hidden');
    if (!list.length) {
      wrap.innerHTML = '<span class="muted small">No quedan otros jugadores vivos.</span>';
      return;
    }
    wrap.innerHTML = list.map((p) => `
      <button type="button" class="cam-chip ${p.num === selected ? 'selected' : ''}" data-action="cam-target" data-num="${p.num}">
        <span class="num-badge num-${p.num}">${p.num}</span>
        <span class="cam-chip-name">${esc(p.name || 'Jugador ' + p.num)}</span>
      </button>`).join('');
  }

  function tickCameraUI() {
    const cam = S.camera;
    if (!cam.active) return;
    const nowP = performance.now();
    const now = serverNow();
    const st = S.room;
    const me = st ? st.me : null;

    const idleEl = $('camIdle');
    const targetEl = $('camTarget');
    const fallbackBtn = $('camFallbackBtn');
    const defaultHint = cam.mode === 'shoot'
      ? (cam.manualMode ? 'Modo manual: elige a quién atacar' : 'Apunta a la persona y comprueba su nombre')
      : (cam.manualMode ? 'Modo manual: recoge la pistola si estás junto al cuerpo' : 'Apunta al cuerpo del sheriff caído');
    $('camHint').textContent = (cam.hint && cam.hintUntil > nowP) ? cam.hint : defaultHint;

    // Esperando cámara/modelos o con error: mostramos estado y salida manual.
    if (!cam.manualMode && (!cam.modelsReady || cam.error)) {
      targetEl.classList.add('hidden');
      idleEl.classList.remove('hidden');
      idleEl.classList.toggle('error', !!cam.error);
      $('camIdleText').textContent = cam.error ? '⚠️ ' + cam.error : (cam.status || 'Iniciando cámara…');
      fallbackBtn.classList.remove('hidden');
      return;
    }

    idleEl.classList.add('hidden');
    targetEl.classList.remove('hidden');

    // En modo manual la recogida siempre apunta al sheriff caído.
    if (cam.manualMode && cam.mode === 'pickup' && st && st.gun.pending
      && (!cam.target || cam.target.num !== st.gun.byNum)) {
      cam.target = { num: st.gun.byNum, source: 'manual', trackId: null };
    }

    // Validar objetivo frente al estado actual.
    if (cam.target && st) {
      if (cam.mode === 'shoot') {
        const p = st.players.find((pl) => pl.num === cam.target.num);
        if (!p || !p.alive || p.num === st.me.num) cam.target = null;
      } else if (!st.gun.pending || cam.target.num !== st.gun.byNum) {
        cam.target = null;
      }
    }
    renderCamChips(cam, st);

    const fireBtn = $('fireBtn');
    const meleeBtn = $('meleeBtn');
    const labelEl = $('camTargetLabel');
    const nameEl = $('camTargetName');
    const subEl = $('camTargetSub');

    const p = cam.target && st ? st.players.find((pl) => pl.num === cam.target.num) : null;
    const targetName = p ? `Jugador ${p.num}${p.name ? ' · ' + p.name : ''}` : '';
    const fresh = getFreshTracks(cam, nowP);
    const hasBody = fresh.length > 0;

    let targetLabel = '';
    let targetTitle = '—';
    let sub = '';
    let primaryText = 'ATACAR';
    let primaryOk = false;
    let meleeVisible = false;
    let meleeText = '🗡️ MELEE (cerca)';
    let meleeOk = false;
    let reloading = false;

    if (cam.mode === 'shoot') {
      meleeVisible = !!(me && me.role === 'murderer' && st && st.phase === 'playing' && me.alive);
      primaryText = me && me.role === 'sheriff' ? '🔫 DISPARAR' : '🔪 LANZAR CUCHILLO';
      const cdRem = Math.max(0, (me ? me.cooldownUntil : 0) - now);
      reloading = !!(me && me.role === 'murderer' && cdRem > 0);
      const targetOk = !!(p && cam.target);

      if (targetOk) {
        if (cam.manualMode) targetLabel = 'Objetivo elegido';
        else if (cam.target.source === 'face') targetLabel = 'Objetivo fijado';
        else targetLabel = 'Elegido a mano';
        targetTitle = targetName;
      } else {
        targetLabel = 'Elige objetivo';
        targetTitle = cam.manualMode ? 'Modo manual' : (hasBody ? '¿Quién es?' : 'Sin objetivo');
      }

      if (!st || st.phase !== 'playing' || !me || !me.alive) {
        sub = 'La ronda ya terminó';
      } else if (!cam.target) {
        if (cam.manualMode) sub = 'Toca abajo el jugador al que quieres atacar.';
        else if (!hasBody) sub = 'Apunta la cámara a una persona.';
        else sub = 'Cara no reconocida: elige el jugador abajo.';
      } else if (!p) {
        sub = 'Jugador no encontrado';
      } else if (cdRem > 0) {
        sub = `Recargando… ${(cdRem / 1000).toFixed(1)} s`;
      } else if (!cam.manualMode && !hasBody) {
        sub = 'Mantén a la persona dentro de la cámara.';
      } else {
        let base = cam.target.source === 'face' ? 'Reconocido por la cámara' : 'Elegido a mano';
        if (me.role === 'murderer' && me.powers && me.powers.frenzy && me.powers.frenzy.activeUntil > now) {
          base = '⚡ FURIA activa · ' + base;
        }
        if (me.role === 'murderer' && me.powers && me.powers.flame && me.powers.flame.armed) {
          base = '🔥 Cuchillo ardiente listo · ' + base;
        }
        sub = base;
      }

      primaryOk = canFireNow(cam, 'primary');
      meleeOk = canFireNow(cam, 'melee');
      if (meleeVisible) {
        if (cdRem > 0) meleeText = '🗡️ MELEE (recargando)';
        else if (!cam.target) meleeText = '🗡️ MELEE (elige objetivo)';
        else if (meleeOk) meleeText = '🗡️ MELEE (cerca)';
        else if (!cam.manualMode && !hasCloseBody(cam, nowP)) meleeText = '🗡️ MELEE (acércate más)';
        else meleeText = '🗡️ MELEE (cerca)';
      }
    } else {
      // Recogida de pistola caída.
      primaryText = 'RECOGER PISTOLA';
      const gun = st ? st.gun : null;
      const dead = gun && gun.byNum && st ? st.players.find((pl) => pl.num === gun.byNum) : null;
      const targetOk = !!(gun && gun.pending && cam.target && cam.target.num === gun.byNum);

      if (targetOk) {
        targetLabel = cam.manualMode ? 'Recogida manual' : 'Pistola caída detectada';
        targetTitle = targetName;
      } else {
        targetLabel = 'Pistola caída';
        targetTitle = dead ? `Jugador ${dead.num}${dead.name ? ' · ' + dead.name : ''}` : 'Sheriff caído';
      }

      if (!st || st.phase !== 'playing' || !me || !me.alive) {
        sub = 'La ronda ya terminó';
      } else if (!gun || !gun.pending) {
        sub = 'La pistola ya fue recogida';
      } else if (me.role !== 'innocent') {
        sub = 'Solo los inocentes pueden recogerla';
      } else if (cam.manualMode) {
        sub = 'Pulsa RECOGER PISTOLA solo si estás junto al cuerpo del sheriff caído.';
      } else if (targetOk) {
        sub = 'Cuerpo reconocido: pulsa para cogerla y ser sheriff.';
      } else if (dead) {
        sub = `Apunta al cuerpo de Jugador ${dead.num}${dead.name ? ' · ' + dead.name : ''}. Si no lo reconoce, pulsa 🖐 Manual.`;
      } else {
        sub = 'Apunta al cuerpo del sheriff caído.';
      }

      primaryOk = canFireNow(cam, 'primary');
    }

    labelEl.textContent = targetLabel;
    nameEl.textContent = targetTitle;
    subEl.textContent = sub;

    fireBtn.textContent = cam.busy ? '…' : primaryText;
    fireBtn.disabled = cam.busy || !primaryOk;
    fireBtn.classList.toggle('reloading', reloading);

    meleeBtn.classList.toggle('hidden', !meleeVisible);
    meleeBtn.textContent = cam.busy ? '…' : meleeText;
    meleeBtn.disabled = cam.busy || !meleeOk;
  }

  function selectManualTarget(num) {
    const cam = S.camera;
    const st = S.room;
    if (!cam.active || cam.busy || cam.mode !== 'shoot' || !st) return;
    const p = st.players.find((pl) => pl.num === num);
    if (!p || !p.alive || p.num === st.me.num) return;
    const nowP = performance.now();
    const tr = cam.tracks.find((t) => t.num === num && isFreshTrack(t, nowP));
    cam.target = { num, source: 'manual', trackId: tr ? tr.id : null };
    ensureAudio();
    beep(900, 0.04, 'sine', 0.05, 0);
    vibrate(15);
    tickCameraUI();
  }

  function handleFire(kind) {
    const cam = S.camera;
    const st = S.room;
    if (!cam.active || cam.busy || !st) return;
    const me = st.me;
    if (!me || !me.alive) return;
    if (!canFireNow(cam, kind)) {
      tickCameraUI();
      return;
    }
    ensureAudio();
    const target = cam.target;

    if (cam.mode === 'pickup') {
      cam.busy = true;
      tickCameraUI();
      emitAck('pickupGun', { targetNum: target.num }, (res) => {
        if (S.camera !== cam) return;
        cam.busy = false;
        if (res && res.ok) {
          stopCamera();
        } else {
          showToast((res && res.message) || 'No se pudo recoger la pistola.', 'error');
          tickCameraUI();
        }
      });
      return;
    }

    const isMelee = kind === 'melee' && me.role === 'murderer';
    let payload;
    if (me.role === 'murderer') {
      payload = isMelee
        ? { targetNum: target.num, attack: 'melee', close: true }
        : { targetNum: target.num, attack: 'throw' };
    } else {
      payload = { targetNum: target.num };
    }

    cam.busy = true;
    tickCameraUI();
    emitAck('attack', payload, (res) => {
      if (S.camera !== cam) return;
      cam.busy = false;
      if (!res || !res.ok) showToast((res && res.message) || 'No se pudo atacar.', 'error');
      tickCameraUI();
    });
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
        case 'power': emitAction('usePower', { power: el.dataset.power }); break;
        case 'face-reg': openFaceReg(); break;
        case 'shoot-cam': openCamera('shoot'); break;
        case 'shoot-manual': openCamera('shoot', { manual: true }); break;
        case 'pickup-cam': openCamera('pickup'); break;
        case 'pickup-manual': openCamera('pickup', { manual: true }); break;
        case 'cam-target': selectManualTarget(Number(el.dataset.num)); break;
        case 'cam-manual': enterManualMode(S.camera); break;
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

    // Cámara AR
    $('camClose').addEventListener('click', stopCamera);
    $('fireBtn').addEventListener('click', () => handleFire('primary'));
    $('meleeBtn').addEventListener('click', () => handleFire('melee'));

    // Registro facial
    $('regClose').addEventListener('click', closeFaceReg);
    $('regCancel').addEventListener('click', closeFaceReg);
    $('regCapture').addEventListener('click', captureFace);
    $('faceReg').addEventListener('click', (ev) => {
      if (ev.target === $('faceReg')) closeFaceReg();
    });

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
