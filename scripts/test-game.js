'use strict';

/**
 * Prueba automática de extremo a extremo:
 * arranca el servidor real y simula 5 móviles con socket.io-client.
 * Cubre: salas, roles secretos, registro facial (huella de 128 números),
 * recargas 2 s / 3 s, melee, poderes ofensivos del asesino (Instinto,
 * Cuchillo ardiente y Furia), escudo de 3 s, pistola caída recogida por
 * cuerpo, condiciones de victoria, reconexión y límites de sala.
 */

const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');
const { io } = require('socket.io-client');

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

function descriptorFor(seed) {
  const out = [];
  for (let i = 0; i < 128; i++) {
    const v = Math.sin(seed * 3.17 + i * 0.713) * 0.2 + Math.cos(seed * 0.91 + i * 0.37) * 0.08;
    out.push(Math.round(v * 1e6) / 1e6);
  }
  return out;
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

  async waitState(pred, timeout = 5000, desc = 'estado') {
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

  async rejoin(code, name = '') {
    const res = await this.emitAck('joinRoom', { code, playerId: this.playerId, name });
    assert.strictEqual(res.ok, true, `rejoin falló: ${JSON.stringify(res)}`);
    await this.waitState((s) => s.code === code && s.me.id === this.playerId);
    return res;
  }

  close() {
    if (this.socket) this.socket.close();
  }
}

/** Comprueba que no se filtren roles, tokens ni estado privado. */
function assertNoHiddenLeak(state, label) {
  if (state.phase !== 'ended') {
    for (const p of state.players) {
      if (p.alive) assert.strictEqual(p.role, null, `${label}: rol filtrado de J${p.num} vivo`);
    }
  }
  const raw = JSON.stringify(state);
  for (const forbidden of ['pickupToken', 'pickupQr', 'qrToken', 'mm2://player', 'mm2://pickup']) {
    assert(!raw.includes(forbidden), `${label}: ${forbidden} filtrado`);
  }
  if (state.me.role !== 'murderer') {
    assert.strictEqual(state.me.powers, null, `${label}: poderes filtrados a no-asesino`);
    assert.strictEqual(state.me.instinct, null, `${label}: instinto filtrado a no-asesino`);
    assert(!raw.includes('"sheriffNum"'), `${label}: sheriff revelado a no-asesino`);
  }
  if (state.phase === 'lobby' || state.phase === 'ended') {
    for (const p of state.players) {
      assert.strictEqual(p.faceDescriptor, null, `${label}: huella facial enviada fuera de ronda`);
    }
  }
}

async function waitUntilReady(client, targetUntil) {
  const srvNow = client.state ? client.state.now : Date.now();
  const wallNow = Date.now();
  const targetLocal = wallNow + (targetUntil - srvNow);
  const wait = targetLocal - Date.now();
  if (wait > 0) await sleep(wait + 110);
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
    console.log('\n== Archivos estáticos: AR, modelos y sin QR ==');
    await step('La web sirve la app AR y ya no sirve QR ni insignias', async () => {
      const index = await fetch(`${BASE}/`);
      assert.strictEqual(index.status, 200);
      const html = await index.text();
      assert(html.includes('MM2') && html.includes('/app.js') && html.includes('/socket.io/socket.io.js'));
      assert(html.includes('id="arCanvas"') && html.includes('id="faceReg"'));
      assert(!html.includes('jsQR') && !html.includes('insignias'), 'no deben quedar restos de QR');
      const app = await (await fetch(`${BASE}/app.js`)).text();
      assert(app.includes('/vendor/tf.min.js') && app.includes('/vendor/face-api.js') && app.includes('/models/coco-ssd/model.json'));
      assert(!app.includes('jsQR'), 'app.js no debe usar jsQR');
      for (const url of ['/insignias.html', '/vendor/jsQR.js', '/insignias/jugador-1.png']) {
        const r = await fetch(`${BASE}${url}`);
        assert.strictEqual(r.status, 404, `${url} debería estar eliminado`);
      }
    });

    await step('Librerías y modelos de visión se sirven desde la propia web', async () => {
      for (const url of ['/vendor/tf.min.js', '/vendor/coco-ssd.min.js', '/vendor/face-api.js']) {
        const r = await fetch(`${BASE}${url}`, { method: 'HEAD' });
        assert.strictEqual(r.status, 200, `${url} no se sirve`);
      }
      const model = await fetch(`${BASE}/models/coco-ssd/model.json`);
      assert.strictEqual(model.status, 200);
      const mj = await model.json();
      const shards = mj.weightsManifest.flatMap((g) => g.paths);
      assert(shards.length > 0, 'model.json sin shards');
      for (const shard of shards) {
        const r = await fetch(`${BASE}/models/coco-ssd/${shard}`, { method: 'HEAD' });
        assert.strictEqual(r.status, 200, `shard ${shard} no se sirve`);
      }
      for (const f of [
        'tiny_face_detector_model-weights_manifest.json',
        'tiny_face_detector_model.bin',
        'face_landmark_68_model-weights_manifest.json',
        'face_landmark_68_model.bin',
        'face_recognition_model-weights_manifest.json',
        'face_recognition_model.bin',
      ]) {
        const r = await fetch(`${BASE}/models/face-api/${f}`, { method: 'HEAD' });
        assert.strictEqual(r.status, 200, `${f} no se sirve`);
      }
    });

    console.log('\n== Salas, lobby y registro facial ==');
    const A = await newClient('A');
    const B = await newClient('B');
    const C = await newClient('C');
    const D = await newClient('D');
    const E = await newClient('E');
    const all = [A, B, C, D, E];
    const face = new Map();
    let code;

    await step('5 jugadores crean/entran en una sala con su número fijo', async () => {
      code = await A.create(1, 'Ana');
      assert.match(code, /^[A-Z0-9]{4}$/);
      await B.join(code, 2, 'Beto');
      await C.join(code, 3, 'Carla');
      await D.join(code, 4, 'Dani');
      await E.join(code, 5, 'Eva');
      const st = A.state;
      assert.deepStrictEqual(st.players.map((p) => p.num), [1, 2, 3, 4, 5]);
      assert.strictEqual(st.phase, 'lobby');
      assert.strictEqual(st.me.isHost, true);
      assert.strictEqual(B.state.me.isHost, false);
      assert.strictEqual(st.settings.murdererCooldownMs, 2000);
      assert.strictEqual(st.settings.sheriffCooldownMs, 3000);
      for (const c of all) {
        assert.strictEqual(c.state.me.role, null);
        assert(c.state.players.every((p) => p.role === null && p.hasFace === false && p.faceDescriptor === null));
      }
    });

    await step('Un número ocupado se rechaza y peekRoom no filtra roles ni caras', async () => {
      const X = await newClient('X');
      const dup = await X.emitAck('joinRoom', { code, num: 3, name: 'Intruso' });
      assert.strictEqual(dup.ok, false);
      assert(dup.message.includes('ocupado'));
      const peek = await X.emitAck('peekRoom', { code });
      assert.strictEqual(peek.ok, true);
      assert.strictEqual(peek.phase, 'lobby');
      for (const p of peek.players) {
        assert(!('role' in p));
        assert(!('faceDescriptor' in p));
      }
      const bad = await X.emitAck('peekRoom', { code: 'ZZZZ' });
      assert.strictEqual(bad.ok, false);
      X.close();
    });

    await step('registerFace rechaza huellas inválidas (longitud, valores, ceros)', async () => {
      face.set(A, descriptorFor(1));
      const short = await A.emitAck('registerFace', { descriptor: face.get(A).slice(0, 127) });
      assert.strictEqual(short.ok, false);
      assert(short.message.includes('128'));
      const badVal = face.get(A).slice();
      badVal[10] = 'x';
      const r2 = await A.emitAck('registerFace', { descriptor: badVal });
      assert.strictEqual(r2.ok, false);
      const nanVal = face.get(A).slice();
      nanVal[20] = null;
      const r3 = await A.emitAck('registerFace', { descriptor: nanVal });
      assert.strictEqual(r3.ok, false);
      const zeros = await A.emitAck('registerFace', { descriptor: new Array(128).fill(0) });
      assert.strictEqual(zeros.ok, false);
      assert.strictEqual(A.state.me.hasFace, false);
    });

    await step('Cada jugador registra su huella facial y el lobby no recibe los números', async () => {
      const resA = await A.emitAck('registerFace', { descriptor: face.get(A) });
      assert.strictEqual(resA.ok, true);
      await A.waitState((s) => s.me.hasFace === true);
      assert.strictEqual(A.state.players.find((p) => p.num === 1).hasFace, true);
      assert.strictEqual(A.state.players.find((p) => p.num === 1).faceDescriptor, null);
      assert(!JSON.stringify(A.state).includes('"faceDescriptor":['), 'huella filtrada en lobby');
      let idx = 2;
      for (const c of [B, C, D, E]) {
        face.set(c, descriptorFor(idx));
        const res = await c.emitAck('registerFace', { descriptor: face.get(c) });
        assert.strictEqual(res.ok, true, `registerFace falló para ${c.label}`);
        await c.waitState((s) => s.me.hasFace === true);
        idx += 1;
      }
      for (const c of all) {
        await c.waitState((s) => s.players.every((p) => p.hasFace === true));
        assertNoHiddenLeak(c.state, 'lobby');
      }
      assert(A.state.events.some((e) => e.text.includes('registró su cara')));
    });

    await step('Iniciar partida: solo el host', async () => {
      const res = await B.emitAck('startGame', {});
      assert.strictEqual(res.ok, false);
      assert(res.message.includes('host'));
      const res2 = await A.emitAck('startGame', {});
      assert.strictEqual(res2.ok, true);
      for (const c of all) await c.waitState((s) => s.phase === 'reveal' && s.roundId === 1, 3000, 'revelación');
    });

    let murderer, sheriff, innocents;
    await step('Reparto secreto: 1 asesino, 1 sheriff, 3 inocentes; caras solo durante la ronda', async () => {
      const byRole = { murderer: [], sheriff: [], innocent: [] };
      for (const c of all) {
        const role = c.state.me.role;
        assert(role in byRole, `rol inválido: ${role}`);
        byRole[role].push(c);
        assert.strictEqual(c.state.phase, 'reveal');
        assert(c.state.revealEndsAt > c.state.now, 'debe haber cuenta atrás de revelación');
        for (const p of c.state.players) {
          assert.strictEqual(p.role, null, 'rol ajeno filtrado en revelación');
          assert(Array.isArray(p.faceDescriptor) && p.faceDescriptor.length === 128, 'huella no disponible en revelación');
        }
        assertNoHiddenLeak(c.state, `revelación ${c.label}`);
      }
      assert.strictEqual(byRole.murderer.length, 1);
      assert.strictEqual(byRole.sheriff.length, 1);
      assert.strictEqual(byRole.innocent.length, 3);
      murderer = byRole.murderer[0];
      sheriff = byRole.sheriff[0];
      innocents = byRole.innocent;
      assert(murderer.state.me.powers && murderer.state.me.powers.instinct.used === false);
      assert.strictEqual(sheriff.state.me.powers, null);
      console.log(`      roles -> asesino: J${murderer.num}, sheriff: J${sheriff.num}, inocentes: J${innocents.map((c) => c.num).join(', ')}`);
    });

    await step('Se puede actualizar la cara durante la revelación; el host salta y empieza la ronda', async () => {
      face.set(A, descriptorFor(99)); // A actualiza su huella
      const upd = await A.emitAck('registerFace', { descriptor: face.get(A) });
      assert.strictEqual(upd.ok, true);
      const res = await A.emitAck('skipReveal', {});
      assert.strictEqual(res.ok, true);
      for (const c of all) await c.waitState((s) => s.phase === 'playing' && s.roundId === 1, 3000, 'juego');
      assert.strictEqual(murderer.state.me.role, 'murderer');
      const mcd = murderer.state.me.cooldownUntil - murderer.state.now;
      assert(mcd > 1400 && mcd <= 2050, `recarga inicial del asesino inesperada: ${mcd}`);
      const scd = sheriff.state.me.cooldownUntil - sheriff.state.now;
      assert(scd > 2500 && scd <= 3050, `recarga inicial del sheriff inesperada: ${scd}`);
      for (const c of all) assertNoHiddenLeak(c.state, 'playing r1');
    });

    const [I1, I2, I3] = innocents;

    console.log('\n== Ronda 1: asesino (cuchillo 2 s, melee, Furia), escudo y victoria del asesino ==');
    await step('Ataques inválidos: a uno mismo, objetivo inexistente, tipo falso, melee sin cercanía y rol sin arma', async () => {
      await waitUntilReady(murderer, murderer.state.me.cooldownUntil);
      const self = await murderer.emitAck('attack', { targetNum: murderer.num, attack: 'throw' });
      assert.strictEqual(self.ok, false);
      assert(self.message.includes('ti mismo'));
      const badSlot = await murderer.emitAck('attack', { targetNum: 9, attack: 'throw' });
      assert.strictEqual(badSlot.ok, false);
      const badType = await murderer.emitAck('attack', { targetNum: I1.num, attack: 'kick' });
      assert.strictEqual(badType.ok, false);
      assert(badType.message.includes('Tipo de ataque'));
      const far = await murderer.emitAck('attack', { targetNum: I1.num, attack: 'melee' });
      assert.strictEqual(far.ok, false);
      assert.strictEqual(far.code, 'far');
      assert(far.message.includes('cerca'));
      const innoAttack = await I1.emitAck('attack', { targetNum: sheriff.num });
      assert.strictEqual(innoAttack.ok, false);
      assert(innoAttack.message.includes('asesino y el sheriff'));
      const innoPower = await I1.emitAck('usePower', { power: 'instinct' });
      assert.strictEqual(innoPower.ok, false);
      assert(innoPower.message.includes('Solo el asesino'));
      const sheriffPower = await sheriff.emitAck('usePower', { power: 'frenzy' });
      assert.strictEqual(sheriffPower.ok, false);
      const regPlaying = await I1.emitAck('registerFace', { descriptor: descriptorFor(50) });
      assert.strictEqual(regPlaying.ok, false, 'no se debe registrar cara en juego');
      const innoShield = await I1.emitAck('activateShield', {});
      assert.strictEqual(innoShield.ok, true);
    });

    await step('El escudo de 3 s bloquea el cuchillo del asesino y se consume', async () => {
      const res = await murderer.emitAck('attack', { targetNum: I1.num, attack: 'throw' });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'blocked');
      assert.strictEqual(res.attack, 'throw');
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

    await step('Recarga normal del asesino: 2 s (ataque inmediato rechazado)', async () => {
      const res = await murderer.emitAck('attack', { targetNum: I2.num, attack: 'throw' });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'cooldown');
      assert(res.remaining > 1000 && res.remaining <= 2000, `remaining inesperado: ${res.remaining}`);
    });

    await step('Furia: reduce la recarga a 0,6 s durante 8 s y es de un solo uso', async () => {
      const before = murderer.state.me.cooldownUntil - murderer.state.now;
      assert(before > 1000, 'debería estar recargando antes de Furia');
      const act = await murderer.emitAck('usePower', { power: 'frenzy' });
      assert.strictEqual(act.ok, true);
      await murderer.waitState((s) => s.me.powers.frenzy.activeUntil > s.now && s.me.powers.frenzy.used === true);
      const rem = murderer.state.me.cooldownUntil - murderer.state.now;
      assert(rem > 0 && rem <= 650, `recarga con Furia inesperada: ${rem}`);
      assert(murderer.state.events.some((e) => e.type === 'power' && e.text.includes('FURIA')));
      const again = await murderer.emitAck('usePower', { power: 'frenzy' });
      assert.strictEqual(again.ok, false);
      assert(again.message.includes('Ya usaste'));
      const early = await murderer.emitAck('attack', { targetNum: I2.num, attack: 'throw' });
      assert.strictEqual(early.ok, false);
      assert.strictEqual(early.code, 'cooldown');
      assert(early.remaining <= 650, `remaining con Furia inesperado: ${early.remaining}`);
    });

    await step('Con Furia el asesino lanza un cuchillo cada ~0,6 s y mata a un inocente sin escudo', async () => {
      await waitUntilReady(murderer, murderer.state.me.cooldownUntil);
      const res = await murderer.emitAck('attack', { targetNum: I2.num, attack: 'throw' });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'killed');
      assert.strictEqual(res.attack, 'throw');
      await I2.waitState((s) => s.me.alive === false);
      const pub = murderer.state.players.find((p) => p.num === I2.num);
      assert.strictEqual(pub.alive, false);
      assert.strictEqual(pub.role, 'innocent');
      assert(murderer.state.events.some((e) => e.text.includes('lanzó un cuchillo') && e.text.includes(`Jugador ${I2.num}`)));
      assert(murderer.state.events.some((e) => e.text.includes(`Jugador ${I2.num}`) && e.text.includes('Era INOCENTE')));
      await murderer.waitToast('era INOCENTE');
      await I2.waitToast('Has muerto');
      const cd = murderer.state.me.cooldownUntil - murderer.state.now;
      assert(cd > 0 && cd <= 650, `recarga tras ataque con Furia inesperada: ${cd}`);
    });

    await step('Melee: el asesino apuñala de cerca (close: true) y también respeta la recarga de Furia', async () => {
      await waitUntilReady(murderer, murderer.state.me.cooldownUntil);
      const res = await murderer.emitAck('attack', { targetNum: I1.num, attack: 'melee', close: true });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'killed');
      assert.strictEqual(res.attack, 'melee');
      await I1.waitState((s) => s.me.alive === false);
      assert(murderer.state.events.some((e) => e.text.includes('apuñaló') && e.text.includes(`Jugador ${I1.num}`)));
      await murderer.waitToast('Has apuñalado');
      const cd = murderer.state.me.cooldownUntil - murderer.state.now;
      assert(cd > 0 && cd <= 650, `recarga tras melee inesperada: ${cd}`);
    });

    await step('No se puede atacar a un muerto ni un muerto puede atacar', async () => {
      await waitUntilReady(murderer, murderer.state.me.cooldownUntil);
      const deadTarget = await murderer.emitAck('attack', { targetNum: I2.num, attack: 'throw' });
      assert.strictEqual(deadTarget.ok, false);
      assert(deadTarget.message.includes('ya está eliminado'));
      const deadShoot = await I2.emitAck('attack', { targetNum: I3.num, attack: 'throw' });
      assert.strictEqual(deadShoot.ok, false);
      assert(deadShoot.message.includes('muerto'));
    });

    await step('El asesino elimina al tercer inocente y después al sheriff: gana el asesino', async () => {
      let res = await murderer.emitAck('attack', { targetNum: I3.num, attack: 'throw' });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'killed');
      await I3.waitState((s) => s.me.alive === false);
      await waitUntilReady(murderer, murderer.state.me.cooldownUntil);
      res = await murderer.emitAck('attack', { targetNum: sheriff.num, attack: 'throw' });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'ended');
      for (const c of all) {
        await c.waitState((s) => s.phase === 'ended' && s.winner === 'murderer' && s.roundId === 1, 3000, 'fin ganador asesino');
      }
      const st = A.state;
      assert(st.endReason.length > 0);
      assert.deepStrictEqual(st.players.map((p) => p.role).sort(), ['innocent', 'innocent', 'innocent', 'murderer', 'sheriff']);
      assert.strictEqual(st.gun.pending, false);
      assert(st.events.some((e) => e.type === 'win' && e.text.includes('Gana el asesino')));
      for (const c of all) assertNoHiddenLeak(c.state, 'ended r1');
    });

    console.log('\n== Ronda 2: Instinto, Cuchillo ardiente, error del sheriff y pistola caída por cuerpo ==');
    let roles2;

    await step('Nueva ronda: se reasignan roles, se reinician poderes y las caras siguen registradas', async () => {
      const res = await A.emitAck('startGame', {});
      assert.strictEqual(res.ok, true);
      for (const c of all) await c.waitState((s) => s.phase === 'reveal' && s.roundId === 2, 3000, 'revelación ronda 2');
      const skip = await A.emitAck('skipReveal', {});
      assert.strictEqual(skip.ok, true);
      for (const c of all) await c.waitState((s) => s.phase === 'playing' && s.roundId === 2, 3000, 'juego ronda 2');
      roles2 = {
        murderer: all.find((c) => c.state.me.role === 'murderer'),
        sheriff: all.find((c) => c.state.me.role === 'sheriff'),
        innocents: all.filter((c) => c.state.me.role === 'innocent'),
      };
      assert(roles2.murderer && roles2.sheriff && roles2.innocents.length === 3);
      assert(A.state.players.every((p) => p.alive === true), 'todos deben revivir');
      assert.strictEqual(A.state.gun.dropped, false);
      const M2 = roles2.murderer;
      assert.deepStrictEqual(M2.state.me.powers.instinct, { used: false, activeUntil: 0 });
      assert.deepStrictEqual(M2.state.me.powers.flame, { used: false, armed: false });
      assert.deepStrictEqual(M2.state.me.powers.frenzy, { used: false, activeUntil: 0 });
      for (const c of all) assert(c.state.players.every((p) => p.hasFace && Array.isArray(p.faceDescriptor)));
      console.log(`      roles -> asesino: J${M2.num}, sheriff: J${roles2.sheriff.num}, inocentes: J${roles2.innocents.map((c) => c.num).join(', ')}`);
    });

    const M2 = roles2.murderer;
    const S2 = roles2.sheriff;
    const [IA, IB, IC] = roles2.innocents;

    await step('Instinto revela el sheriff solo al asesino durante 10 s y no se filtra a los demás', async () => {
      const bad = await M2.emitAck('usePower', { power: 'shield' });
      assert.strictEqual(bad.ok, false);
      assert(bad.message.includes('Poder no válido'));
      const res = await M2.emitAck('usePower', { power: 'instinct' });
      assert.strictEqual(res.ok, true);
      await M2.waitState((s) => !!s.me.instinct && s.me.instinct.sheriffNum === S2.num);
      assert(M2.state.me.instinct.until - M2.state.now > 9000, 'Instinto debe durar ~10 s');
      assert.strictEqual(M2.state.me.powers.instinct.used, true);
      await M2.waitToast(`el sheriff es Jugador ${S2.num}`);
      assert(M2.state.events.some((e) => e.type === 'power' && e.text.includes('INSTINTO')));
      assertNoHiddenLeak(M2.state, 'instinto asesino');
      for (const c of [S2, IA, IB, IC]) {
        await c.waitState((s) => s.me.instinct === null);
        assertNoHiddenLeak(c.state, `instinto ${c.label}`);
      }
      const again = await M2.emitAck('usePower', { power: 'instinct' });
      assert.strictEqual(again.ok, false);
      assert(again.message.includes('Ya usaste'));
    });

    await step('Cuchillo ardiente atraviesa el escudo del inocente y se consume en el ataque', async () => {
      const shield = await IA.emitAck('activateShield', {});
      assert.strictEqual(shield.ok, true);
      await IA.waitState((s) => s.me.shieldUntil > s.now);
      const arm = await M2.emitAck('usePower', { power: 'flame' });
      assert.strictEqual(arm.ok, true);
      await M2.waitState((s) => s.me.powers.flame.armed === true && s.me.powers.flame.used === true);
      assert(M2.state.events.some((e) => e.type === 'power' && e.text.includes('CUCHILLO ARDIENTE')));
      for (const c of [S2, IB]) assertNoHiddenLeak(c.state, 'cuchillo armado');
      await waitUntilReady(M2, M2.state.me.cooldownUntil);
      const res = await M2.emitAck('attack', { targetNum: IA.num, attack: 'throw' });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'killed');
      assert.strictEqual(res.flame, true);
      await IA.waitState((s) => s.me.alive === false && s.me.shieldUntil === 0);
      await M2.waitState((s) => s.me.powers.flame.armed === false && s.me.powers.flame.used === true);
      await IA.waitToast('atravesado por el cuchillo ardiente');
      assert(M2.state.events.some((e) => e.text.includes('cuchillo ardiente') && e.text.includes('atravesó el escudo')));
      const reuse = await M2.emitAck('usePower', { power: 'flame' });
      assert.strictEqual(reuse.ok, false);
    });

    await step('El sheriff dispara a un inocente: ambos mueren y la pistola cae junto a su cuerpo (sin QR)', async () => {
      await waitUntilReady(S2, S2.state.me.cooldownUntil);
      const res = await S2.emitAck('attack', { targetNum: IB.num });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'sheriff-down');
      await S2.waitState((s) => s.me.alive === false, 3000, 'sheriff muerto');
      await IB.waitState((s) => s.me.alive === false);
      const st = S2.state;
      assert.strictEqual(st.phase, 'playing', 'la partida debe continuar (queda un inocente vivo)');
      assert.strictEqual(st.players.find((p) => p.num === IB.num).alive, false);
      assert.strictEqual(st.players.find((p) => p.num === IB.num).role, 'innocent');
      assert.strictEqual(st.players.find((p) => p.num === S2.num).alive, false);
      assert.strictEqual(st.players.find((p) => p.num === S2.num).role, 'sheriff');
      assert.strictEqual(st.gun.pending, true);
      assert.strictEqual(st.gun.byNum, S2.num);
      assert.strictEqual(st.gun.byName, S2.state.players.find((p) => p.num === S2.num).name);
      assert.strictEqual(st.me.pickup, undefined, 'ya no debe existir QR de recogida');
      assert(st.events.some((e) => e.type === 'gun' && e.text.includes('PISTOLA CAÍDA') && e.text.includes('cuerpo')));
      assert(st.events.some((e) => e.text.includes('disparó a un inocente') && e.text.includes('muere')));
      await S2.waitToast('Mueres y sueltas la pistola');
      for (const c of all) {
        await c.waitState((s) => s.gun.pending === true && s.gun.byNum === S2.num, 3000, 'pistola caída visible');
        assertNoHiddenLeak(c.state, `pistola caída ${c.label}`);
        assert(!JSON.stringify(c.state).includes('"pickup"'), 'campo pickup obsoleto en estado');
      }
      await M2.waitState((s) => s.me.instinct === null, 2000, 'instinto sin sheriff vivo');
    });

    await step('Recogida inválida: muerto, asesino o cuerpo equivocado no pueden coger la pistola', async () => {
      const dead = await IB.emitAck('pickupGun', { targetNum: S2.num });
      assert.strictEqual(dead.ok, false);
      assert(dead.message.includes('muerto'));
      const murdererTry = await M2.emitAck('pickupGun', { targetNum: S2.num });
      assert.strictEqual(murdererTry.ok, false);
      assert(murdererTry.message.includes('El asesino no puede'));
      const wrong = await IC.emitAck('pickupGun', { targetNum: IA.num });
      assert.strictEqual(wrong.ok, false);
      assert(wrong.message.includes('Esa no es la pistola caída'));
      assert(wrong.message.includes(`Jugador ${S2.num}`), 'debe indicar el cuerpo correcto');
      const badBody = await IC.emitAck('pickupGun', { targetNum: 9 });
      assert.strictEqual(badBody.ok, false);
      assert(badBody.message.includes('Cuerpo no válido'));
      const sheriffAgain = await S2.emitAck('pickupGun', { targetNum: S2.num });
      assert.strictEqual(sheriffAgain.ok, false);
      assert.strictEqual(IC.state.me.role, 'innocent');
    });

    await step('El inocente apunta al cuerpo del sheriff caído y recoge la pistola (recarga 3 s)', async () => {
      const res = await IC.emitAck('pickupGun', { targetNum: S2.num });
      assert.strictEqual(res.ok, true);
      await IC.waitState((s) => s.me.role === 'sheriff' && s.gun.pending === false);
      assert.strictEqual(IC.state.me.alive, true);
      const cd = IC.state.me.cooldownUntil - IC.state.now;
      assert(cd > 2500 && cd <= 3050, `recarga del nuevo sheriff inesperada: ${cd}`);
      assert.strictEqual(IC.state.players.find((p) => p.num === IC.num).role, null, 'el rol del sheriff vivo sigue oculto');
      await S2.waitState((s) => s.gun.pickedUpByNum === IC.num, 3000, 'recogida visible en el móvil del sheriff muerto');
      assert.strictEqual(S2.state.gun.pickedUpByNum, IC.num);
      assert(S2.state.events.some((e) => e.type === 'sheriff' && e.text.includes(`Jugador ${IC.num}`) && e.text.includes('ahora es SHERIFF')));
      await IC.waitToast('Ahora eres SHERIFF');
      const reuse = await S2.emitAck('pickupGun', { targetNum: S2.num });
      assert.strictEqual(reuse.ok, false);
      assert(reuse.message.includes('muerto') || reuse.message.includes('ya no está disponible'));
    });

    await step('El nuevo sheriff no puede disparar durante su recarga y luego elimina al asesino', async () => {
      const early = await IC.emitAck('attack', { targetNum: M2.num });
      assert.strictEqual(early.ok, false);
      assert.strictEqual(early.code, 'cooldown');
      assert(early.remaining > 0 && early.remaining <= 3000);
      await waitUntilReady(IC, IC.state.me.cooldownUntil);
      const res = await IC.emitAck('attack', { targetNum: M2.num });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'win');
      for (const c of all) {
        await c.waitState((s) => s.phase === 'ended' && s.winner === 'good' && s.roundId === 2, 3000, 'fin ganador bueno');
      }
      const st = IC.state;
      assert.strictEqual(st.players.find((p) => p.num === M2.num).alive, false);
      assert.strictEqual(st.players.find((p) => p.num === M2.num).role, 'murderer');
      assert(st.events.some((e) => e.type === 'win' && e.text.includes('Gana el bando bueno')));
      assert(M2.state.events.some((e) => e.text.includes('Era ASESINO')));
    });

    console.log('\n== Ronda 3: el asesino mata al sheriff y la pistola pasa de cuerpo en cuerpo ==');
    const roles3 = {};

    await step('El asesino elimina al sheriff: la partida sigue y la pistola queda junto a su cuerpo', async () => {
      const res = await A.emitAck('startGame', {});
      assert.strictEqual(res.ok, true);
      for (const c of all) await c.waitState((s) => s.phase === 'reveal' && s.roundId === 3, 3000, 'revelación ronda 3');
      const skip = await A.emitAck('skipReveal', {});
      assert.strictEqual(skip.ok, true);
      for (const c of all) await c.waitState((s) => s.phase === 'playing' && s.roundId === 3, 3000, 'juego ronda 3');
      roles3.murderer = all.find((c) => c.state.me.role === 'murderer');
      roles3.sheriff = all.find((c) => c.state.me.role === 'sheriff');
      roles3.innocents = all.filter((c) => c.state.me.role === 'innocent');
      const M3 = roles3.murderer;
      const S3 = roles3.sheriff;
      console.log(`      roles -> asesino: J${M3.num}, sheriff: J${S3.num}, inocentes: J${roles3.innocents.map((c) => c.num).join(', ')}`);

      await waitUntilReady(M3, M3.state.me.cooldownUntil);
      const shot = await M3.emitAck('attack', { targetNum: S3.num, attack: 'throw' });
      assert.strictEqual(shot.ok, true);
      assert.strictEqual(shot.result, 'killed');
      await S3.waitState((s) => s.me.alive === false && s.gun.pending === true, 3000, 'pistola caída del sheriff asesinado');
      assert.strictEqual(S3.state.phase, 'playing', 'la partida debe continuar');
      assert.strictEqual(S3.state.gun.byNum, S3.num);
      assert(S3.state.events.some((e) => e.type === 'gun' && e.text.includes('PISTOLA CAÍDA')));
      roles3.firstBody = S3.num;
    });

    await step('Un inocente recoge la pistola del primer cuerpo y, al morir como sheriff, la suelta en su cuerpo', async () => {
      const [I1, I2, I3] = roles3.innocents;
      const M3 = roles3.murderer;
      const pick = await I1.emitAck('pickupGun', { targetNum: roles3.firstBody });
      assert.strictEqual(pick.ok, true);
      await I1.waitState((s) => s.me.role === 'sheriff' && s.gun.pending === false);

      await waitUntilReady(M3, M3.state.me.cooldownUntil);
      const shot = await M3.emitAck('attack', { targetNum: I1.num, attack: 'throw' });
      assert.strictEqual(shot.ok, true);
      assert.strictEqual(shot.result, 'killed');
      await I1.waitState((s) => s.me.alive === false && s.gun.pending === true, 3000, 'nueva pistola caída');
      assert.strictEqual(I1.state.phase, 'playing');
      assert.strictEqual(I1.state.gun.byNum, I1.num, 'la pistola debe caer en el cuerpo del nuevo sheriff');
      assert(I1.state.gun.byNum !== roles3.firstBody);

      // El cuerpo antiguo ya no tiene la pistola.
      const old = await I2.emitAck('pickupGun', { targetNum: roles3.firstBody });
      assert.strictEqual(old.ok, false);
      assert(old.message.includes(`Jugador ${I1.num}`), 'debe redirigir al cuerpo actual');

      // El segundo inocente recoge la nueva pistola.
      const pick2 = await I2.emitAck('pickupGun', { targetNum: I1.num });
      assert.strictEqual(pick2.ok, true);
      await I2.waitState((s) => s.me.role === 'sheriff' && s.gun.pending === false);
      roles3.lastSheriff = I2;
      roles3.thirdInnocent = I3;
    });

    await step('El último sheriff recarga 3 s y elimina al asesino', async () => {
      const last = roles3.lastSheriff;
      const M3 = roles3.murderer;
      const early = await last.emitAck('attack', { targetNum: M3.num });
      assert.strictEqual(early.ok, false);
      assert.strictEqual(early.code, 'cooldown');
      await waitUntilReady(last, last.state.me.cooldownUntil);
      const res = await last.emitAck('attack', { targetNum: M3.num });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.result, 'win');
      for (const c of all) {
        await c.waitState((s) => s.phase === 'ended' && s.winner === 'good' && s.roundId === 3, 3000, 'fin ronda 3');
      }
      for (const c of all) assertNoHiddenLeak(c.state, 'ended r3');
    });

    console.log('\n== Reconexión, salida y límites de sala ==');
    let reconnected;
    await step('Un jugador que recarga la página recupera su sesión (mismo número, cara y estado)', async () => {
      const victim = roles3.lastSheriff;
      victim.close();
      await sleep(150);
      reconnected = await newClient('reconectado');
      reconnected.playerId = victim.playerId;
      reconnected.socket.playerId = victim.playerId;
      const res = await reconnected.rejoin(code);
      assert.strictEqual(res.rejoined, true);
      assert.strictEqual(res.num, victim.num);
      assert.strictEqual(reconnected.state.phase, 'ended');
      assert.strictEqual(reconnected.state.me.id, victim.playerId);
      assert.strictEqual(reconnected.state.me.hasFace, true);
      assert(reconnected.state.players.find((p) => p.num === victim.num).connected, 'debe figurar conectado');
      assert(Array.isArray(reconnected.state.players.find((p) => p.num === victim.num).faceDescriptor) === false);
    });

    await step('Tras terminar, un jugador nuevo no puede entrar y el host sí puede reiniciar', async () => {
      const Z = await newClient('Z');
      const late = await Z.emitAck('joinRoom', { code, num: 1, name: 'Tarde' });
      assert.strictEqual(late.ok, false);
      assert(late.message.includes('terminó') || late.message.includes('en curso'));
      Z.close();

      const res = await A.emitAck('startGame', {});
      assert.strictEqual(res.ok, true, 'el host debería poder iniciar la ronda 4');
      for (const c of all.filter((cl) => cl !== roles3.lastSheriff)) {
        await c.waitState((s) => s.phase === 'reveal' && s.roundId === 4, 3000, 'revelación ronda 4');
      }
      await reconnected.waitState((s) => s.phase === 'reveal' && s.roundId === 4, 3000, 'revelación ronda 4 (reconectado)');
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
