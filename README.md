# discordia-notifications

Responsabilidad: notificaciones in-app y push, estado de lectura e historial, y administración de incidentes de plataforma. Las proyecciones y device tokens se guardan en PostgreSQL; los incidentes y sus eventos pendientes, en Cassandra.

**Estado:** consume eventos de `discordia-servers` y `discordia-messaging` y mantiene en
PostgreSQL la proyección para calcular los "no leídos": membresías, última actividad por
canal y por conversación de mensajes directos (DMs), y señaladores de lectura. Expone la
API REST de read-states (`/read-states`), `/livez`, `/readyz`, la documentación OpenAPI
(`/docs`) y un Socket.IO autenticado que emite en tiempo real la actividad de los canales
(`channel.activity`) y de los DMs (`dm.activity`), las menciones (`mention.received`) y
los cambios de lectura (`read_state.updated`, `dm_read_state.updated`).

**Stack:** Node.js 24 · TypeScript (ESM) · PostgreSQL + Prisma 7 · RabbitMQ (amqplib) ·
Socket.IO + Redis adapter · Cassandra · pino.

## Setup local

Hay tres formas de levantarlo, según lo que necesites.

### A. Proyecto completo (lo normal)

Notifications ya está incluido en el compose de `discordia-infra`: se levanta junto con
el resto de los servicios, sin pasos extra.

```bash
cd ../discordia-infra
docker compose up -d --build
```

- `notifications-migrate` crea la base `discordia_notifications` si no existe y aplica
  las migraciones antes de que arranque `notifications`.
- `JWT_SECRET` sale del `.env` de infra, el mismo que usan gateway, users, messaging y
  servers.
- El gateway lo alcanza como `notifications:4040` (REST `/read-states` y el socket
  `/notifications/socket.io`).

> Si `postgres` no arranca porque el puerto 5432 está ocupado, hay un PostgreSQL del
> sistema corriendo en el host: `sudo systemctl stop postgresql`.

### B. Solo este servicio, en Docker (desarrollo aislado)

El `docker-compose.yml` de este repo levanta notifications con sus propias dependencias
(PostgreSQL, Cassandra, RabbitMQ y Redis), sin el resto del proyecto.

```bash
cp .env.example .env        # completar JWT_SECRET
docker compose up -d --build
```

- **No lo levantes junto con infra:** usan los mismos puertos (5432, 9042, 5672, 6379, 4040).
- Cassandra conserva los incidentes en el volumen `cassandra_data`; el servicio espera
  a su healthcheck antes de iniciar. El primer arranque puede tardar varios minutos.
- `SERVERS_SERVICE_URL_DOCKER` apunta por defecto a `http://host.docker.internal:4020`.
  Si necesitás notificaciones de canales, levantá servers en ese destino o configurá
  su URL accesible desde Docker y el mismo `INTERNAL_SERVICE_TOKEN`. Sin servers,
  esas notificaciones se omiten (fail-closed); la API de incidentes sigue funcionando.
- `JWT_SECRET` es obligatorio para **cualquier** comando de este compose (también `ps`,
  `logs` o `down`): se toma del entorno o del `.env` de este repo.
- Sin messaging ni servers no llegan eventos: sirve para probar la API, el socket y los
  consumidores publicando a mano en RabbitMQ (`http://localhost:15672`).

### C. Este servicio en el host (desarrollo con hot reload)

Necesita PostgreSQL, Cassandra, RabbitMQ y Redis en `localhost`: los de infra
(`docker compose up -d postgres cassandra rabbitmq redis` en `../discordia-infra`) o los del
compose de este repo (`docker compose up -d postgres cassandra rabbitmq redis`).

```bash
nvm use
npm install
cp .env.example .env        # completar JWT_SECRET con el valor de discordia-infra/.env
npm run db:ensure           # crea discordia_notifications si no existe
npm run prisma:generate
npm run prisma:deploy
npm run dev
```

> Corriendo en el host, el gateway (que está en Docker) **no** lo alcanza: el socket del
> front no conecta. Para probar con la web, usá la opción A.

### 3. Verificar

```bash
curl -i http://localhost:4040/livez    # 200 {"status":"ok"}
curl -i http://localhost:4040/readyz   # 200 {"status":"ready","checks":{...}}
```

`/readyz` responde `503 {"status":"not ready","checks":{"redis":"unavailable",...}}`
indicando qué dependencia falla. `servers_url` no llama a servers: solo exige que
`SERVERS_SERVICE_URL` esté configurada (ADR 0005). `/livez` nunca consulta dependencias.

## API REST: read-states

Contrato completo en `GET /openapi.json` y Swagger UI en `http://localhost:4040/docs`
(`src/docs/openapi.ts`).

- **Identidad:** header `x-user-id` (UUID), que inyecta `discordia-gateway` desde el JWT
  (mismo criterio que `discordia-servers`). Si falta o es inválido, responde 401. `/livez`,
  `/readyz`, `/openapi.json` y `/docs` no lo requieren.
- **Errores:** Problem Details (`application/problem+json`).

| Endpoint                                        | Qué hace                                                                                                                                                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /read-states`                              | Canales sin leer del usuario, agrupados por servidor: `{ "servers": [{ "serverId", "channels": [{ "channelId", "lastMessageId", "lastMessageAt", "mentionCount" }] }] }`                                              |
| `POST /read-states/:channelId/ack`              | Body `{ "lastMessageId": "<timeuuid>" }`. Mueve el señalador del canal hasta el timestamp del timeuuid (recortado a `now()`). Nunca retrocede. 204                                                                    |
| `POST /read-states/directs/:conversationId/ack` | Igual que el ack de canal, para una conversación de DM. Solo participantes: si no, 404. 204                                                                                                                           |
| `POST /read-states/ack-all`                     | Marca todo como leído hasta `now()`, canales y DMs. 204                                                                                                                                                               |
| `GET /read-states/history`                      | Centro de notificaciones: menciones y DMs recibidos en los últimos `NOTIFICATION_HISTORY_DAYS` días, del más nuevo al más viejo, con `read`. Query `limit` (1-50, default 20) y `cursor`. `{ "items", "nextCursor" }` |
| `GET /read-states/ownership-transfers`          | Avisos de transferencia de propiedad sin leer (el punto de la campana): `{ "unreadCount" }`                                                                                                                           |
| `POST /read-states/ownership-transfers/ack`     | Marca leídos los avisos de transferencia (no cambia ninguna transferencia). 204                                                                                                                                       |

Canales que el usuario no puede ver (H-06): `GET /read-states` y el historial no los
incluyen, y tampoco sus hilos. notifications le pregunta a servers en una sola llamada
(`POST /internal/users/{userId}/visible-channels`), con la misma caché de 45 s por canal y
usuario que usa para los avisos. Si servers no responde, devuelve todo como antes
(fail-open) y deja un warn como mucho una vez por minuto. `channel.activity` y
`mention.received` solo le llegan a quien ve el canal (fail-closed).

`GET /read-states/history` lista menciones (`{ id: "mention:<messageId>", type, createdAt,
read, serverId, channelId, messageId, authorId }`) y DMs recibidos (`{ id: "dm:<messageId>",
type, createdAt, read, conversationId, messageId, senderId }`), sin contenido. Sale de las
tablas `mentions` y `direct_inbox` (no hay tabla propia) y `read` usa el mismo punto de
lectura que los no leídos. Solo canales vivos de servidores con membresía activa y
conversaciones propias. Para la página siguiente se manda `nextCursor` como `cursor`; es
`null` en la última. Decisiones en [ADR 0004](docs/adr/ADR-0004-notification-history.md).

Con `types=mention,dm,ownership` (opt-in; sin `types` el historial es el de siempre)
también vienen los avisos de transferencia de propiedad (`{ id: "ownership:<transferId>",
type: "ownership", kind, createdAt, read, serverId, transferId, actorId, status,
resolvedAt }`), de la tabla `ownership_transfer_notifications`. Ver
`docs/contracts/consumed-events.md` (Transferencias de propiedad).

```bash
curl -s "http://localhost:4040/read-states/history?limit=20" -H "x-user-id: $USER_ID"
```

`GET /read-states` también trae `"directs": [{ "conversationId", "lastMessageAt",
"unreadCount" }]`: las conversaciones de DM con mensajes recibidos sin leer, de la más
reciente a la más vieja. `servers` no cambia.

Un canal está **sin leer** si
`last_message_at > GREATEST(last_read_at, read_all_at, joined_at)`, con cada NULL como
`-infinity`. Entrar a un servidor cuenta como estar "al día" y tu propio mensaje avanza tu
señalador. Solo cuentan los servidores con membresía abierta y no borrados, y los canales
no borrados con `server_id` y actividad conocidos.

```bash
USER_ID=6f1f6a4e-9a55-4a8e-9f55-4f5b8a3f0c11     # cualquier UUID (en producción, el del JWT)
CHANNEL_ID=<uuid de un canal>
MESSAGE_ID=<timeuuid del último mensaje visto>   # lastMessageId de GET /read-states

curl -s http://localhost:4040/read-states -H "x-user-id: $USER_ID"

curl -i -X POST "http://localhost:4040/read-states/$CHANNEL_ID/ack" \
  -H "x-user-id: $USER_ID" -H 'content-type: application/json' \
  -d "{\"lastMessageId\":\"$MESSAGE_ID\"}"

curl -i -X POST http://localhost:4040/read-states/ack-all -H "x-user-id: $USER_ID"
```

> Con el proyecto completo levantado, el gateway rutea `/read-states` a este servicio
> (inyecta `x-user-id` desde el JWT). Los ejemplos van directo al puerto 4040.

## API REST: notificaciones push

Web Push (VAPID) para menciones y DMs. Decisiones en
[ADR 0003](docs/adr/ADR-0003-web-push.md) y payload en
[`docs/contracts/push-notifications.md`](docs/contracts/push-notifications.md). Misma
identidad (`x-user-id`) y errores que read-states.

| Endpoint                     | Qué hace                                                                                                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /push/vapid-public-key` | `{ "publicKey" }` para `pushManager.subscribe({ applicationServerKey })`. 404 si el push está deshabilitado                                                                  |
| `POST /push/subscriptions`   | Body `PushSubscription.toJSON()`: `{ "endpoint", "keys": { "p256dh", "auth" } }`. Upsert por endpoint (si era de otro usuario, pasa al actual). Solo https. 204              |
| `DELETE /push/subscriptions` | Body `{ "endpoint" }`. Borra la suscripción solo si es del usuario. Idempotente: 204                                                                                         |
| `POST /push/devices`         | Body `{ "token": "ExponentPushToken[...]", "platform": "android" \| "ios" }`: dispositivo mobile (Expo Push). Upsert por token (si era de otro usuario, pasa al actual). 204 |
| `DELETE /push/devices`       | Body `{ "token" }`. Borra el dispositivo solo si es del usuario. Idempotente: 204                                                                                            |
| `GET /push/preferences`      | `{ "enabled": true \| false }` (true por defecto)                                                                                                                            |
| `PUT /push/preferences`      | Body `{ "enabled": false }`: no se manda ningún push. No cambia los no leídos ni los eventos de Socket.IO. Responde el valor guardado                                        |

Cuándo se manda: después del commit de un `message.created` (un push por mención
guardada en `mentions`) o de un `dm.created` (uno al destinatario, por la fila en
`direct_inbox`), a todas las suscripciones del usuario, salvo que tenga
`push_enabled = false` o que ya lo haya leído (conteo en 0). Se manda aunque tenga la app
abierta: el Service Worker decide si mostrarlo. Los textos son genéricos ("Te mencionaron
en un canal", "Tenés 2 mensajes directos sin leer"), sin contenido ni nombres. El ack, el
ack-all y las preferencias no disparan push.

Envío: TTL de 1 h, hasta 10 envíos simultáneos. 404/410 del push service borra la
suscripción; 400/413 (y otros 4xx) se loguean sin reintentar; 429, 5xx y timeouts se
reintentan 2 veces (1 s y 2 s) y después se loguea un warn. Nunca bloquea ni hace fallar
el procesamiento del evento. Logs solo con ids, nunca el endpoint ni las claves.

Dispositivos mobile (Expo Push): un envío batch por efecto a la API de Expo (lotes de
100), con el mismo título y cuerpo y `data` solo con ids para el deep link.
`DeviceNotRegistered` (en el ticket o en el receipt, pedido ~15 min después, en memoria)
borra el dispositivo. Mismos reintentos que web. Ver el anexo del ADR 0003.

Sin `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` y `VAPID_SUBJECT` el push web queda
deshabilitado (warn al arrancar): no se manda nada a los navegadores, pero suscripciones,
preferencias y el push a dispositivos mobile siguen andando. `/readyz` no depende de esto.
Para generarlas:

```bash
npx web-push generate-vapid-keys   # Public Key -> VAPID_PUBLIC_KEY, Private Key -> VAPID_PRIVATE_KEY
```

## API REST: preferencias de notificación

Silenciar (#64) y nivel por canal o servidor (#65). Decisiones en
[ADR 0005](docs/adr/ADR-0005-notification-settings.md). Misma identidad y errores que el
resto. Solo cambian la notificación destacada y el push: los no leídos y el contador de
menciones siguen igual.

| Endpoint                                                                  | Qué hace                                                                                                         |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET /notification-settings`                                              | `{ servers: [{ serverId, level, muted }], channels: [{ serverId, channelId, level, muted }] }`, solo las propias |
| `GET /notification-settings/effective?serverId&channelId&parentChannelId` | `{ serverId, channelId, level, muted, source }`: nivel efectivo y de dónde sale                                  |
| `PUT /notification-settings/servers/{serverId}`                           | Body `{ "level": "all" \| "mentions" \| "none" \| null, "muted": bool }`. Miembro activo. 200                    |
| `DELETE /notification-settings/servers/{serverId}`                        | Vuelve al default. 204                                                                                           |
| `PUT /notification-settings/channels/{channelId}`                         | Body `{ "serverId", "level", "muted" }`. Miembro activo; el canal, si es conocido, de ese servidor. 200          |
| `DELETE /notification-settings/channels/{channelId}`                      | Vuelve a heredar del servidor. 204                                                                               |

Regla: servidor silenciado → nada (absoluto); si no, canal silenciado → nada; si no, el
nivel del canal, el del servidor o `mentions` (default). En un hilo sin preferencia propia
se usa la de su canal padre (`parentChannelId` de `message.created`; en `/effective`, query
opcional `parentChannelId`). `all` avisa cada mensaje
(`channel.notification` + push), `mentions` solo menciones (`@everyone` y roles incluidos)
y `none` nada. Antes de avisar se pregunta a discordia-servers quién puede ver el canal
(caché de 45 s, reintentos y circuit breaker); si no responde, no se avisa (fail-closed).
`level: null` y `muted: false` borra la preferencia. Cada cambio emite
`notification_settings.updated` a los sockets del usuario.

## Socket.IO

- Path: `/notifications/socket.io` (distinto del de messaging, que usa `/socket.io`).
- Auth: igual que `discordia-messaging`. El access token va en `auth.token`, firmado con
  `JWT_SECRET` y con `type: "access"`. Se rechaza si el token es anterior a
  `password_revoked:{userId}` en Redis.
- Rooms: al conectar, el socket entra a `user:{userId}` y a `server:{serverId}` por cada
  membresía activa. Si la consulta de membresías falla, el handshake se rechaza y el
  cliente reintenta. `membership.added`/`revoked` y `server.deleted` mueven los sockets
  ya conectados entre rooms.
- Eventos (contrato completo en
  [`docs/contracts/socket-events.md`](docs/contracts/socket-events.md)):
  - `channel.activity` → `server:{serverId}`: un `message.created` avanzó el último
    mensaje del canal. Lleva `{ serverId, channelId, lastMessageId, lastMessageAt, authorId }`,
    nunca el contenido.
  - `mention.received` → `user:{userId}`: alguien mencionó al usuario en un canal vivo.
    Lleva `{ serverId, channelId, messageId, authorId, createdAt }`, nunca el contenido.
  - `read_state.updated` → `user:{userId}`: después de un ack
    (`{ channelId, lastReadAt, mentionCount }`) o de un ack-all (`{ readAllAt }`), con el
    valor efectivo guardado. El ack-all también deja leídos los DMs.
  - `dm.activity` → `user:{recipientId}`: un DM nuevo. Lleva
    `{ conversationId, senderId, messageId, createdAt }`, nunca el contenido.
  - `dm_read_state.updated` → `user:{userId}`: el punto de lectura de una conversación
    avanzó (ack de DM o un DM propio). Lleva `{ conversationId, lastReadAt, unreadCount }`.
- Los emits van después del commit. Si fallan, se loguea un `warn` y no afectan el ack
  a RabbitMQ ni la respuesta HTTP. Son avisos: el cliente reconcilia con
  `GET /read-states` al (re)conectar.
- Solo transporte WebSocket si se pasa por el gateway (el gateway solo proxya upgrades).

```js
import { io } from 'socket.io-client';

const socket = io('http://localhost:4040', {
  path: '/notifications/socket.io',
  auth: { token: accessToken },
  transports: ['websocket'],
});

socket.on('channel.activity', (event) => console.log('activity', event));
socket.on('mention.received', (event) => console.log('mention', event));
socket.on('read_state.updated', (event) => console.log('read', event));
socket.on('dm.activity', (event) => console.log('dm', event));
socket.on('dm_read_state.updated', (event) => console.log('dm read', event));
```

> A través del gateway (`http://localhost:3000`), el token tiene que ir **también en la
> URL** (`query: { token }`): el gateway autentica el upgrade leyendo `?token=` (un
> navegador no puede mandar headers en un WebSocket) y lo quita antes de reenviarlo.

## RabbitMQ

- Cada consumidor declara su propia cola durable `discordia-notifications.<propósito>` con
  `declareQueueWithDlq` (`src/infra/rabbitmq/topology.ts`). Los mensajes rechazados con
  `nack(requeue=false)` van al exchange `discordia.notifications.dlx` (direct) y de ahí a
  `<cola>.dlq`.
- La conexión se reintenta sola con backoff exponencial (hasta 30 s) y vuelve a declarar
  colas y consumidores en cada reconexión. Si el broker no está al arrancar, el servicio
  levanta igual y `/readyz` reporta `rabbitmq: unavailable`.
- Consumidores (detalle por evento en
  [`docs/contracts/consumed-events.md`](docs/contracts/consumed-events.md)):
  - `discordia-notifications.servers` ← `discordia.servers`: `membership.added`,
    `membership.revoked`, `server.deleted` y `channel.deleted`.
  - `discordia-notifications.messaging` ← `discordia.messaging`: `message.created`,
    `message.deleted` (borra las menciones del mensaje) y `dm.created`. No se enlazan `dm.updated`, `dm.deleted` ni `dm.reaction.*`: traen el
    contenido del mensaje.
  - `discordia-notifications.voice` ← `discordia.voice`: `call.incoming` (push de llamada
    privada entrante con la app cerrada). No se enlazan `call.accepted` ni `call.ended`.
  - `discordia-notifications.users` ← `discordia.users`: `friend.request.created`,
    `friend.request.accepted` y `friend.removed` (US Amigos). Emite `friend.updated` por
    socket a los dos usuarios (`src/consumers/users.consumer.ts` y `projectUsersEvent` en
    `src/consumers/event-processor.ts`).
- Cada evento se aplica en una transacción junto con su `eventId` en `processed_events`
  (idempotencia), y se ackea después del commit. Los eventos inválidos van directo a la
  DLQ. Los fallos transitorios se reintentan 3 veces con backoff y después van a la DLQ.

## Modelo de datos

| Tabla                  | Qué guarda                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `processed_events`     | `eventId` ya aplicados (deduplicación de entregas repetidas)                                                                |
| `server_memberships`   | Membresías por usuario y servidor. `left_at` NULL = miembro activo; `occurred_at` = timestamp del último evento aplicado    |
| `deleted_servers`      | Servidores borrados: un `membership.added` tardío no los revive                                                             |
| `channels`             | Último mensaje por canal (`last_message_id`/`last_message_at`), `server_id` (cuando se conoce) y lápida `deleted_at`        |
| `read_states`          | Hasta cuándo leyó cada usuario cada canal (`last_read_at`): lo mueven los acks y los mensajes propios                       |
| `user_settings`        | Preferencias por usuario: `read_all_at` ("marcar todo como leído") y `push_enabled` (default true)                          |
| `mentions`             | Una fila por usuario mencionado y mensaje (PK `(user_id, message_id)`), solo en canales vivos. Sin estado de lectura propio |
| `direct_conversations` | Conversación de DM: los dos participantes (ordenados) y `last_message_at`, que solo avanza                                  |
| `direct_read_states`   | Hasta cuándo leyó cada participante cada conversación: lo mueven el ack de DM y los DMs propios                             |
| `direct_inbox`         | Un DM recibido por fila (PK `(recipient_id, message_id)`). Sin estado de lectura propio                                     |
| `push_subscriptions`   | Suscripción push por dispositivo: `kind` (`'web'`, CHECK), `endpoint` único, claves `p256dh`/`auth` y `user_agent`          |

Un canal tiene no leídos para un usuario cuando
`channels.last_message_at > GREATEST(read_states.last_read_at, user_settings.read_all_at,
server_memberships.joined_at)` (ver [API REST](#api-rest-read-states)). Una mención
está sin leer con la misma regla, comparando su `created_at` contra ese mismo punto de
lectura: un ack o un ack-all que lo supera la marca leída (`mentionCount` en
`GET /read-states`). Un DM está sin leer si su `created_at > GREATEST(
direct_read_states.last_read_at, user_settings.read_all_at)` (no hay fecha de ingreso:
el primer DM ya cuenta); `unreadCount` es la cantidad. Los bloqueos de DM no publican
evento: los DMs no leídos anteriores a un bloqueo siguen contando hasta que se lee la
conversación ([ADR 0002](docs/adr/ADR-0002-dm-notifications.md)). Los eventos pueden
llegar duplicados y fuera de orden: cada regla compara timestamps de dominio y nunca
retrocede.

## Variables de entorno

| Variable                      | Requerida | Default               | Descripción                                                 |
| ----------------------------- | --------- | --------------------- | ----------------------------------------------------------- |
| `DATABASE_URL`                | sí        |                       | PostgreSQL, base `discordia_notifications`                  |
| `RABBITMQ_URL`                | sí        |                       | Broker compartido                                           |
| `REDIS_URL`                   | sí        |                       | Revocación de tokens + adapter de Socket.IO                 |
| `JWT_SECRET`                  | sí        |                       | Mismo secreto que gateway, users y messaging                |
| `PORT`                        | no        | `4040`                | HTTP + Socket.IO                                            |
| `LOG_LEVEL`                   | no        | `info`                | `trace`, `debug`, `info`, `warn`, `error` o `fatal`         |
| `NODE_ENV`                    | no        | `development`         |                                                             |
| `RABBITMQ_MESSAGING_EXCHANGE` | no        | `discordia.messaging` | Exchange de eventos de messaging                            |
| `RABBITMQ_SERVERS_EXCHANGE`   | no        | `discordia.servers`   | Exchange de eventos de servers                              |
| `RABBITMQ_VOICE_EXCHANGE`     | no        | `discordia.voice`     | Exchange de eventos de voice (llamadas privadas)            |
| `RABBITMQ_USERS_EXCHANGE`     | no        | `discordia.users`     | Exchange de eventos de users (amigos)                       |
| `NOTIFICATION_HISTORY_DAYS`   | no        | `30`                  | Ventana del centro de notificaciones, en días (entero >= 1) |
| `VAPID_PUBLIC_KEY`            | no        |                       | Clave pública VAPID. Sin las tres, push deshabilitado       |
| `VAPID_PRIVATE_KEY`           | no        |                       | Clave privada VAPID (secreto)                               |
| `VAPID_SUBJECT`               | no        |                       | Contacto del servicio: `mailto:...` (o `https:`)            |
| `EXPO_ACCESS_TOKEN`           | no        |                       | Access token de Expo (secreto). Solo con seguridad de push  |
| `SERVERS_SERVICE_URL`         | no\*      |                       | discordia-servers (visibilidad de canales, ADR 0005)        |
| `INTERNAL_SERVICE_TOKEN`      | no        |                       | Token entre servicios (`x-internal-token`) hacia servers    |

\* Sin `SERVERS_SERVICE_URL` el servicio arranca, pero no manda notificaciones destacadas
ni push de mensajes de canal (fail-closed), `/readyz` responde no-ready
(`servers_url: unavailable`) y cada notificación bloqueada deja un warn (uno por canal
por minuto). En los compose de discordia-infra va `http://servers:4020`.

La configuración falla al arrancar si falta una variable requerida
(`src/config/index.ts`). Nunca commitear `.env`; solo `.env.example`.

## Comandos

| Comando                                                       | Qué hace                                                                                                                                           |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`                                                 | Servidor con recarga (`tsx watch`)                                                                                                                 |
| `npm run build` / `npm start`                                 | Compila a `dist/` y lo ejecuta                                                                                                                     |
| `npm test`                                                    | Tests unitarios (sin dependencias externas)                                                                                                        |
| `npm run test:coverage`                                       | Unitarios con gate de 70% (líneas, branches, funciones)                                                                                            |
| `npm run test:integration`                                    | `/readyz`, proyecciones, consumidores, API de read-states y eventos de Socket.IO contra PostgreSQL (migrado), RabbitMQ y Redis reales (usa `.env`) |
| `npm run lint` / `npm run typecheck` / `npm run format:check` | Chequeos estáticos                                                                                                                                 |
| `npm run check`                                               | Formato + lint + typecheck + coverage + build                                                                                                      |
| `npm run db:ensure`                                           | Crea la base de `DATABASE_URL` si no existe                                                                                                        |
| `npm run prisma:generate`                                     | Genera el cliente en `src/generated/prisma`                                                                                                        |
| `npm run prisma:migrate`                                      | Crea una migración nueva (desarrollo)                                                                                                              |
| `npm run prisma:deploy`                                       | Aplica las migraciones pendientes                                                                                                                  |

## CI

`.github/workflows/ci.yml` corre en push a `main`/`dev` y en PRs, con tres jobs:

- **Static checks:** Prisma validate, formato, lint, typecheck y build.
- **Unit tests:** unitarios con el gate del 70%.
- **Integración:** `/readyz`, las reglas de cada evento, los consumidores (evento válido
  en la base, inválido en la DLQ) y la API de read-states contra service containers de
  PostgreSQL 17, RabbitMQ 4 y Redis 7, después de aplicar todas las migraciones sobre una
  base limpia.

Para que el CI bloquee el merge hay que marcarlo como check obligatorio en la branch
protection de GitHub.

# Actualizaciones de incidentes

El consumidor `discordia-notifications.platform` recibe `platform.status.updated`
desde el exchange `discordia.platform`, con el mismo `RABBITMQ_URL` ya configurado.
Deduplica por `eventId` y avisa por el WebSocket autenticado a todos los clientes.
Cassandra, gestionada por este servicio, es la fuente de verdad de los incidentes.
Ver los contratos de [eventos consumidos](./docs/contracts/consumed-events.md)
y [Socket.IO](./docs/contracts/socket-events.md).

## Administración de incidentes de plataforma

El módulo `src/platform/` es responsable de publicar, consultar, resolver y eliminar
incidentes, conservar su historial y publicar sus cambios en RabbitMQ. El gateway
solo autentica y reenvía `/platform/*`; no contiene la lógica de negocio ni drivers
de Cassandra o RabbitMQ para incidentes.

Configurar `CASSANDRA_CONTACT_POINTS`, `CASSANDRA_PORT` y
`CASSANDRA_LOCAL_DATACENTER` según [.env.example](./.env.example). Se reutiliza
`discordia_platform.incidents`, con los mismos ids y notificaciones pendientes:
no se necesita migrar datos ni cambiar la web o el backoffice. La cuenta de Cassandra
debe poder crear el keyspace y crear/alterar la tabla durante la inicialización.
El volumen de Cassandra debe conservarse para mantener los datos entre reinicios.

La API recibe el JWT original y `x-user-id` del gateway; vuelve a validar firma,
vencimiento, tipo access, identidad y revocación. Consulta de estado para cualquier
usuario autenticado; publicación, historial, resolución y eliminación solo para staff.
El contenido se valida antes de persistirlo. Las respuestas conservan el contrato
anterior; errores de almacenamiento devuelven 503. `/readyz` incluye Cassandra.

El publisher confirma la entrega a RabbitMQ antes de limpiar el pendiente atómico
almacenado con el incidente. No hay polling en los clientes. Ver
[ADR 0007](./docs/adr/ADR-0007-platform-ownership.md) y [OpenAPI](./src/docs/openapi.ts).

Pruebas manuales: compilar este servicio y gateway; configurar `DATABASE_URL`,
`JWT_SECRET`, `REDIS_URL`, `RABBITMQ_URL` y las variables `CASSANDRA_*`. Ejecutar
`node test/incidentPersistence.cjs` y `node test/incidentRealtime.cjs`. Usan incidentes
transitorios con limpieza; la segunda verifica HTTP a través del gateway hasta el
WebSocket, con exchange y cola exclusivos de prueba. Para desplegar, reconstruir
notifications y gateway juntos con la configuración de compose actualizada.
