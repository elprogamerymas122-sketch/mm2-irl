# 🔪 MM2 IRL — Asesino, Sheriff e Inocente en la vida real

Web móvil (PWA) para jugar a **Murder Mystery 2 en la vida real**. Se crea una sala, se comparte un código de 4 caracteres y cada móvil recibe en secreto su rol. La cámara del móvil es el arma: **no hay QR ni tarjetas que imprimir**. En el lobby cada jugador registra su cara (solo se guarda una huella numérica, nunca una foto) y durante la ronda la cámara AR detecta los cuerpos, reconoce las caras y etiqueta a cada persona con su nombre y número para apuntar y atacar.

- **Jugadores:** de 3 a 5 por sala (pensado para grupos de 5).
- **Roles:** 1 asesino, 1 sheriff, el resto inocentes (se reasignan cada ronda).
- **Recargas:** asesino **2 s** (lanzar cuchillo o melee), sheriff **3 s**.
- **Asesino:** cuchillo a distancia, **melee** solo de cerca y 3 poderes **ofensivos** de un uso por ronda: **Instinto**, **Cuchillo ardiente** y **Furia**.
- **Escudo:** cada inocente tiene **un escudo de 3 s** (un solo uso).
- **Pistola caída:** si muere el sheriff, su pistola dorada aparece flotando sobre su cuerpo en la cámara AR; un inocente apunta al cuerpo del sheriff caído y pulsa **RECOGER PISTOLA** para ser el nuevo sheriff.
- **Modo manual siempre disponible:** si no hay cámara, falla el modelo, no se reconoce la cara o tarda demasiado, se elige el objetivo a mano.

---

## 1. Arrancar en local

Requisitos: Node.js 18 o superior.

```bash
npm install
npm start
```

Abre `http://localhost:3000` en el ordenador. Las salas viven en memoria: si reinicias el servidor, se pierden las salas abiertas.

Para desarrollo con recarga automática: `npm run dev`.

## 2. Jugar con los móviles (necesita HTTPS) 📱

La cámara del navegador **solo funciona en HTTPS** (o en `localhost`). Para jugar con móviles en la vida real, despliega el servidor en Render (incluye `render.yaml` listo para usar):

1. Sube esta carpeta (sin `node_modules`) a un repositorio de GitHub, por ejemplo `mm2-irl`.
2. Entra en [dashboard.render.com](https://dashboard.render.com) → **New → Blueprint** → conecta tu GitHub y elige el repositorio. Render lee `render.yaml` y crea solo el servicio `mm2-irl` (plan **Free**, región Fráncfort, HTTPS y WebSockets).
   - Alternativa manual: **New → Web Service** → repositorio → *Language* Node, *Build Command* `npm install`, *Start Command* `npm start`, *Instance Type* Free, *Health Check Path* `/health`.
3. Pulsa **Apply / Deploy**. En 1–2 minutos tendrás una URL fija tipo `https://mm2-irl.onrender.com`.
4. Abre esa URL en los 5 móviles, registrad vuestras caras en el lobby y ¡a jugar!

**Sobre el plan Free de Render:** el servicio se "duerme" tras ~15 minutos sin tráfico y tarda ~50 s en despertar con la primera visita (los jugadores ya conectados durante una partida mantienen el servidor despierto). Las salas viven en memoria: si Render reinicia el servicio, se pierden las salas abiertas (y las caras registradas). Para partidas normales de un rato va perfecto.

### URL pública rápida (sin cuenta, temporal) ⚡

Con el servidor arrancado (`npm start`), en otra terminal:

```bash
npm run public
```

Eso ejecuta `cloudflared tunnel --url http://localhost:3000` y te da una URL `https://algo-random.trycloudflare.com` que ya funciona en los móviles con cámara. **Es temporal:** dura mientras este ordenador esté encendido y el proceso siga abierto, y la URL cambia cada vez que lo reinicias. Para una URL fija y permanente usa el despliegue de arriba (Render/Railway) o un túnel con nombre propio de Cloudflare con tu dominio.

> Todos los jugadores deben estar **en el mismo lugar físico**. La identificación se hace en el propio móvil con visión artificial (detección de cuerpos + reconocimiento facial); el servidor no recibe vídeo ni fotos.

---

## 3. Cómo se juega

1. **Entrar:** uno crea la sala con su número (Jugador 1–5) y comparte el código o el enlace; los demás buscan el código y eligen un número libre. El nombre es opcional y sirve para las etiquetas.
2. **Registrar la cara (recomendado, no obligatorio):** en el lobby cada jugador pulsa **📸 Registrar mi cara**, se coloca de frente a la cámara frontal y pulsa **Capturar mi cara**. La app calcula en el dispositivo una huella de 128 números y envía solo esa huella; **no se guarda ni se sube ninguna foto**. El lobby muestra quién ya la tiene (`📸 cara ✓`). Quien no la registre puede jugar igual eligiendo objetivos a mano.
3. El host pulsa **Iniciar partida**. Cada móvil muestra “mantén pulsado para ver tu rol” durante 15 s (el host puede saltarlo con *Empezar ya*).
4. **Ronda:**
   - 🔪 **Asesino:** pulsa *Abrir cámara AR* (o *Modo manual*). La cámara detecta a las personas, reconoce sus caras y fija automáticamente al objetivo más centrado; pulsa **🔪 LANZAR CUCHILLO** para atacar a distancia (recarga **2 s**). Si la persona está muy cerca, se activa **🗡️ MELEE (cerca)**. Si el objetivo es inocente y tiene el escudo activo, el ataque se bloquea y el escudo se gasta (salvo con el Cuchillo ardiente). No puede coger la pistola caída.
     - **Poderes ofensivos** (cada uno se puede usar **una vez por ronda**, desde los botones de la pantalla de juego o desde la cámara):
       - 🧠 **Instinto** (10 s): te dice en secreto quién es el sheriff (`⭐ Sheriff: Jugador N · Nombre`).
       - 🔥 **Cuchillo ardiente**: tu siguiente ataque atraviesa el escudo del inocente aunque lo tenga activo.
       - ⚡ **Furia** (8 s): durante ese tiempo la recarga baja a **0,6 s**.
   - ⭐ **Sheriff:** igual que el asesino, pero con **🔫 DISPARAR** y recarga **3 s**. Si acierta al asesino, gana el bando bueno. Si mata a un inocente, **muere él también** y su pistola cae junto a su cuerpo.
   - 😇 **Inocente:** pulsa **Activar escudo (3 s)** una sola vez por ronda. Si nadie le ataca en esos 3 s, el escudo se pierde igualmente. Si el sheriff muere, puede buscar y recoger la pistola caída para convertirse en sheriff.
5. **Cámara AR y modo manual:**
   - La cámara trasera dibuja corchetes de neón alrededor de cada cuerpo detectado. Si reconoce la cara de un jugador registrado, la etiqueta muestra `🎯 Jugador N · Nombre`; el objetivo más centrado se fija solo y los botones atacan a ese jugador. Los cuerpos sin cara conocida muestran `❓ Sin identificar` y aparecen botones manuales con los jugadores vivos.
   - El botón **🖐 Manual** (o *Usar modo manual* si la cámara o los modelos fallan) abre la misma pantalla sin cámara: eliges el objetivo tocando su botón y atacas. **Siempre disponible**, también para recoger la pistola.
6. **Muerte:** al eliminar a alguien se anuncia qué era (`Era INOCENTE / SHERIFF / ASESINO`) y el muerto ve su pantalla de espectador (o la de sheriff caído).
7. **Pistola caída (sin QR):** al morir el sheriff, a todos les salta el aviso `🔫 ¡PISTOLA CAÍDA!` y su móvil muestra un faro dorado `🔫 PISTOLA CAÍDA`. Un inocente vivo abre **📷 Buscar pistola caída (AR)** (o *Recoger en modo manual*) y apunta al cuerpo del sheriff caído: la cámara lo reconoce, dibuja una pistola dorada flotando sobre su cuerpo y la etiqueta `🔫 Pistola caída · Jugador N`. Con **RECOGER PISTOLA** se convierte en sheriff (recarga 3 s). El asesino no puede recogerla. Si otro sheriff muere después, la pistola pasa al cuerpo del más reciente.
8. **Fin:** gana el bando bueno si cae el asesino; gana el asesino si no queda ningún sheriff ni inocente vivo. El host puede pulsar **Jugar otra ronda** (se reasignan roles; las caras registradas se conservan mientras sigas en la sala).

### Ejemplo con 5 jugadores
1 asesino, 1 sheriff y 3 inocentes. Con 4: 1 asesino, 1 sheriff, 2 inocentes. Con 3: 1 asesino, 1 sheriff, 1 inocente.

---

## 4. Cómo funciona la identificación AR

- **Detección de cuerpos:** `TensorFlow.js` + `COCO-SSD` (modelo `ssdlite_mobilenet_v2` alojado en `public/models/coco-ssd/`). Se ejecuta en el móvil y dibuja corchetes alrededor de cada persona detectada.
- **Reconocimiento facial:** `face-api.js` (redes `tiny_face_detector`, `face_landmark_68` y `face_recognition` en `public/models/face-api/`). Cada cara detectada se convierte en un descriptor de 128 números que se compara con las huellas registradas en la sala. El servidor solo guarda esos 128 números (`faceDescriptor`), nunca imágenes.
- **Etiquetado y fijado:** si la distancia con una huella registrada es claramente pequeña, se etiqueta al instante; si es dudosa, se confirma con un segundo fotograma; si deja de coincidir durante dos fotogramas, se borra la identidad. El cuerpo reconocido más cercano al centro de la pantalla se fija automáticamente como objetivo.
- **Pistola caída:** la pistola dorada se dibuja sobre el cuerpo reconocido del sheriff caído (el jugador `gun.byNum`); también se puede recoger en modo manual.
- **Privacidad:** el registro facial solo se acepta en lobby, revelación o fin de ronda, y la huella de cada jugador solo se comparte con los demás móviles mientras la ronda está en juego (para poder reconocer caras en local). Al terminar la partida o reiniciar el servidor, no queda nada.
- **Límites conocidos:** el reconocimiento facial es una ayuda al juego, no un sistema de seguridad biométrico. Funciona peor con poca luz, caras tapadas o de perfil, y puede confundirse con una foto de otra persona. Por eso **el modo manual es siempre la alternativa** y el servidor valida cada ataque por número de jugador.
- **Primera carga:** los modelos de visión artificial ocupan unos 30 MB y se descargan la primera vez que se abre la cámara (después quedan en caché). Si la carga tarda demasiado o falla, aparece el botón **🖐 Usar modo manual**.

---

## 5. Pruebas automáticas

```bash
npm test
```

Arranca el servidor real y simula 5 móviles con `socket.io-client`. Comprueba 30 casos: archivos estáticos AR servidos y sin restos de QR, salas, números fijos, roles secretos, registro facial (validación, privacidad y visibilidad), recargas de 2 s del asesino y 3 s del sheriff, poderes (Instinto, Furia, Cuchillo ardiente), melee solo de cerca, escudo de 3 s, muertes y revelación de rol, pistola caída junto al cuerpo, validaciones de recogida, nuevo sheriff, cadena de pistoleros, condiciones de victoria, reconexión, sala llena y límites.

## 6. Estructura

```
mm2-irl/
├─ server.js                 # Express + Socket.IO: salas, roles, ataques, poderes, escudo, pistola, huellas faciales
├─ public/
│  ├─ index.html             # UI (inicio, lobby, rol, juego, cámara AR, registro facial)
│  ├─ app.js                 # Lógica cliente: AR (COCO-SSD + face-api), cámara, modo manual, UI
│  ├─ styles.css             # Estilos mobile-first
│  ├─ vendor/                # tf.min.js, coco-ssd.min.js, face-api.js (servidos en local)
│  ├─ models/                # Modelos COCO-SSD y face-api (servidos en local)
│  ├─ manifest.webmanifest / icon.svg
├─ scripts/
│  └─ test-game.js           # Pruebas de extremo a extremo
├─ render.yaml               # Blueprint de Render
└─ package.json
```

## 7. Notas y límites

- **Salas en memoria:** pensadas para grupos pequeños; al reiniciar el proceso se pierden (incluidas las caras registradas). Las salas vacías se limpian a los 30 minutos.
- **Mínimo 3 jugadores conectados** para iniciar. Si alguien se desconecta en el lobby, se le quita al iniciar; si se desconecta a mitad de ronda, su personaje sigue en juego y puede volver con el mismo enlace (misma pestaña/dispositivo).
- **Recargar la página** no pierde tu número, tu rol ni tu cara registrada: la sesión se guarda en `sessionStorage`, la sala va en la URL (`?sala=CODIGO`) y la huella facial se conserva mientras tu personaje siga en la sala.
- **El sheriff muerto debe seguir en el lugar** para que su cuerpo pueda reconocerse con la cámara; el modo manual permite recoger la pistola aunque la cámara no reconozca el cuerpo.
- **Cámara:** se usa la trasera para la AR y la frontal para registrar la cara; el vídeo nunca sale del móvil. El micrófono no se usa.
- **Sin QR:** ya no existen insignias imprimibles, `insignias.html`, lector `jsQR` ni tokens QR de pistola; no hay nada que imprimir.
