# AGENTS.md

Guía breve para trabajar en `discordia-notifications`. Setup y comandos: ver `README.md`.

## Estructura

```
src/
  index.ts                 arranque y apagado ordenado (SIGTERM/SIGINT)
  app.ts                   servidor node:http: ruteo por regex (/docs, /read-states, /livez, /readyz, 404)
  config/index.ts          loadConfig(env) + config; falla rápido si falta una env requerida
  logging/logger.ts        pino con redact (copia de discordia-servers); loggerFor(module)
  http/                    errores HttpError, Problem Details, sendJson/readJson, withHttpHandling,
                           identity.ts (x-user-id, igual que discordia-servers)
  docs/                    openapi.ts (contrato) y routes.ts (/openapi.json y Swagger UI en /docs)
  read-states/             API REST: controller, dtos (ack e historial), repository (SQL),
                           timeuuid.ts y unread-directs.ts (definición única de "DM sin leer")
  notification-settings/   Preferencias (#64/#65): resolve.ts (regla única), repository (SQL),
                           controller + dto (/notification-settings), notification-gate.ts
  visibility/              Cliente de discordia-servers (VIEW_CHANNEL) con caché y breaker
  push/                    Push: controller + dtos (/push), repository (SQL), payload.ts
                           (textos, rutas y data de Expo), notifier.ts (PushNotifier),
                           web-push-sender.ts (navegadores) y expo-push-sender.ts (mobile)
  health/                  liveness.ts y readiness.ts (no comparten código), dependency-checks.ts
  infra/database/prisma.ts PrismaClient con @prisma/adapter-pg
  infra/rabbitmq/          connection.ts (reconexión + setups) y topology.ts (cola + DLQ)
  infra/redis.ts           clientes pub/sub (revocación + redis-adapter)
  realtime/                Socket.IO: socket-server.ts (auth del handshake + rooms al
                           conectar), memberships.ts (servidores del usuario),
                           notifier.ts (emits y rooms en caliente), revocation.ts, rooms.ts
  events/                  schemas zod (schemas.ts) y parseo por routing key (parse.ts)
  projections/             SQL de cada regla (upserts condicionales, lock por servidor,
                           menciones); isLiveChannel decide si un canal puede notificar
  consumers/               event-consumer.ts (ack/DLQ/reintentos), event-processor.ts
                           (transacción + processed_events), servers/messaging.consumer.ts
  generated/prisma/        cliente generado: no editar, no commitear
prisma/                    schema.prisma + migrations/
scripts/ensure-database.mjs  crea la base si no existe (antes de migrar)
test/unit/                 node:test, sin dependencias externas (test/setup-env.ts)
test/integration/          contra PostgreSQL, RabbitMQ y Redis reales
docs/adr/, docs/contracts/ ADRs y contratos de eventos/API de este servicio
```

## Convenciones

- Se sigue a `discordia-servers`: ESM + TypeScript `NodeNext`, imports con extensión
  `.js`, `import type` obligatorio, Prettier (comillas simples, 100 columnas), Node 24.
- Configuración solo por `process.env`, centralizada en `src/config/index.ts`. Nada de
  secretos en el código ni en el compose. Toda variable nueva va también a `.env.example`
  y al README.
- Logs: `loggerFor('<modulo>')`. No loguear tokens, emails ni contenido de mensajes.
- Errores HTTP: lanzar `HttpError` o sus subclases; `withHttpHandling` responde con
  Problem Details (`application/problem+json`).
- API REST:
  - Identidad con `getUserId(req.headers)` (header `x-user-id` que inyecta el gateway;
    401 si falta o no es UUID).
  - Orden de validación, como en servers: método, parámetros de ruta, identidad y body.
  - Los controllers reciben el repositorio por constructor (`createApp({ readStates })`)
    para testear sin base.
  - Endpoint nuevo: documentarlo en `src/docs/openapi.ts` en el mismo cambio.
- Read-states: el señalador nunca retrocede (`GREATEST` en cada upsert). El ack toma el
  timestamp del timeuuid (`timeuuidToDate`), nunca el reloj del cliente, recortado con
  `LEAST(ts, now())`.
  - "Sin leer" se define una sola vez, en `unreadChannels`
    (`src/read-states/read-states.repository.ts`): punto de lectura
    `GREATEST(last_read_at, read_all_at, joined_at)` y los filtros de membresía activa y
    canales/servidores vivos. Cualquier conteo nuevo por canal se cuelga de ahí.
- Puntos de lectura: `channelReadPoints` (canales vivos de membresías activas, con
  `GREATEST(last_read_at, read_all_at, joined_at)`) y `directReadPoints` (conversaciones
  propias, con `GREATEST(last_read_at, read_all_at)`). Sobre ellos se arman
  `unreadChannels`, `unreadDirects` y el historial: algo está sin leer si su `created_at`
  es posterior al punto de lectura. No repetir esas condiciones en otra consulta.
- Centro de notificaciones (`GET /read-states/history`, ADR 0004): sale de `mentions` y
  `direct_inbox`, sin tabla propia. Orden `(created_at, type, message_id)` descendente y
  cursor keyset con microsegundos (`history-query.dto.ts`); cada rama usa su índice
  `(…, created_at DESC, message_id DESC)`. Ventana `NOTIFICATION_HISTORY_DAYS`. Nunca
  contenido.
- Transferencias de propiedad (`ownership_transfer_notifications`): sin
  `NotificationGate` (solo `push_enabled`) y sin sumar al contador de menciones. "Leído"
  se define solo en `ownershipTransferReadStates`
  (`src/read-states/ownership-transfers.ts`); en el historial entran solo con
  `types=…,ownership` (opt-in), como tercera rama con el mismo keyset (`transfer_id` en
  el lugar de `message_id`).
- Menciones: no tienen estado de lectura propio. Una mención está leída cuando el punto
  de lectura del canal alcanza su `created_at` (`mentionCount` en `GET /read-states` y
  en `read_state.updated`). Solo se insertan en canales vivos (`isLiveChannel`, la misma
  condición que `channel.activity`).
- DMs (`dm.created`): una conversación es un "canal sin servidor", en tablas propias
  (`direct_conversations`, `direct_read_states`, `direct_inbox`); no tocan `read_states`
  ni `channels`. "DM sin leer" se define solo en `unreadDirects`
  (`src/read-states/unread-directs.ts`): `created_at > GREATEST(last_read_at,
read_all_at)`, sin joined_at. De messaging solo se consume `dm.created`: `dm.updated`,
  `dm.deleted` y `dm.reaction.*` traen content y no se enlazan. Eventos con participantes
  que no coinciden con la conversación guardada no cambian nada. Sin lock por
  conversación: no hay invariante entre tablas (ver docs/adr/ADR-0002-dm-notifications.md).
- `/livez` no toca dependencias. `/readyz` verifica PostgreSQL, RabbitMQ y Redis con
  timeout, y nombra en el 503 la dependencia que falla.
- RabbitMQ:
  - Cada consumidor tiene su propia cola `discordia-notifications.<propósito>`,
    declarada con `declareQueueWithDlq` y registrada con `rabbitmq.addSetup(...)` para
    que se recree al reconectar.
  - Ack manual; los mensajes inválidos van a la DLQ con `nack(msg, false, false)`.
  - Los consumidores tienen que ser idempotentes por `eventId` (tabla
    `processed_events`) y tolerar desorden: servers publica at-least-once.
  - Evento nuevo: schema en `src/events/schemas.ts`, routing key en el parser, regla en
    `src/projections/`, test de integración por regla y entrada en
    `docs/contracts/consumed-events.md`.
  - Eventos de servers: datos de negocio SIEMPRE desde `payload` (la copia en la raíz
    se ignora). `content` de messaging nunca se persiste ni se loguea.
  - Reglas en SQL (`$executeRaw`) con cast explícito (`::uuid`, `::timestamptz`) y
    comparación de timestamps de dominio. Devuelven filas afectadas: 0 = evento tardío.
  - Eventos con `serverId`: tomar el advisory lock del servidor (`lockServer`) antes de
    escribir.
- Socket.IO:
  - El path es `/notifications/socket.io`.
  - El adapter usa la key `discordia-notifications`, para no cruzarse con messaging en el
    mismo Redis.
  - Rooms: `user:{userId}` y `server:{serverId}` (`userRoom`/`serverRoom` en
    `src/realtime/rooms.ts`).
  - Todo emit o cambio de rooms pasa por `RealtimeNotifier` (`src/realtime/notifier.ts`),
    que se inyecta (`createApp({ realtime })`, `serversConsumer({ realtime })`, …). En
    los tests se usa un `io` falso (`test/helpers/fake-io.ts`) o `noopNotifier`.
  - Siempre después del commit y solo si el evento se aplicó. Las proyecciones devuelven
    `{ changed, effects }` y `createEventProcessor` publica los `effects` cuando
    `$transaction` ya resolvió.
  - El notifier nunca tira: un fallo va a `warn` y no afecta el ack ni el HTTP.
  - Logs: solo tipo de evento e ids. Nunca el contenido de un mensaje.
  - Evento nuevo: documentarlo en `docs/contracts/socket-events.md` en el mismo cambio.
- Preferencias de notificación (`src/notification-settings/`, ADR 0005):
  - El nivel efectivo se define solo en `resolve.ts` (`resolveNotificationLevel`):
    servidor silenciado es absoluto; si no, canal > servidor > default `mentions`.
  - Solo afectan la notificación destacada y el push. Las menciones se guardan siempre y
    `mention.received` sale siempre, con `notify`.
  - La proyección de `message.created` lee las preferencias en una sola consulta
    (`loadChannelSettings`) y deja los candidatos; el `NotificationGate` aplica la
    visibilidad de servers (`src/visibility/`) DESPUÉS del commit, fail-closed. Nunca
    llamar a servers dentro de una transacción.
- Push (`src/push/`, ADR 0003):
  - Mismo patrón que Socket.IO: las proyecciones devuelven `push` junto a `effects` (un
    efecto por fila nueva en `mentions` o `direct_inbox`) y `createEventProcessor` lo
    publica después del commit, solo si el evento se aplicó.
  - Todo envío pasa por `PushNotifier`, que se inyecta (`messagingConsumer({ push })`). En
    tests: sender falso o `noopPushNotifier`. Nunca tira ni bloquea el procesamiento.
  - Payload sin contenido de mensajes ni nombres: textos genéricos, ids y la ruta del
    front (`docs/contracts/push-notifications.md`). Conteos con `unreadChannels` y
    `unreadDirects` (no hay otra definición de "sin leer").
  - Logs solo con ids: nunca el endpoint de la suscripción ni sus claves.
  - Destinatarios por `kind` (`push_subscriptions`): `'web'` (web-push, `web-push-sender.ts`)
    y `'expo'` (dispositivos mobile, `expo-push-sender.ts`, un batch por efecto). El
    `data` de Expo lleva solo ids, sin la ruta del front.
  - Sin VAPID_* se apaga solo el push web (`sender: null`); Expo sigue andando. `/readyz`
    no depende de eso. El ack, el ack-all y las preferencias no disparan push.
- Tests: `node:test` + `tsx`. Gate de cobertura del 70% (líneas, branches y funciones)
  en `npm run test:coverage`. Inyectar dependencias en lugar de usar módulos globales
  para poder testear sin infraestructura.
- Migraciones: `npm run prisma:migrate -- --name <nombre>`. Nunca editar una migración
  ya aplicada.
- Decisiones de arquitectura: un ADR en `docs/adr/`. Contratos de eventos que publique o
  consuma el servicio: `docs/contracts/`.
- Índices que Prisma no soporta (parciales): SQL a mano en la migración. Prisma no los
  ve como drift.
- Git: no pushear.
