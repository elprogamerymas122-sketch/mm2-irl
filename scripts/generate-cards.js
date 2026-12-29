'use strict';

/**
 * Genera las 5 insignias reutilizables (Jugador 1..5) en public/insignias/.
 * Los QR son fijos: mm2://player/1 ... mm2://player/5
 * Se imprimen una vez (ver /insignias.html) y sirven para todas las partidas.
 */

const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');

const OUT_DIR = path.join(__dirname, '..', 'public', 'insignias');
const SLOTS = 5;

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (let n = 1; n <= SLOTS; n++) {
    const text = `mm2://player/${n}`;
    const opts = {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 720,
      color: { dark: '#000000', light: '#ffffff' },
    };
    const svg = await QRCode.toString(text, { ...opts, type: 'svg' });
    fs.writeFileSync(path.join(OUT_DIR, `jugador-${n}.svg`), svg, 'utf8');
    await QRCode.toFile(path.join(OUT_DIR, `jugador-${n}.png`), text, opts);
    console.log(`Jugador ${n} -> ${text}`);
  }
  console.log('Insignias generadas en', OUT_DIR);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
