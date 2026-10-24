# ADR 0003 — Notificaciones push web

- Estado: Propuesto
- Fecha: 2026-10-19
- Autores: (completar)
- Repos afectados: `discordia-notifications`, `discordia-gateway` (ruta `/push`),
  `discordia-infra` (variables VAPID)
- Relacionado con: SCRUM-81 (notificaciones push), ADR 0001 (menciones), ADR 0002 (DMs)

## Contexto

SCRUM-81 pide un push cuando el usuario no tiene la app abierta y recibe una mención o un
DM (CA1), y que pueda desactivarlo sin afectar los indicadores dentro de la app (CA2).
Este servicio ya sabe exactamente cuándo pasa eso: `applyMentions` inserta una fila por
mencionado en `mentions` y `applyDmCreated` una por DM recibido en `direct_inbox`, y los
avisos de tiempo real (`mention.received`, `dm.activity`) salen de esas mismas filas,
después del commit.

## Decisión

1. **El push vive en `discordia-notifications`.** Mismo patrón que Socket.IO: las
   proyecciones devuelven efectos `push` (uno por fila nueva en `mentions` o
   `direct_inbox`) y `createEventProcessor` los publica después del commit, solo si el
   evento se aplicó. Así hereda la idempotencia (`processed_events`), la exclusión del
   autor y la regla de canal vivo, sin un servicio ni una cola nuevos.
2. **Web Push estándar con VAPID** (`web-push`), sin Firebase: anda en Chrome, Firefox,
   Edge y Safari sin cuentas de terceros. La tabla `push_subscriptions` tiene `kind`
   (`'web'`, CHECK) para sumar `'expo'` (mobile) sin migrar datos; ese día habrá que
   relajar `p256dh`/`auth` NOT NULL, que solo tienen sentido para Web Push.
3. **Se manda siempre; el Service Worker decide si mostrarlo.** El servicio no sabe si
   la pestaña está visible ni si el usuario está mirando esa conversación, y la
   presencia por socket no alcanza (un socket abierto en una pestaña oculta). El Service
   Worker sí lo sabe (`clients.matchAll`). La única excepción es el conteo en 0: si el
   usuario ya lo leyó antes de que saliera el push, no se manda.
4. **Textos genéricos, sin contenido ni nombres.** El push pasa por servidores de
   terceros (FCM, Mozilla, Apple) y se ve en la pantalla bloqueada. Además, de messaging
   solo se consume lo que no trae `content` (ADR 0002) y este servicio no conoce nombres.
   El payload lleva "Te mencionaron en un canal" o "Tenés N mensajes directos sin leer",
   un `tag` por canal o conversación (una notificación reemplaza a la anterior) y la
   ruta del front.
5. **Preferencia global en `user_settings.push_enabled`** (default true). Con false no se
   manda nada, pero los no leídos y los eventos de Socket.IO no cambian (CA2). Las
   suscripciones se conservan: reactivar no exige volver a pedir permiso.
6. **Reintentos en memoria, best effort.** 404/410 borra la suscripción; 400/413 y
   otros 4xx se loguean sin reintentar; 429, 5xx y timeouts se reintentan 2 veces con
   backoff exponencial. TTL de 1 h y como máximo 10 envíos simultáneos. El push nunca
   bloquea ni hace fallar el procesamiento del evento.
7. **Push opcional por entorno.** Sin las tres `VAPID_*` queda deshabilitado (warn al
   arrancar): no se manda nada y `GET /push/vapid-public-key` responde 404. `/readyz` no
   depende del push.

## Alternativas descartadas

- **Un servicio de push aparte que consuma los eventos de messaging.** Tendría que
  duplicar la deduplicación, las menciones válidas y la regla de "sin leer".
- **Decidir en el servidor si el usuario está "online"** (sockets conectados). Una
  pestaña en segundo plano tiene el socket abierto y aun así el usuario no ve nada.
- **Incluir el texto del mensaje o el nombre del autor.** Expone contenido privado a
  terceros y en la pantalla bloqueada, y obligaría a consumir eventos con `content`.
- **Outbox persistida para los envíos.** Da reintentos que sobreviven a un reinicio, pero
  agrega una tabla, un worker y limpieza. Queda como mejora futura si se pierden push en
  la práctica.

## Consecuencias

- Migración nueva: `push_subscriptions` (endpoint único, índice por `user_id`, CHECK de
  `kind`) y `user_settings.push_enabled`.
- API nueva `/push/*` (OpenAPI) y ruta `/push` en el gateway, con la misma autenticación
  que `/read-states`.
- Contrato del payload en `docs/contracts/push-notifications.md`.
- Si el proceso se reinicia con envíos en curso, esos push se pierden. Los no leídos no se
  ven afectados.
- **Fuera de alcance:** silenciar un canal o un servidor depende de la historia
  "Configurar preferencias de notificación". Cuando exista, se filtra en el mismo punto
  (`listTargets` o el efecto) sin cambiar el contrato. El cliente (Service Worker,
  permiso y alta de la suscripción) es trabajo de `discordia-web`, y Expo Push de mobile.

## Anexo (2026-10-24): push mobile con Expo Push (Android)

- **Misma tabla, `kind = 'expo'`.** `push_subscriptions` guarda también los dispositivos
  mobile: el `ExponentPushToken[...]` va en `endpoint` (UNIQUE: si otro usuario inicia
  sesión en el mismo teléfono, el token pasa a él), `p256dh`/`auth` quedan NULL (un CHECK
  los exige solo para `kind = 'web'`) y `platform` es `'android' | 'ios'`. Se descartó
  una tabla aparte: duplicaba `listTargets`, `deleteTarget` y el filtro de `push_enabled`.
- **API:** `POST /push/devices { token, platform }` (upsert por token) y
  `DELETE /push/devices { token }` (solo el dueño). El gateway ya rutea `/push/*`.
- **Envío:** `deliver` separa los destinatarios por `kind`. Los web siguen con web-push y
  su límite de concurrencia; los dispositivos van en un solo envío batch por efecto a la
  API de Expo (`src/push/expo-push-sender.ts`, fetch nativo, sin SDK), en lotes de 100,
  con el mismo título y cuerpo y un `data` solo con ids (sin la `url` de la web) para el
  deep link de la app. Las mismas reglas de antes (después del commit, preferencia,
  conteo en 0) valen para los dos.
- **Limpieza:** `DeviceNotRegistered` en el ticket o en el receipt borra el dispositivo.
  Los receipts se piden una vez, ~15 min después, en memoria: si el proceso se reinicia
  se pierden (aceptado, como el resto del push). 429, 5xx y errores de red se reintentan
  como en web (1 s y 2 s).
- **Configuración:** Expo no necesita claves (`EXPO_ACCESS_TOKEN` es opcional, solo si el
  proyecto de Expo tiene activada la seguridad de push). Sin VAPID se apaga solo el push
  web: los dispositivos siguen recibiendo.
- **Alcance:** Android (Expo usa FCM por debajo). El back ya acepta `platform = 'ios'`;
  la app solo registra el token en Android.
