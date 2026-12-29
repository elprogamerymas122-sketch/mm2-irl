# 🔪 MM2 IRL — Asesino, Sheriff e Inocente en la vida real

Web móvil (PWA) para jugar a **Murder Mystery 2 en la vida real**. Se crea una sala, se comparte un código de 4 caracteres y cada móvil recibe en secreto su rol. La cámara del móvil es el arma: para matar hay que **apuntar al QR** de la víctima (insignias impresas una sola vez, **Jugador 1 a 5**) y pulsar **DISPARAR**.

- **Jugadores:** de 3 a 5 por sala (pensado para grupos de 5).
- **Roles:** 1 asesino, 1 sheriff, el resto inocentes (se reasignan cada ronda).
- **Recargas:** asesino **1 s**, sheriff **3 s**.
- **Escudo:** cada inocente tiene **un escudo de 3 s** (un solo uso).
- **Pistola caída:** si muere el sheriff, su móvil muestra un QR temporal; un inocente debe ir a ese móvil y escanearlo para recoger la pistola y ser el nuevo sheriff.

---

## 1. Arrancar en local

Requisitos: Node.js 18 o superior.

```bash
npm install
npm start
```

Abre `http://localhost:3000` en el ordenador. Las salas viven en memoria: si reinicias el servidor, se pierden las salas abiertas.

Para desarrollo con recarga automática: `npm run dev`.

## 2. Imprimir las insignias (una sola vez) 🖨️

Con el servidor arrancado, abre **`http://localhost:3000/insignias.html`** y pulsa **Imprimir (A4, escala 100%)**.

- Salen las **5 tarjetas** (Jugador 1 a Jugador 5) en una sola hoja A4. Se recortan y sirven **para todas las partidas**.
- Los QR son fijos: `mm2://player/1` … `mm2://player/5`. No hay que imprimir nada nuevo nunca más.
- También hay PNG individuales en `public/insignias/jugador-1.png` … `jugador-5.png` (y SVG).
- Si no tienes las tarjetas a mano, cada jugador ve su misma insignia QR en su propio móvil durante la partida.

## 3. Jugar con los móviles (necesita HTTPS) 📱

La cámara del navegador **solo funciona en HTTPS** (o en `localhost`). Para jugar con móviles en la vida real, despliega el servidor en Render (incluye `render.yaml` listo para usar):

1. Sube esta carpeta (sin `node_modules`) a un repositorio de GitHub, por ejemplo `mm2-irl`.
2. Entra en [dashboard.render.com](https://dashboard.render.com) → **New → Blueprint** → conecta tu GitHub y elige el repositorio. Render lee `render.yaml` y crea solo el servicio `mm2-irl` (plan **Free**, región Fráncfort, HTTPS y WebSockets).
   - Alternativa manual: **New → Web Service** → repositorio → *Language* Node, *Build Command* `npm install`, *Start Command* `npm start`, *Instance Type* Free, *Health Check Path* `/health`.
3. Pulsa **Apply / Deploy**. En 1–2 minutos tendrás una URL fija tipo `https://mm2-irl.onrender.com`.
4. Abre esa URL en los 5 móviles, imprime las insignias desde `/insignias.html` y ¡a jugar!

**Sobre el plan Free de Render:** el servicio se "duerme" tras ~15 minutos sin tráfico y tarda ~50 s en despertar con la primera visita (los jugadores ya conectados durante una partida mantienen el servidor despierto). Las salas viven en memoria: si Render reinicia el servicio, se pierden las salas abiertas. Para partidas normales de un rato va perfecto.

### URL pública rápida (sin cuenta, temporal) ⚡

Con el servidor arrancado (`npm start`), en otra terminal:

```bash
npm run public
```

Eso ejecuta `cloudflared tunnel --url http://localhost:3000` y te da una URL `https://algo-random.trycloudflare.com` que ya funciona en los móviles con cámara. **Es temporal:** dura mientras este ordenador esté encendido y el proceso siga abierto, y la URL cambia cada vez que lo reinicias. Para una URL fija y permanente usa el despliegue de arriba (Render/Railway) o un túnel con nombre propio de Cloudflare con tu dominio.

> Todos los jugadores deben estar **en el mismo lugar físico**. El servidor no usa la cámara para identificar personas: la identificación se hace escaneando el QR de la insignia (modo verificación).

---

## 4. Cómo se juega

1. **Cada uno coge su tarjeta** (Jugador 1…5) y entra en la web con ese mismo número: uno crea la sala con su número y comparte el código o el enlace; los demás buscan el código y eligen un número libre.
2. El host pulsa **Iniciar partida**. Cada móvil muestra “mantén pulsado para ver tu rol” durante 15 s (el host puede saltarlo con *Empezar ya*).
3. **Ronda:**
   - 🔪 **Asesino:** abre la cámara, apunta al QR de su objetivo y pulsa **DISPARAR**. Recarga: **1 s**. Si el objetivo es inocente y tiene el escudo activo, el disparo se bloquea y el escudo se gasta. No puede coger la pistola caída.
   - ⭐ **Sheriff:** igual, pero recarga **3 s**. Si acierta al asesino, gana el bando bueno. Si mata a un inocente, **muere él también** y su pistola cae.
   - 😇 **Inocente:** pulsa **Activar escudo (3 s)** una sola vez por ronda. Si nadie le dispara en esos 3 s, el escudo se pierde igualmente.
4. **Muerte:** al eliminar a alguien se anuncia qué era (`Era INOCENTE / SHERIFF / ASESINO`) y el muerto ve su pantalla de espectador (o de sheriff caído).
5. **Pistola caída:** al morir el sheriff, a todos les salta el aviso `🔫 ¡PISTOLA CAÍDA!` y el móvil del sheriff muerto muestra un QR temporal. Un inocente vivo tiene que **ir a ese móvil**, abrir *Escanear pistola caída* y escanearlo. Se convierte en sheriff (recarga 3 s). El asesino no puede recogerla. El QR viejo deja de valer.
6. **Fin:** gana el bando bueno si cae el asesino; gana el asesino si no queda ningún sheriff ni inocente vivo. El host puede pulsar **Jugar otra ronda** (se reasignan roles).

### Ejemplo con 5 jugadores
1 asesino, 1 sheriff y 3 inocentes. Con 4: 1 asesino, 1 sheriff, 2 inocentes. Con 3: 1 asesino, 1 sheriff, 1 inocente.

---

## 5. Verificación QR (cómo se identifica a cada jugador)

- Cada insignia impresa contiene un QR fijo con el texto `mm2://player/N` (N = 1…5).
- El servidor asocia el número N al jugador que ocupa ese número **en esa sala**. Si el jugador 3 de la sala lleva la tarjeta Jugador 3, al escanear `mm2://player/3` la cámara muestra **“Objetivo detectado: Jugador 3”** y el disparo va a ese jugador.
- Los QR de jugador son públicos por diseño (reutilizables); la trampa posible es enseñar una copia del QR de otro, así que mostrarlo u ocultarlo es parte del juego social. El servidor valida que el objetivo exista en la sala, esté vivo y no seas tú.
- El QR de **pistola caída** sí es temporal y secreto: lleva el código de sala y un token aleatorio de 24 hex que caduca al recogerse, al morir otro sheriff o al terminar la ronda. Solo lo ve el móvil del sheriff muerto.
- Detalles técnicos del escáner: `jsQR` sobre fotogramas de la cámara trasera (`getUserMedia`, HTTPS), en el cliente; la cámara se abre dentro de la web, sin subir vídeo al servidor. El botón **DISPARAR** solo se activa cuando el QR está detectado en ese momento en la imagen y la recarga ha terminado.

---

## 6. Pruebas automáticas

```bash
npm test
```

Arranca el servidor real y simula 4 móviles con `socket.io-client`. Comprueba 26 casos: salas, números fijos, roles secretos, insignias impresas decodificadas con jsQR, escudo de 3 s, recargas de 1 s y 3 s, muertes y revelación de rol, pistola caída y recogida por QR, QR viejo invalidado, cadena de pistoleros, condiciones de victoria, reconexión, sala llena y límites.

## 7. Estructura

```
mm2-irl/
├─ server.js                 # Express + Socket.IO: salas, roles, disparos, escudos, pistola
├─ public/
│  ├─ index.html             # UI (inicio, lobby, rol, juego, cámara)
│  ├─ app.js                 # Lógica cliente + escáner QR con cámara
│  ├─ styles.css             # Estilos mobile-first
│  ├─ insignias.html         # Hoja imprimible A4 con las 5 tarjetas
│  ├─ insignias/             # jugador-1..5 .svg y .png (QR fijos)
│  ├─ vendor/jsQR.js         # Lector de QR
│  ├─ manifest.webmanifest / icon.svg
├─ scripts/
│  ├─ generate-cards.js      # Regenera las insignias (no hace falta en cada partida)
│  └─ test-game.js           # Pruebas de extremo a extremo
└─ package.json
```

## 8. Notas y límites

- **Salas en memoria:** pensadas para grupos pequeños; al reiniciar el proceso se pierden. Las salas vacías se limpian a los 30 minutos.
- **Mínimo 3 jugadores conectados** para iniciar. Si alguien se desconecta en el lobby, se le quita al iniciar; si se desconecta a mitad de ronda, su personaje sigue en juego y puede volver con el mismo enlace (misma pestaña/dispositivo).
- **Recargar la página** no pierde tu número ni tu rol: la sesión se guarda en `sessionStorage` y la sala va en la URL (`?sala=CODIGO`).
- **El sheriff muerto debe tener el móvil a mano** para que alguien pueda escanear su QR de pistola caída. Si el móvil se apaga, la pistola no se puede recoger.
- El micrófono no se usa; solo la cámara trasera cuando pulsas abrir cámara.
- Regenerar las insignias: `node scripts/generate-cards.js` (solo si quieres volver a crear los archivos; el contenido de los QR no cambia).
