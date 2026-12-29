'use strict';

/**
 * MM2 IRL — servidor de salas en tiempo real.
 *
 * - 5 insignias QR fijas y reutilizables: mm2://player/1 ... mm2://player/5
 * - Cada sala tiene como máximo un jugador por número (Jugador 1..5).
 * - Asesino: recarga 1 s. Sheriff: recarga 3 s.
 * - Inocente: un escudo de 3 s (un solo uso).
 * - Al morir el sheriff su pistola cae: su móvil muestra un QR temporal de
 *   "pistola caída" que un inocente debe escanear para recogerla.
 */

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT) || 3000;

const MAX_SLOTS = 5;
const MIN_PLAYERS = 3;
const REVEAL_MS = 15000;

const SETTINGS = {
  murdererCooldownMs: 1000,
  sheriffCooldownMs: 3000,
  shieldMs: 3000,
  revealMs: REVEAL_MS,
};

const ROLE_ES = {
  murderer: 'ASESINO',
  sheriff: 'SHERIFF',
  innocent: 'INOCENTE',
};

const TARGET_RE = /^mm2:\/\/player\/([1-5])$/;
const PICKUP_RE = /^mm2:\/\/pickup\/([A-Z0-9]{4})\/([a-f0-9]{24})$/;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, credentials: true },
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true }));

/** @type {Map<string, any>} */
const rooms = new Map();

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function normalizeCode(code) {
  return String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 4);
}

function sanitizeName(name) {
  if (typeof name !== 'string') return '';
  return name
    .replace(/[\u0000-\u001f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 14);
}

function label(p) {
  return p.name ? `Jugador ${p.num} (${p.name})` : `Jugador ${p.num}`;
}

function byNum(a, b) {
  return a.num - b.num;
}

function shuffle(arr) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function uniqueCode() {
  for (let tries = 0; tries < 500; tries++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error('No se pudo generar un código de sala libre');
}

function defaultGun() {
  return {
    dropped: false,
    byId: null,
    byNum: null,
    byName: null,
    droppedAt: 0,
    pickedUpById: null,
    pickedUpByNum: null,
    pickedUpByName: null,
    pickupToken: null,
    pickupQrText: '',
    pickupQrDataUrl: '',
  };
}

// ---------------------------------------------------------------------------
// Salas y jugadores
// ---------------------------------------------------------------------------

function makeRoom(code) {
  return {
    code,
    createdAt: Date.now(),
    hostId: null,
    phase: 'lobby', // lobby | reveal | playing | ended
    roundId: 0,
    players: new Map(),
    gun: defaultGun(),
    events: [],
    winner: null,
    endReason: '',
    revealEndsAt: 0,
    revealTimer: null,
    starting: false,
    emptySince: 0,
    lock: Promise.resolve(),
  };
}

function addPlayer(room, num, name, socket) {
  const player = {
    id: crypto.randomUUID(),
    num,
    name: sanitizeName(name),
    socketId: socket.id,
    connected: true,
    role: null,
    alive: true,
    shieldUsed: false,
    shieldUntil: 0,
    cooldownUntil: 0,
    pickupToken: null,
    pickupQrText: '',
    pickupQrDataUrl: '',
    joinedAt: Date.now(),
  };
  room.players.set(player.id, player);
  socket.data = { roomCode: room.code, playerId: player.id };
  return player;
}

function ensureHost(room) {
  const current = room.hostId ? room.players.get(room.hostId) : null;
  if (current && current.connected) return;
  const connected = [...room.players.values()].filter((p) => p.connected);
  connected.sort((a, b) => Number(b.alive) - Number(a.alive) || a.num - b.num);
  const next = connected[0] || [...room.players.values()].sort(byNum)[0] || null;
  room.hostId = next ? next.id : null;
}

/** Serializa las acciones que modifican una sala (evita carreras entre disparos). */
function enqueue(room, fn) {
  const run = () => Promise.resolve().then(fn).catch((err) => console.error('[queue]', err));
  room.lock = room.lock.then(run, run);
  return room.lock;
}

function addEvent(room, text, type = 'info') {
  const ev = { text, type, at: Date.now() };
  room.events.push(ev);
  if (room.events.length > 80) room.events.splice(0, room.events.length - 80);
  io.to(room.code).emit('toast', ev);
}

function notify(room, player, text, type = 'info') {
  if (!player || !player.socketId) return;
  const socket = io.sockets.sockets.get(player.socketId);
  if (socket) socket.emit('toast', { text, type, at: Date.now() });
}

function publicState(room, viewer) {
  const now = Date.now();
  const pendingGun = room.phase === 'playing' && room.gun.dropped && !room.gun.pickedUpById;

  const players = [...room.players.values()].sort(byNum).map((p) => ({
    id: p.id,
    num: p.num,
    name: p.name,
    alive: p.alive,
    connected: p.connected,
    isHost: p.id === room.hostId,
    // Los roles solo se revelan cuando el jugador muere o la partida termina.
    role: room.phase === 'ended' || !p.alive ? p.role : null,
  }));

  const me = {
    id: viewer.id,
    num: viewer.num,
    name: viewer.name,
    isHost: viewer.id === room.hostId,
    role: viewer.role,
    alive: viewer.alive,
    shieldUsed: viewer.shieldUsed,
    shieldUntil: viewer.shieldUntil,
    cooldownUntil: viewer.cooldownUntil,
    // QR temporal de pistola caída: solo lo ve el sheriff muerto que la soltó.
    pickup:
      pendingGun && viewer.id === room.gun.byId && viewer.pickupQrText
        ? { text: viewer.pickupQrText, dataUrl: viewer.pickupQrDataUrl }
        : null,
  };

  return {
    code: room.code,
    phase: room.phase,
    roundId: room.roundId,
    now,
    hostId: room.hostId,
    revealEndsAt: room.revealEndsAt,
    winner: room.winner,
    endReason: room.endReason,
    settings: {
      murdererCooldownMs: SETTINGS.murdererCooldownMs,
      sheriffCooldownMs: SETTINGS.sheriffCooldownMs,
      shieldMs: SETTINGS.shieldMs,
      minPlayers: MIN_PLAYERS,
      maxSlots: MAX_SLOTS,
    },
    gun: {
      dropped: room.gun.dropped,
      pending: pendingGun,
      byId: room.gun.byId,
      byNum: room.gun.byNum,
      byName: room.gun.byName,
      pickedUpById: room.gun.pickedUpById,
      pickedUpByNum: room.gun.pickedUpByNum,
      pickedUpByName: room.gun.pickedUpByName,
    },
    players,
    events: room.events.slice(-40),
    me,
  };
}

function broadcast(room) {
  for (const p of room.players.values()) {
    if (!p.connected || !p.socketId) continue;
    const socket = io.sockets.sockets.get(p.socketId);
    if (socket) socket.emit('state', publicState(room, p));
  }
}

// ---------------------------------------------------------------------------
// Lógica de partida
// ---------------------------------------------------------------------------

function startPlaying(room) {
  if (room.revealTimer) {
    clearTimeout(room.revealTimer);
    room.revealTimer = null;
  }
  if (room.phase !== 'reveal') return;
  const now = Date.now();
  room.phase = 'playing';
  room.revealEndsAt = 0;
  for (const p of room.players.values()) {
    if (!p.alive) continue;
    p.cooldownUntil =
      now +
      (p.role === 'murderer'
        ? SETTINGS.murdererCooldownMs
        : p.role === 'sheriff'
          ? SETTINGS.sheriffCooldownMs
          : 0);
  }
  addEvent(room, '🔔 ¡Comienza la ronda!', 'info');
  broadcast(room);
}

function killPlayer(room, player) {
  player.alive = false;
  player.shieldUntil = 0;
  player.cooldownUntil = 0;
}

/**
 * El sheriff ha muerto: su pistola cae y su móvil muestra un QR temporal
 * que un inocente debe escanear para recogerla.
 */
async function dropGun(room, sheriff) {
  const token = crypto.randomBytes(12).toString('hex');
  const text = `mm2://pickup/${room.code}/${token}`;
  let dataUrl = '';
  try {
    dataUrl = await QRCode.toDataURL(text, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 440,
      color: { dark: '#000000', light: '#ffffff' },
    });
  } catch (err) {
    console.error('[qr pickup]', err);
  }

  // Invalida QR de pistolas anteriores.
  for (const p of room.players.values()) {
    p.pickupToken = null;
    p.pickupQrText = '';
    p.pickupQrDataUrl = '';
  }
  sheriff.pickupToken = token;
  sheriff.pickupQrText = text;
  sheriff.pickupQrDataUrl = dataUrl;

  room.gun = {
    dropped: true,
    byId: sheriff.id,
    byNum: sheriff.num,
    byName: sheriff.name,
    droppedAt: Date.now(),
    pickedUpById: null,
    pickedUpByNum: null,
    pickedUpByName: null,
    pickupToken: token,
    pickupQrText: text,
    pickupQrDataUrl: dataUrl,
  };

  addEvent(
    room,
    `🔫 ¡PISTOLA CAÍDA! El sheriff ${label(sheriff)} ha muerto. Los inocentes deben ir a su móvil y escanear su QR para recogerla.`,
    'gun'
  );
}

function endGame(room, winner) {
  room.phase = 'ended';
  room.winner = winner;
  if (room.revealTimer) {
    clearTimeout(room.revealTimer);
    room.revealTimer = null;
  }
  room.revealEndsAt = 0;
  room.endReason =
    winner === 'good' ? 'El asesino fue eliminado.' : 'El asesino acabó con todos.';
  for (const p of room.players.values()) {
    p.shieldUntil = 0;
    p.cooldownUntil = 0;
    p.pickupToken = null;
    p.pickupQrText = '';
    p.pickupQrDataUrl = '';
  }
  room.gun.pickupToken = null;
  addEvent(
    room,
    winner === 'good'
      ? '🏆 ¡Gana el bando bueno! El asesino fue eliminado.'
      : '🏆 ¡Gana el asesino! Nadie pudo detenerlo.',
    'win'
  );
}

/** Devuelve true si la partida terminó. */
function checkWin(room) {
  if (room.phase === 'ended') return true;
  const all = [...room.players.values()];
  const murderer = all.find((p) => p.role === 'murderer' && p.alive);
  if (!murderer) {
    endGame(room, 'good');
    return true;
  }
  const aliveGood = all.filter(
    (p) => p.alive && (p.role === 'sheriff' || p.role === 'innocent')
  );
  if (aliveGood.length === 0) {
    endGame(room, 'murderer');
    return true;
  }
  return false;
}

async function startGame(room) {
  ensureHost(room);

  // Primero comprobamos que hay suficientes jugadores conectados; si no,
  // no tocamos la sala (los desconectados pueden volver y reintentar).
  const connectedList = [...room.players.values()].filter((p) => p.connected).sort(byNum);
  if (connectedList.length < MIN_PLAYERS) {
    return {
      ok: false,
      message: `Se necesitan al menos ${MIN_PLAYERS} jugadores conectados (ahora hay ${connectedList.length}).`,
    };
  }

  // Fuera jugadores desconectados: no pueden jugar la ronda.
  for (const p of [...room.players.values()]) {
    if (!p.connected) room.players.delete(p.id);
  }
  ensureHost(room);

  const list = [...room.players.values()].sort(byNum);

  clearTimeout(room.revealTimer);
  room.revealTimer = null;
  room.starting = true;
  try {
    room.roundId += 1;
    room.winner = null;
    room.endReason = '';
    room.events = [];
    room.gun = defaultGun();

    const ids = shuffle(list.map((p) => p.id));
    const roles = new Map();
    ids.forEach((id, i) => {
      roles.set(id, i === 0 ? 'murderer' : i === 1 ? 'sheriff' : 'innocent');
    });

    for (const p of list) {
      p.role = roles.get(p.id);
      p.alive = true;
      p.shieldUsed = false;
      p.shieldUntil = 0;
      p.cooldownUntil = 0;
      p.pickupToken = null;
      p.pickupQrText = '';
      p.pickupQrDataUrl = '';
    }

    room.phase = 'reveal';
    room.revealEndsAt = Date.now() + SETTINGS.revealMs;
    const roundId = room.roundId;
    room.revealTimer = setTimeout(() => {
      enqueue(room, async () => {
        if (room.phase === 'reveal' && room.roundId === roundId) startPlaying(room);
      });
    }, SETTINGS.revealMs);

    addEvent(room, '🎭 Roles repartidos. Cada uno mira su rol en secreto.', 'info');
    broadcast(room);
    return { ok: true };
  } finally {
    room.starting = false;
  }
}

// ---------------------------------------------------------------------------
// Envoltorio para acciones autenticadas por socket
// ---------------------------------------------------------------------------

function withRoom(socket, ack, handler) {
  const respond = typeof ack === 'function' ? ack : () => {};
  const data = socket.data || {};
  const room = data.roomCode ? rooms.get(data.roomCode) : null;
  if (!room) return respond({ ok: false, message: 'La sala ya no existe.' });
  enqueue(room, async () => {
    try {
      const player = room.players.get(data.playerId);
      if (!player || player.socketId !== socket.id) {
        return respond({ ok: false, message: 'Tu sesión ya no es válida. Vuelve a entrar.' });
      }
      const res = await handler(room, player);
      if (res) respond(res);
    } catch (err) {
      console.error('[handler]', err);
      respond({ ok: false, message: 'Error interno del servidor.' });
    }
  });
}

// ---------------------------------------------------------------------------
// Socket.IO
// ---------------------------------------------------------------------------

io.on('connection', (socket) => {
  // ---- Crear sala ----
  socket.on('createRoom', (payload, ack) => {
    if (typeof payload === 'function') {
      ack = payload;
      payload = {};
    }
    const respond = typeof ack === 'function' ? ack : () => {};
    const { name, num } = payload || {};
    const slot = Number(num);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
      return respond({ ok: false, message: 'Elige un jugador del 1 al 5.' });
    }

    const code = uniqueCode();
    const room = makeRoom(code);
    rooms.set(code, room);
    const player = addPlayer(room, slot, name, socket);
    room.hostId = player.id;
    socket.join(code);
    respond({ ok: true, code, playerId: player.id, num: slot });
    addEvent(room, `👋 ${label(player)} creó la sala.`, 'info');
    broadcast(room);
  });

  // ---- Consultar sala antes de unirse ----
  socket.on('peekRoom', (payload, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};
    const code = normalizeCode(payload && payload.code);
    const room = rooms.get(code);
    if (!room) return respond({ ok: false, message: 'Sala no encontrada. Revisa el código.' });
    const pid = payload && typeof payload.playerId === 'string' ? payload.playerId : '';
    const mine = pid ? room.players.get(pid) : null;
    respond({
      ok: true,
      code: room.code,
      phase: room.phase,
      playerNum: mine ? mine.num : null,
      players: [...room.players.values()].sort(byNum).map((p) => ({
        num: p.num,
        name: p.name,
        connected: p.connected,
      })),
    });
  });

  // ---- Unirse o volver a entrar ----
  socket.on('joinRoom', (payload, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};
    const code = normalizeCode(payload && payload.code);
    const room = rooms.get(code);
    if (!room) return respond({ ok: false, message: 'Sala no encontrada. Revisa el código.' });

    const playerId = payload && typeof payload.playerId === 'string' ? payload.playerId : null;
    const existing = playerId ? room.players.get(playerId) : null;

    if (existing) {
      // Reconexión / recarga de página: conserva número, rol y estado.
      if (existing.socketId && existing.socketId !== socket.id) {
        const old = io.sockets.sockets.get(existing.socketId);
        if (old) {
          old.data = {};
          old.emit('replaced');
          old.leave(code);
        }
      }
      existing.socketId = socket.id;
      existing.connected = true;
      if (!existing.name) {
        const n = sanitizeName(payload && payload.name);
        if (n) existing.name = n;
      }
      socket.data = { roomCode: code, playerId: existing.id };
      socket.join(code);
      respond({ ok: true, code, playerId: existing.id, num: existing.num, rejoined: true });
      if (room.phase === 'playing' || room.phase === 'reveal') {
        addEvent(room, `🔄 ${label(existing)} volvió a la partida.`, 'info');
      }
      broadcast(room);
      return;
    }

    // Jugador nuevo: solo se permite en el lobby.
    if (room.phase !== 'lobby') {
      return respond({
        ok: false,
        message:
          room.phase === 'ended'
            ? 'La partida ya terminó. Pide que inicien otra ronda o crea una sala nueva.'
            : 'La partida ya está en curso. Espera a la próxima ronda.',
      });
    }
    const slot = Number(payload && payload.num);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
      return respond({ ok: false, message: 'Elige un jugador del 1 al 5.' });
    }
    if ([...room.players.values()].some((p) => p.num === slot)) {
      return respond({ ok: false, message: `Jugador ${slot} ya está ocupado en esta sala.` });
    }
    if (room.players.size >= MAX_SLOTS) {
      return respond({ ok: false, message: 'La sala está llena (máximo 5 jugadores).' });
    }

    const player = addPlayer(room, slot, payload && payload.name, socket);
    socket.join(code);
    respond({ ok: true, code, playerId: player.id, num: slot });
    addEvent(room, `👋 ${label(player)} se unió a la sala.`, 'info');
    broadcast(room);
  });

  // ---- Iniciar / reiniciar partida (solo host) ----
  socket.on('startGame', (_payload, ack) => {
    withRoom(socket, ack, async (room, me) => {
      if (room.hostId !== me.id) return { ok: false, message: 'Solo el host puede iniciar la partida.' };
      if (!['lobby', 'ended'].includes(room.phase)) {
        return { ok: false, message: 'La partida ya está en curso.' };
      }
      if (room.starting) return { ok: false, message: 'Creando la partida…' };
      return startGame(room);
    });
  });

  // ---- Saltar la cuenta atrás de la revelación (solo host) ----
  socket.on('skipReveal', (_payload, ack) => {
    withRoom(socket, ack, async (room, me) => {
      if (room.hostId !== me.id) return { ok: false, message: 'Solo el host puede hacer eso.' };
      if (room.phase !== 'reveal') return { ok: false, message: 'La ronda ya comenzó.' };
      startPlaying(room);
      return { ok: true };
    });
  });

  // ---- Disparar (asesino o sheriff) ----
  socket.on('shoot', (payload, ack) => {
    withRoom(socket, ack, async (room, me) => {
      if (room.phase !== 'playing') return { ok: false, message: 'La ronda no está en juego.' };
      if (!me.alive) return { ok: false, message: 'Estás muerto: no puedes disparar.' };
      if (me.role !== 'murderer' && me.role !== 'sheriff') {
        return { ok: false, message: 'Solo el asesino y el sheriff pueden disparar.' };
      }

      const now = Date.now();
      if (now < me.cooldownUntil) {
        const remaining = me.cooldownUntil - now;
        return {
          ok: false,
          code: 'cooldown',
          remaining,
          message: `Recargando… ${(remaining / 1000).toFixed(1)} s`,
        };
      }

      const text = payload && typeof payload.scannedText === 'string' ? payload.scannedText.trim() : '';
      const m = TARGET_RE.exec(text);
      if (!m) return { ok: false, message: 'QR no válido. Escanea la insignia de un jugador.' };

      const slot = Number(m[1]);
      const target = [...room.players.values()].find((p) => p.num === slot);
      if (!target) return { ok: false, message: `Jugador ${slot} no está en esta sala.` };
      if (target.id === me.id) return { ok: false, message: 'No puedes dispararte a ti mismo.' };
      if (!target.alive) return { ok: false, message: `Jugador ${slot} ya está eliminado.` };

      // ---------------- ASESINO ----------------
      if (me.role === 'murderer') {
        me.cooldownUntil = now + SETTINGS.murdererCooldownMs;

        // Escudo del inocente: bloquea el disparo y se consume.
        if (target.role === 'innocent' && target.shieldUntil > now) {
          target.shieldUntil = 0;
          addEvent(room, `🛡️ El escudo de ${label(target)} bloqueó el disparo del asesino.`, 'shield');
          notify(room, me, `🛡️ ${label(target)} tenía escudo. Disparo bloqueado.`, 'shield');
          notify(room, target, '🛡️ ¡Tu escudo te salvó! El asesino te disparó.', 'shield');
          broadcast(room);
          return { ok: true, result: 'blocked', targetNum: target.num };
        }

        killPlayer(room, target);
        addEvent(room, `💀 ${label(target)} fue eliminado. Era ${ROLE_ES[target.role]}.`, 'death');
        notify(room, me, `Has matado a ${label(target)}: era ${ROLE_ES[target.role]}.`, 'death');
        notify(room, target, `💀 Has muerto. Eras ${ROLE_ES[target.role]}.`, 'death');

        const ended = checkWin(room);
        if (!ended && target.role === 'sheriff') {
          await dropGun(room, target);
        }
        broadcast(room);
        return {
          ok: true,
          result: ended ? 'ended' : 'killed',
          targetNum: target.num,
          targetRole: target.role,
        };
      }

      // ---------------- SHERIFF ----------------
      me.cooldownUntil = now + SETTINGS.sheriffCooldownMs;

      if (target.role === 'murderer') {
        killPlayer(room, target);
        addEvent(room, `💀 ${label(target)} fue eliminado. Era ASESINO.`, 'death');
        notify(room, me, `Has matado al asesino (${label(target)}). ¡Gana el bando bueno!`, 'info');
        notify(room, target, '💀 Has muerto. Eras ASESINO.', 'death');
        checkWin(room);
        broadcast(room);
        return { ok: true, result: 'win', targetNum: target.num, targetRole: 'murderer' };
      }

      if (target.role === 'innocent') {
        killPlayer(room, target);
        addEvent(room, `💀 ${label(target)} fue eliminado. Era INOCENTE.`, 'death');
        killPlayer(room, me);
        addEvent(room, `💀 El sheriff ${label(me)} disparó a un inocente y muere. Suelta la pistola.`, 'death');
        notify(room, me, `Has matado a ${label(target)} (INOCENTE). Mueres y sueltas la pistola.`, 'death');
        notify(room, target, '💀 Has muerto. Eras INOCENTE (el sheriff te disparó por error).', 'death');

        const ended = checkWin(room);
        if (!ended) {
          await dropGun(room, me);
        }
        broadcast(room);
        return {
          ok: true,
          result: ended ? 'ended' : 'sheriff-down',
          targetNum: target.num,
          targetRole: 'innocent',
        };
      }

      // No debería ocurrir (solo existe un sheriff vivo y no puede dispararse a sí mismo).
      return { ok: false, message: 'No puedes disparar a ese jugador.' };
    });
  });

  // ---- Recoger la pistola caída escaneando el QR del sheriff muerto ----
  socket.on('pickupGun', (payload, ack) => {
    withRoom(socket, ack, async (room, me) => {
      if (room.phase !== 'playing') return { ok: false, message: 'La ronda no está en juego.' };
      if (!me.alive) return { ok: false, message: 'Estás muerto: no puedes recoger la pistola.' };
      if (me.role === 'murderer') return { ok: false, message: 'El asesino no puede recoger la pistola.' };
      if (me.role === 'sheriff') return { ok: false, message: 'Ya tienes la pistola.' };
      if (!room.gun.dropped || room.gun.pickedUpById) {
        return { ok: false, message: 'La pistola ya no está disponible.' };
      }

      const text = payload && typeof payload.scannedText === 'string' ? payload.scannedText.trim() : '';
      const m = PICKUP_RE.exec(text);
      if (!m || m[1] !== room.code || !room.gun.pickupToken || m[2] !== room.gun.pickupToken) {
        return {
          ok: false,
          message:
            'Ese no es el QR de la pistola caída. Ve al móvil del sheriff muerto y escanea su pantalla.',
        };
      }

      const now = Date.now();
      room.gun.pickedUpById = me.id;
      room.gun.pickedUpByNum = me.num;
      room.gun.pickedUpByName = me.name;
      room.gun.pickupToken = null; // el QR deja de ser válido

      for (const p of room.players.values()) {
        p.pickupToken = null;
        p.pickupQrText = '';
        p.pickupQrDataUrl = '';
      }

      me.role = 'sheriff';
      me.shieldUntil = 0;
      me.shieldUsed = true;
      me.cooldownUntil = now + SETTINGS.sheriffCooldownMs;

      addEvent(room, `⭐ ${label(me)} recogió la pistola caída y ahora es SHERIFF.`, 'sheriff');
      notify(room, me, `⭐ Ahora eres SHERIFF. Recarga: ${SETTINGS.sheriffCooldownMs / 1000} s.`, 'sheriff');
      broadcast(room);
      return { ok: true };
    });
  });

  // ---- Escudo del inocente ----
  socket.on('activateShield', (_payload, ack) => {
    withRoom(socket, ack, async (room, me) => {
      if (room.phase !== 'playing') return { ok: false, message: 'La ronda no está en juego.' };
      if (!me.alive) return { ok: false, message: 'Estás muerto.' };
      if (me.role !== 'innocent') return { ok: false, message: 'Solo los inocentes tienen escudo.' };
      if (me.shieldUsed) return { ok: false, message: 'Ya usaste tu escudo.' };
      me.shieldUsed = true;
      me.shieldUntil = Date.now() + SETTINGS.shieldMs;
      notify(room, me, `🛡️ Escudo activado durante ${SETTINGS.shieldMs / 1000} s.`, 'shield');
      broadcast(room);
      return { ok: true, shieldUntil: me.shieldUntil };
    });
  });

  // ---- Salir de la sala ----
  socket.on('leaveRoom', (_payload, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};
    const data = socket.data || {};
    const code = data.roomCode;
    const room = code ? rooms.get(code) : null;
    respond({ ok: true });
    if (!room) return;

    socket.leave(code);
    socket.data = {};
    enqueue(room, async () => {
      const player = room.players.get(data.playerId);
      if (!player || player.socketId !== socket.id) return;

      if (room.phase === 'lobby' || room.phase === 'ended') {
        room.players.delete(player.id);
        ensureHost(room);
        if (room.players.size === 0) {
          if (room.revealTimer) clearTimeout(room.revealTimer);
          rooms.delete(room.code);
          return;
        }
        addEvent(room, `👋 ${label(player)} salió de la sala.`, 'info');
        broadcast(room);
      } else {
        // A mitad de partida se queda como jugador desconectado (puede volver).
        player.connected = false;
        player.socketId = null;
        ensureHost(room);
        addEvent(room, `📴 ${label(player)} abandonó la partida.`, 'info');
        broadcast(room);
        if (![...room.players.values()].some((p) => p.connected)) room.emptySince = Date.now();
      }
    });
  });

  // ---- Desconexión ----
  socket.on('disconnect', () => {
    const data = socket.data || {};
    const room = data.roomCode ? rooms.get(data.roomCode) : null;
    if (!room) return;
    const player = room.players.get(data.playerId);
    if (!player || player.socketId !== socket.id) return; // ya fue reemplazado por otra pestaña

    player.connected = false;
    if (room.hostId === player.id) ensureHost(room);
    if (room.phase === 'playing' || room.phase === 'reveal') {
      addEvent(room, `📴 ${label(player)} se desconectó.`, 'info');
    }
    broadcast(room);
    if (![...room.players.values()].some((p) => p.connected)) room.emptySince = Date.now();
  });
});

// ---------------------------------------------------------------------------
// Limpieza de salas vacías
// ---------------------------------------------------------------------------

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const anyConnected = [...room.players.values()].some((p) => p.connected);
    if (anyConnected) {
      room.emptySince = 0;
      continue;
    }
    if (!room.emptySince) room.emptySince = now;
    if (now - room.emptySince > 30 * 60 * 1000) {
      if (room.revealTimer) clearTimeout(room.revealTimer);
      rooms.delete(code);
    }
  }
}, 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`MM2 IRL escuchando en http://localhost:${PORT}`);
  });
}

module.exports = { app, server, io, rooms, SETTINGS };
