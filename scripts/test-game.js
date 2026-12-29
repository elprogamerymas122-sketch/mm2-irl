'use strict';

/**
 * Prueba automática de extremo a extremo:
 * arranca el servidor real y simula 4 móviles con socket.io-client.
 * Cubre: salas, roles secretos, insignias QR fijas (Jugador 1..5),
 * escudo de 3 s, recargas 1 s / 3 s, pistola caída, recogida por QR,
 * condiciones de victoria y reconexión.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { io } = require('socket.io-client');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');

const PORT = Number(process.env.TEST_PORT || 3199);
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
async function step(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FALLO ${name}`);
    throw err;
  }
}

class Client {
  constructor(label) {
    this.label = label;
    this.socket = null;
    this.state = null;
    this.toasts = [];
    this.playerId = null;
    this.num = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.socket = io(BASE, { transports: ['websocket'], forceNew: true, reconnection: false });
      this.socket.on('connect', resolve);
      this.socket.on('connect_error', reject);
      this.socket.on('state', (st) => { this.state = st; });
      this.socket.on('toast', (t) => { this.toasts.push(t); });
      this.socket.on('replaced', () => { this.replaced = true; });
    });
  }

  emitAck(event, payload) {
    return new Promise((resolve) => {
      this.socket.timeout(5000).emit(event, payload, (err, res) => {
        if (err) resolve({ ok: false, timeout: true, message: 'timeout' });
        else resolve(res);
      });
    });
  }

  async waitState(pred, timeout = 4000, desc = 'estado') {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (this.state && pred(this.state)) return this.state;
      await sleep(15);
    }
    throw new Error(`${this.label}: timeout esperando ${desc} (fase actual: ${this.state ? this.state.phase : 'null'})`);
  }

  async waitToast(substr, timeout = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (this.toasts.some((t) => t.text.includes(substr))) return;
      await sleep(15);
    }
    throw new Error(`${this.label}: no llegó el toast que contiene "${substr}". Toasts: ${JSON.stringify(this.toasts.map((t) => t.text))}`);
  }

  async create(num, name) {
    const res = await this.emitAck('createRoom', { num, name });
    assert.strictEqual(res.ok, true, `createRoom falló: ${JSON.stringify(res)}`);
    this.playerId = res.playerId;
    this.num = num;
    await this.waitState((s) => s.code === res.code && s.me.num === num);
    return res.code;
  }

  async join(code, num, name) {
    const res = await this.emitAck('joinRoom', { code, num, name });
    assert.strictEqual(res.ok, true, `joinRoom falló: ${JSON.stringify(res)}`);
    this.playerId = res.playerId;
    this.num = num;
    await this.waitState((s) => s.code === code && s.me.num === num);
    return res;
  }

  async rejoin(code) {
    const res = await this.emitAck('joinRoom', { code, playerId: this.playerId, name: '' });
    assert.strictEqual(res.ok, true, `rejoin falló: ${JSON.stringify(res)}`);
    await this.waitState((s) => s.code === code && s.me.id === this.playerId);
    return res;
  }

  close() {
    if (this.socket) this.socket.close();
  }
}

function qrFor(num) {
  return `mm2://player/${num}`;
}

function assertNoHiddenLeak(state, label) {
  for (const p of state.players) {
    if (p.alive) assert.strictEqual(p.role, null, `${label}: rol filtrado de ${p.num} vivo`);
  }
  const raw = JSON.stringify(state);
  assert(!raw.includes('pickupToken'), `${label}: pickupToken filtrado`);
  assert(!raw.includes('qrToken'), `${label}: token interno filtrado`);
}

async function waitUntilReady(_client, targetUntil) {
  const now = Date.now();
  if (now < targetUntil) await sleep(targetUntil - now + 80);
}

async function main() {
  // -----------------------------------------------------------------------
  // Arranque del servidor
  // -----------------------------------------------------------------------
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });

  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      up = r.ok;
    } catch (e) { /* aún arrancando */ }
    if (!up) await sleep(100);
  }
  if (!up) {
    child.kill();
    throw new Error('El servidor no arrancó.\n' + serverLog);
  }

  const clients = [];
  const newClient = async (label) => {
    const c = new Client(label);
    await c.connect();
    clients.push(c);
    return c;
  };

  try {
    console.log('\n== Archivos estáticos e insignias ==');
    await step('La web, jsQR e insignias se sirven correctamente', async () => {
      const index = await fetch(`${BASE}/`);
      assert.strictEqual(index.status, 200);
      const html = await index.text();
      assert(html.includes('MM2') && html.includes('/vendor/jsQR.js') && html.includes('/socket.io/socket.io.js'));
      const vendor = await fetch(`${BASE}/vendor/jsQR.js`);
      assert.strictEqual(vendor.status, 200);
      const cards = await fetch(`${BASE}/insignias.html`);
      assert.strictEqual(cards.status, 200);
      const cardsHtml = await cards.text();
      for (let n = 1; n <= 5; n++) assert(cardsHtml.includes(`JUGADOR ${n}`));
      for (let n = 1; n <= 5; n++) {
        const svg = await fetch(`${BASE}/insignias/jugador-${n}.svg`);
        assert.strictEqual(svg.status, 200);
        assert((await svg.text()).includes('<svg'));
      }
    });

    await step('Las 5 insignias impresas codifican mm2://player/1..5', async () => {
      for (let n = 1; n <= 5; n++) {
        const png = PNG.sync.read(fs.readFileSync(path.join(ROOT, 'public', 'insignias', `jugador-${n}.png`)));
        const pixels = new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length);
        const res = jsQR(pixels, png.width, png.height);
        assert(res && res.data === qrFor(n), `QR de Jugador ${n} incorrecto: ${res && res.data}`);
      }
    });

    console.log('\n== Salas y lobby ==');
    const A = await newClient('A');
    const B = await newClient('B');
    const C = await newClient('C');
    const D = await newClient('D');
    let code;

    await step('4 jugadores crean/entran en una sala con su número fijo', async () => {
      code = await A.create(1, 'Ana');
      assert.match(code, /^[A-Z0-9]{4}$/);
      await B.join(code, 2, 'Beto');
      await C.join(code, 3, 'Carla');
      await D.join(code, 4, 'Dani');
      const st = A.state;
      assert.deepStrictEqual(st.players.map((p) => p.num), [1, 2, 3, 4]);
      assert.strictEqual(st.phase, 'lobby');
      assert.strictEqual(st.me.isHost, true);
      assert.strictEqual(B.state.me.isHost, false);
      for (const c of [A, B, C, D]) {
        assert.strictEqual(c.state.me.role, null);
        assert(c.state.players.every((p) => p.role === null));
      }
    });

    await step('Un número ocupado se rechaza y peekRoom no filtra roles', async () => {
      const X = await newClient('X');
      const dup = await X.emitAck('joinRoom', { code, num: 3, name: 'Intruso' });
      assert.strictEqual(dup.ok, false);
      assert(dup.message.includes('ocupado'));
      const peek = await X.emitAck('peekRoom', { code });
      assert.strictEqual(peek.ok, true);
      assert.strictEqual(peek.phase, 'lobby');
      assert.strictEqual(peek.playerNum, null);
      for (const p of peek.players) assert(!('role' in p));
      assert.deepStrictEqual(peek.players.map((p) => p.num), [1, 2, 3, 4]);
      const bad = await X.emitAck('peekRoom', { code: 'ZZZZ' });
      assert.strictEqual(bad.ok, false);
      X.close();
    });

    await step('Solo el host inicia la partida', async () => {
      const res = await B.emitAck('startGame', {});
      assert.strictEqual(res.ok, false);
      assert(res.message.includes('host'));
      const res2 = await A.emitAck('startGame', {});
      assert.strictEqual(res2.ok, true);
      for (const c of [A, B, C, D]) await c.waitState((s) => s.phase === 'reveal', 3000, 'revelación');
    });

    let murderer, sheriff, innocents;
    await step('Reparto secreto: 1 asesino, 1 sheriff, 2 inocentes; roles ajenos ocultos', async () => {
      const all = [A, B, C, D];
      const byRole = { murderer: [], sheriff: [], innocent: [] };
      for (const c of all) {
        const role = c.state.me.role;
        assert(role in byRole, `rol inválido: ${role}`);
        byRole[role].push(c);
        assert.strictEqual(c.state.phase, 'reveal');
        assert(c.state.revealEndsAt > c.state.now, 'debe haber cuenta atrás de revelación');
        for (const p of c.state.players) assert.strictEqual(p.role, null, 'rol ajeno filtrado en revelación');
      }
      assert.strictEqual(byRole.murderer.length, 1);
      assert.strictEqual(byRole.sheriff.length, 1);
      assert.strictEqual(byRole.innocent.length, 2);
      murderer = byRole.murderer[0];
      sheriff = byRole.sheriff[0];
      innocents = byRole.innocent;
      console.log(`      roles -> asesino: J${murderer.num}, sheriff: J${sheriff.num}, inocentes: J${innocents[0].num}, J${innocents[1].num}`);
    });

    await step('El host salta la revelación y empieza la ronda con recargas iniciales', async () => {
      const res = await A.emitAck('skipReveal', {});
      assert.strictEqual(res.ok, true);
      for (const c of [A, B, C, D]) await c.waitState((s) => s.phase === 'playing', 3000, 'juego');
      assert(murderer.state.me.cooldownUntil > murderer.state.now, 'asesino debe empezar con recarga de 1 s');
      assert(sheriff.state.me.cooldownUntil - sheriff.state.now > 2500, 'sheriff debe empezar con recarga de 3 s');
      assertNoHiddenLeak(murderer.state, 'playing');
    });

    const [I1, I2] = innocents;

    console.log('\n== Ronda 1: escudo, recargas del asesino y victoria del asesino ==');
    await step('Disparos inválidos: a uno mismo, QR falso, rol sin arma', async () => {
      await waitUntilReady(murderer, murderer.state.me.cooldownUntil);
      const self = await murderer.emitAck('shoot', { scannedText: qrFor(murderer.num) });
      assert.strictEqual(self.ok, false);
      assert(self.message.includes('ti mismo'));
      const bad = await murderer.emitAck('shoot', { scannedText: 'mm2://player/9' });
      assert.strictEqual(bad.ok, false);
      const fake = await murderer.emitAck('shoot', { scannedText: 'https://ejemplo.com' });
      assert.strictEqual(fake.ok, false);
      const innoShoot = await I1.emitAck('shoot', { scannedText: qrFor(sheriff.num) });
      assert.strictEqual(innoShoot.ok, false);
      assert(innoShoot.message.includes('asesino y el sheriff'));
      const innoShield = await I1.emitAck('activateShield', {});
      assert.strictEqual(innoShield.ok, true);
    });

    await step('El escudo de 3 s bloquea el disparo del asesino y se consume', async () => {
      const res = await murderer.emitAck('shoot', { scannedText: qrFor(I1.num) });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'blocked');
      await murderer.waitState((s) => s.players.find((p) => p.num === I1.num).alive === true);
      await I1.waitState((s) => s.me.shieldUntil === 0 && s.me.shieldUsed === true);
      await murderer.waitToast('tenía escudo');
      await I1.waitToast('escudo te salvó');
      assert(murderer.state.events.some((e) => e.text.includes('escudo de Jugador') && e.text.includes('bloqueó')));
      const again = await I1.emitAck('activateShield', {});
      assert.strictEqual(again.ok, false);
      assert(again.message.includes('Ya usaste'));
      assertNoHiddenLeak(I1.state, 'tras bloqueo');
    });

    await step('Recarga del asesino: 1 s exacto (disparo inmediato rechazado)', async () => {
      const res = await murderer.emitAck('shoot', { scannedText: qrFor(I2.num) });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'cooldown');
      assert(res.remaining > 0 && res.remaining <= 1000, `remaining inesperado: ${res.remaining}`);
      await waitUntilReady(murderer, murderer.state.me.cooldownUntil);
    });

    await step('El asesino mata a un inocente sin escudo: se revela su rol', async () => {
      const res = await murderer.emitAck('shoot', { scannedText: qrFor(I1.num) });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'killed');
      await I1.waitState((s) => s.me.alive === false);
      await murderer.waitState((s) => s.players.find((p) => p.num === I1.num).role === 'innocent');
      const deadPub = murderer.state.players.find((p) => p.num === I1.num);
      assert.strictEqual(deadPub.alive, false);
      assert.strictEqual(deadPub.role, 'innocent');
      assert(murderer.state.events.some((e) => e.text.includes(`Jugador ${I1.num}`) && e.text.includes('Era INOCENTE')));
      await murderer.waitToast('era INOCENTE');
      await I1.waitToast('Has muerto');
      const deadShoot = await I1.emitAck('shoot', { scannedText: qrFor(I2.num) });
      assert.strictEqual(deadShoot.ok, false);
      assert(deadShoot.message.includes('muerto'));
    });

    await step('No se puede disparar a un jugador ya eliminado', async () => {
      const early = await murderer.emitAck('shoot', { scannedText: qrFor(I1.num) });
      // puede fallar por recarga o por muerto; esperamos a que recargue para comprobar el mensaje concreto
      if (early.code !== 'cooldown') assert(early.message.includes('ya está eliminado'));
      await waitUntilReady(murderer, murderer.state.me.cooldownUntil);
      const res = await murderer.emitAck('shoot', { scannedText: qrFor(I1.num) });
      assert.strictEqual(res.ok, false);
      assert(res.message.includes('ya está eliminado'));
    });

    await step('El asesino elimina al segundo inocente y después al sheriff: gana el asesino', async () => {
      let res = await murderer.emitAck('shoot', { scannedText: qrFor(I2.num) });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'killed');
      await I2.waitState((s) => s.me.alive === false);
      await waitUntilReady(murderer, murderer.state.me.cooldownUntil);
      res = await murderer.emitAck('shoot', { scannedText: qrFor(sheriff.num) });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'ended');
      for (const c of [A, B, C, D]) {
        await c.waitState((s) => s.phase === 'ended' && s.winner === 'murderer', 3000, 'fin ganador asesino');
      }
      const st = A.state;
      assert(st.endReason.length > 0);
      const roles = st.players.map((p) => p.role).sort();
      assert.deepStrictEqual(roles, ['innocent', 'innocent', 'murderer', 'sheriff']);
      assert.strictEqual(st.gun.pending, false);
      assert(st.events.some((e) => e.type === 'win' && e.text.includes('Gana el asesino')));
      assert.strictEqual(sheriff.state.me.alive, false);
    });

    console.log('\n== Ronda 2: sheriff dispara a un inocente, cae la pistola y la recoge otro inocente ==');
    let roles2;

    await step('Nueva ronda: se reasignan roles y se reinicia todo', async () => {
      const res = await A.emitAck('startGame', {});
      assert.strictEqual(res.ok, true);
      for (const c of [A, B, C, D]) await c.waitState((s) => s.phase === 'reveal' && s.roundId === 2, 3000, 'revelación ronda 2');
      const skip = await A.emitAck('skipReveal', {});
      assert.strictEqual(skip.ok, true);
      for (const c of [A, B, C, D]) await c.waitState((s) => s.phase === 'playing' && s.roundId === 2, 3000, 'juego ronda 2');
      const all = [A, B, C, D];
      roles2 = {
        murderer: all.find((c) => c.state.me.role === 'murderer'),
        sheriff: all.find((c) => c.state.me.role === 'sheriff'),
        innocents: all.filter((c) => c.state.me.role === 'innocent'),
      };
      assert(roles2.murderer && roles2.sheriff && roles2.innocents.length === 2);
      assert(A.state.players.every((p) => p.alive === true), 'todos deben revivir');
      assert.strictEqual(A.state.gun.dropped, false);
      console.log(`      roles -> asesino: J${roles2.murderer.num}, sheriff: J${roles2.sheriff.num}, inocentes: J${roles2.innocents[0].num}, J${roles2.innocents[1].num}`);
    });

    const M2 = roles2.murderer;
    const S2 = roles2.sheriff;
    const [IA, IB] = roles2.innocents;

    await step('El sheriff mata a un inocente: ambos mueren y el móvil del sheriff muestra el QR de pistola caída', async () => {
      await waitUntilReady(S2, S2.state.me.cooldownUntil);
      const res = await S2.emitAck('shoot', { scannedText: qrFor(IA.num) });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'sheriff-down');
      await S2.waitState((s) => s.me.alive === false && s.me.pickup !== null, 3000, 'pistola caída en sheriff');
      await IA.waitState((s) => s.me.alive === false);
      const st = S2.state;
      assert.strictEqual(st.players.find((p) => p.num === IA.num).alive, false);
      assert.strictEqual(st.players.find((p) => p.num === IA.num).role, 'innocent');
      assert.strictEqual(st.players.find((p) => p.num === S2.num).alive, false);
      assert.strictEqual(st.players.find((p) => p.num === S2.num).role, 'sheriff');
      assert.strictEqual(st.gun.pending, true);
      assert.strictEqual(st.gun.byNum, S2.num);
      const pickup = st.me.pickup;
      assert.match(pickup.text, new RegExp(`^mm2://pickup/${code}/[a-f0-9]{24}$`));
      assert(pickup.dataUrl.startsWith('data:image/png;base64,'));
      assert(st.events.some((e) => e.type === 'gun' && e.text.includes('PISTOLA CAÍDA')));
      assert(st.events.some((e) => e.text.includes('disparó a un inocente') && e.text.includes('muere')));
      await S2.waitToast('Mueres y sueltas la pistola');
      // El QR temporal no debe filtrarse a los demás.
      for (const c of [M2, IB]) {
        await c.waitState((s) => s.gun.pending === true && s.gun.byNum === S2.num, 3000, 'pistola caída visible');
        assert.strictEqual(c.state.me.pickup, null);
        assert(!JSON.stringify(c.state).includes(pickup.text), 'QR de pistola filtrado');
        assert.strictEqual(c.state.gun.pending, true);
        assert.strictEqual(c.state.gun.byNum, S2.num);
      }
      roles2.pickupText = pickup.text;
      assertNoHiddenLeak(M2.state, 'pistola caída');
    });

    await step('Un inocente sin la pistola no puede disparar ni recoger con QR falso', async () => {
      const shoot = await IB.emitAck('shoot', { scannedText: qrFor(M2.num) });
      assert.strictEqual(shoot.ok, false);
      const fake = await IB.emitAck('pickupGun', { scannedText: `mm2://pickup/${code}/${'0'.repeat(24)}` });
      assert.strictEqual(fake.ok, false);
      assert(fake.message.includes('pistola caída'));
      const wrongRoom = await IB.emitAck('pickupGun', { scannedText: roles2.pickupText.replace(code, 'ZZZZ') });
      assert.strictEqual(wrongRoom.ok, false);
      // El sheriff muerto (suplantando el QR) no puede recoger su propia pistola.
      const deadPickup = await S2.emitAck('pickupGun', { scannedText: roles2.pickupText });
      assert.strictEqual(deadPickup.ok, false);
      assert(deadPickup.message.includes('muerto'));
    });

    await step('El asesino no puede recoger la pistola aunque escanee el QR', async () => {
      const res = await M2.emitAck('pickupGun', { scannedText: roles2.pickupText });
      assert.strictEqual(res.ok, false);
      assert(res.message.includes('El asesino no puede'));
      assert.strictEqual(M2.state.me.role, 'murderer');
    });

    await step('El inocente escanea el QR del sheriff muerto y se convierte en sheriff (recarga 3 s)', async () => {
      const res = await IB.emitAck('pickupGun', { scannedText: roles2.pickupText });
      assert.strictEqual(res.ok, true);
      await IB.waitState((s) => s.me.role === 'sheriff' && s.gun.pending === false);
      assert.strictEqual(IB.state.me.alive, true);
      assert(IB.state.me.cooldownUntil - IB.state.now > 2500, 'nuevo sheriff debe recargar 3 s');
      assert.strictEqual(IB.state.players.find((p) => p.num === IB.num).role, null, 'el rol del sheriff vivo sigue oculto');
      assert.strictEqual(IB.state.me.pickup, null);
      await S2.waitState((s) => s.me.pickup === null);
      assert.strictEqual(S2.state.gun.pickedUpByNum, IB.num);
      assert(S2.state.events.some((e) => e.type === 'sheriff' && e.text.includes(`Jugador ${IB.num}`) && e.text.includes('ahora es SHERIFF')));
      await IB.waitToast('Ahora eres SHERIFF');
      // El QR viejo ya no sirve.
      const reuse = await S2.emitAck('pickupGun', { scannedText: roles2.pickupText });
      assert.strictEqual(reuse.ok, false);
    });

    await step('El nuevo sheriff no puede disparar durante su recarga de 3 s', async () => {
      const early = await IB.emitAck('shoot', { scannedText: qrFor(M2.num) });
      assert.strictEqual(early.ok, false);
      assert.strictEqual(early.code, 'cooldown');
      assert(early.remaining > 0 && early.remaining <= 3000, `remaining inesperado: ${early.remaining}`);
      await waitUntilReady(IB, IB.state.me.cooldownUntil);
    });

    await step('El nuevo sheriff acierta al asesino: gana el bando bueno', async () => {
      const res = await IB.emitAck('shoot', { scannedText: qrFor(M2.num) });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'win');
      for (const c of [A, B, C, D]) {
        await c.waitState((s) => s.phase === 'ended' && s.winner === 'good' && s.roundId === 2, 3000, 'fin ganador bueno');
      }
      const st = IB.state;
      assert.strictEqual(st.players.find((p) => p.num === M2.num).alive, false);
      assert.strictEqual(st.players.find((p) => p.num === M2.num).role, 'murderer');
      assert(st.events.some((e) => e.type === 'win' && e.text.includes('Gana el bando bueno')));
      assert(M2.state.events.some((e) => e.text.includes('Era ASESINO')));
    });

    console.log('\n== Ronda 3: el asesino mata al sheriff, la pistola pasa de mano en mano ==');
    const roles3 = {};

    await step('El asesino elimina al sheriff: la partida sigue y la pistola queda en su móvil', async () => {
      const res = await A.emitAck('startGame', {});
      assert.strictEqual(res.ok, true);
      for (const c of [A, B, C, D]) await c.waitState((s) => s.phase === 'reveal' && s.roundId === 3, 3000, 'revelación ronda 3');
      await A.emitAck('skipReveal', {});
      for (const c of [A, B, C, D]) await c.waitState((s) => s.phase === 'playing' && s.roundId === 3, 3000, 'juego ronda 3');
      const all = [A, B, C, D];
      roles3.murderer = all.find((c) => c.state.me.role === 'murderer');
      roles3.sheriff = all.find((c) => c.state.me.role === 'sheriff');
      roles3.innocents = all.filter((c) => c.state.me.role === 'innocent');
      const [S3, M3] = [roles3.sheriff, roles3.murderer];
      console.log(`      roles -> asesino: J${M3.num}, sheriff: J${S3.num}, inocentes: J${roles3.innocents[0].num}, J${roles3.innocents[1].num}`);

      await waitUntilReady(M3, M3.state.me.cooldownUntil);
      const shot = await M3.emitAck('shoot', { scannedText: qrFor(S3.num) });
      assert.strictEqual(shot.ok, true);
      assert.strictEqual(shot.result, 'killed');
      await S3.waitState((s) => s.me.alive === false && !!s.me.pickup, 3000, 'pistola caída del sheriff asesinado');
      assert.strictEqual(S3.state.phase, 'playing', 'la partida debe continuar');
      assert.strictEqual(S3.state.players.find((p) => p.num === S3.num).role, 'sheriff');
      assert(S3.state.events.some((e) => e.type === 'gun' && e.text.includes('PISTOLA CAÍDA')));
      roles3.pickupText = S3.state.me.pickup.text;
    });

    await step('Un inocente recoge la pistola y al morir como sheriff la suelta de nuevo', async () => {
      const [I1, I2] = roles3.innocents;
      const M3 = roles3.murderer;
      const S3 = roles3.sheriff;

      const pick = await I1.emitAck('pickupGun', { scannedText: roles3.pickupText });
      assert.strictEqual(pick.ok, true);
      await I1.waitState((s) => s.me.role === 'sheriff');

      // El asesino acaba de disparar hace un instante: debe seguir recargando.
      const early = await M3.emitAck('shoot', { scannedText: qrFor(I1.num) });
      assert.strictEqual(early.ok, false);
      assert.strictEqual(early.code, 'cooldown');

      await waitUntilReady(M3, M3.state.me.cooldownUntil);
      const shot = await M3.emitAck('shoot', { scannedText: qrFor(I1.num) });
      assert.strictEqual(shot.ok, true);
      assert.strictEqual(shot.result, 'killed');
      await I1.waitState((s) => s.me.alive === false && !!s.me.pickup, 3000, 'nueva pistola caída');
      assert.strictEqual(I1.state.phase, 'playing');
      assert.strictEqual(I1.state.players.find((p) => p.num === I1.num).role, 'sheriff');
      const newText = I1.state.me.pickup.text;
      assert.notStrictEqual(newText, roles3.pickupText, 'el QR de pistola debe ser nuevo');
      assert.notStrictEqual(I1.state.gun.byNum, S3.num);
      assert.strictEqual(I1.state.gun.byNum, I1.num);

      // El QR viejo del primer sheriff ya no sirve.
      const old = await I2.emitAck('pickupGun', { scannedText: roles3.pickupText });
      assert.strictEqual(old.ok, false);

      // El segundo inocente recoge la nueva pistola.
      const pick2 = await I2.emitAck('pickupGun', { scannedText: newText });
      assert.strictEqual(pick2.ok, true);
      await I2.waitState((s) => s.me.role === 'sheriff' && s.gun.pending === false);
      assert.strictEqual(I1.state.me.pickup, null);
      roles3.lastSheriff = I2;
    });

    await step('El último sheriff recarga 3 s y elimina al asesino', async () => {
      const I2 = roles3.lastSheriff;
      const M3 = roles3.murderer;
      const early = await I2.emitAck('shoot', { scannedText: qrFor(M3.num) });
      assert.strictEqual(early.ok, false);
      assert.strictEqual(early.code, 'cooldown');
      await waitUntilReady(I2, I2.state.me.cooldownUntil);
      const res = await I2.emitAck('shoot', { scannedText: qrFor(M3.num) });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'win');
      for (const c of [A, B, C, D]) {
        await c.waitState((s) => s.phase === 'ended' && s.winner === 'good' && s.roundId === 3, 3000, 'fin ronda 3');
      }
    });

    console.log('\n== Reconexión, salida y límites de sala ==');
    await step('Un jugador que recarga la página recupera su sesión (mismo número y estado)', async () => {
      const victim = IB;
      victim.close();
      await sleep(120);
      const again = await newClient('IB-reconectado');
      again.playerId = victim.playerId;
      again.socket.playerId = victim.playerId;
      const res = await again.rejoin(code);
      assert.strictEqual(res.rejoined, true);
      assert.strictEqual(res.num, victim.num);
      assert.strictEqual(again.state.phase, 'ended');
      assert.strictEqual(again.state.me.id, victim.playerId);
      assert(again.state.players.find((p) => p.num === victim.num).connected, 'debe figurar conectado');
    });

    await step('Tras terminar, un jugador nuevo no puede entrar y el host sí puede reiniciar', async () => {
      const Z = await newClient('Z');
      const late = await Z.emitAck('joinRoom', { code, num: 5, name: 'Tarde' });
      assert.strictEqual(late.ok, false);
      assert(late.message.includes('terminó') || late.message.includes('en curso'));
      Z.close();

      // El host (A) inicia otra ronda con los conectados; si faltan, debe avisar.
      const res = await A.emitAck('startGame', {});
      if (res.ok) {
        assert(res.ok);
        for (const c of clients.filter((c) => c.state && c.state.connected !== false && c.socket && c.socket.connected)) {
          if (c.state.code === code) await c.waitState((s) => s.phase === 'reveal' && s.roundId === 4, 3000, 'revelación ronda 4');
        }
      } else {
        assert(res.message.includes('al menos'), 'mensaje inesperado: ' + res.message);
      }
    });

    await step('Sala llena: 5 jugadores como máximo con números únicos', async () => {
      const c = [];
      for (let i = 0; i < 5; i++) c.push(await newClient('L' + i));
      const code2 = await c[0].create(1, 'Uno');
      for (let i = 1; i < 5; i++) await c[i].join(code2, i + 1, `Jugador ${i + 1}`);
      await c[0].waitState((s) => s.players.length === 5);
      const extra = await newClient('Lextra');
      const res = await extra.emitAck('joinRoom', { code: code2, num: 1, name: 'Sobra' });
      assert.strictEqual(res.ok, false);
      const peek = await extra.emitAck('peekRoom', { code: code2 });
      assert.strictEqual(peek.players.length, 5);
      for (const cl of [...c, extra]) cl.close();
    });

    console.log(`\n✅ ${passed} comprobaciones superadas.`);
  } catch (err) {
    console.error('\n❌ La prueba ha fallado.');
    console.error('--- Log del servidor ---\n' + serverLog);
    throw err;
  } finally {
    for (const c of clients) c.close();
    child.kill();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
