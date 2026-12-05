# Eventos consumidos por discordia-notifications

Este servicio mantiene una proyección local (membresías, canales y señaladores de
lectura) para calcular los "no leídos": compara la última actividad de cada canal
(`channels.last_message_at`) con hasta cuándo leyó cada usuario
(`read_states.last_read_at`), y lo mismo para las conversaciones de mensajes directos.
No publica eventos en RabbitMQ. Los efectos de tiempo real
(rooms y `channel.activity`) están en [`socket-events.md`](socket-events.md).

## Colas

| Cola                                | Exchange (tipo topic)                                 | Routing keys                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `discordia-notifications.servers`   | `discordia.servers` (`RABBITMQ_SERVERS_EXCHANGE`)     | `membership.added`, `membership.revoked`, `server.deleted`, `channel.deleted`, `server.suspended`, `server.reactivated`, `server.updated`, `report.created`, `report.resolved`, `member.timeout.updated`, `member.timeout.expired`, `ownership.transfer.requested`, `ownership.transfer.rejected`, `ownership.transfer.cancelled`, `ownership.transferred` |
| `discordia-notifications.messaging` | `discordia.messaging` (`RABBITMQ_MESSAGING_EXCHANGE`) | `message.created`, `message.deleted`, `dm.created`                                                                                                                                                                                                                                                                                                         |
| `discordia-notifications.voice`     | `discordia.voice` (`RABBITMQ_VOICE_EXCHANGE`)         | `call.incoming`                                                                                                                                                                                                                                                                                                                                            |
| `discordia-notifications.users`     | `discordia.users` (`RABBITMQ_USERS_EXCHANGE`)         | `friend.request.created`, `friend.request.accepted`, `friend.removed`                                                                                                                                                                                                                                                                                      |

Todas las colas son durables y tienen su DLQ: `<cola>.dlq`, detrás del exchange
`discordia.notifications.dlx` (direct, routing key = nombre de la cola).

## Garantías y manejo de errores

- **Duplicados:** servers publica at-least-once (outbox con reintentos). Cada evento se
  registra por `eventId` en `processed_events` en la misma transacción que sus efectos.
  Si el `eventId` ya estaba, la entrega se ackea sin tocar nada.
- **Desorden:** el outbox no garantiza orden. Cada regla compara timestamps de dominio,
  así que un evento viejo que llega tarde no pisa uno más nuevo. Esos eventos se
  registran como procesados y se ackean sin cambios.
- **Concurrencia:** los eventos que traen `serverId` toman un advisory lock
  transaccional por servidor, así un `membership.added` y un `server.deleted`
  simultáneos no dejan una membresía abierta en un servidor borrado.
- **Ack:** siempre después del commit.
- **Errores permanentes** (JSON inválido, payload que no cumple el schema, routing key
  desconocido): `warn` y `nack` sin requeue, o sea que el mensaje va a la DLQ.
- **Errores transitorios** (base caída, timeout): se reintenta en proceso hasta 3
  intentos en total, con backoff exponencial (200 ms y 400 ms). Si sigue fallando,
  `error` y DLQ.
- **Validación:** schemas de zod (`src/events/schemas.ts`). Los ids se validan como
  GUID (el formato que acepta el tipo `uuid` de PostgreSQL). Los timestamps tienen que
  ser ISO 8601 con zona. Los campos no declarados se descartan al parsear.
- **Logs:** tipo y `eventId`, en `info` si el evento cambió algo y en `debug` si fue
  duplicado o llegó tarde. Nunca se loguea el contenido del evento.

## discordia-servers

Envoltura del outbox (`serializeEvent` en
`discordia-servers/src/modules/outbox/rabbitmq-outbox-publisher.ts`):

```jsonc
{ ...payload, "eventId": "uuid", "type": "membership.added", "occurredAt": "ISO", "payload": { ... } }
```

Se leen `eventId` y `type` de la raíz, y **los datos de negocio siempre de `payload`**.
La copia en la raíz se ignora. Un mensaje sin `payload` es inválido y va a la DLQ.

### `membership.added`

- **Campos usados:** `payload.serverId`, `payload.userId` y `payload.joinedAt` (se
  ignoran `membershipId` y `occurredAt`).
- **Efecto:**
  - Si el servidor está en `deleted_servers`, no hace nada.
  - Si no, hace un upsert en `server_memberships` con `joined_at = joinedAt`,
    `left_at = NULL` y `occurred_at = joinedAt`, solo si `joinedAt` es posterior al
    `occurred_at` existente (o si no hay fila).

### `membership.revoked`

- **Campos usados:** `payload.serverId`, `payload.userId` y `payload.revokedAt` (se
  ignoran `reason` y `membershipId`).
- **Efecto:**
  - Upsert con `left_at = revokedAt` y `occurred_at = revokedAt`, solo si `revokedAt`
    es posterior al `occurred_at` existente.
  - Si no había fila, se inserta cerrada con `joined_at = NULL`. Así, un `added` más
    viejo que llegue después no la reabre.
  - Si se aplicó, borra las preferencias de notificación del usuario en ese servidor
    (`notification_settings`, ADR 0005). Uno tardío (0 filas) no las toca.

### `server.deleted`

- **Campos usados:** `payload.serverId` y `payload.deletedAt`.
- **Efecto:**
  - Inserta en `deleted_servers` (idempotente: se conserva el primer `deletedAt`).
  - Cierra las membresías abiertas del servidor: `left_at = deletedAt` y `occurred_at`
    pasa a ser el mayor entre el existente y `deletedAt`.
  - Marca `deleted_at = deletedAt` en los canales del servidor que todavía no lo
    tienen.
  - **Borrado permanente:** borra los `read_states` y las `mentions` de todos sus
    canales, pone en NULL `last_message_id`/`last_message_at` (messaging ya purgó esos
    mensajes) y borra sus filas de `server_suspensions` y `server_updates` y todas sus
    preferencias de notificación (`notification_settings`). Solo quedan las lápidas (`deleted_servers` y
    `channels` con `deleted_at`), que hacen falta para que un evento tardío no reviva
    el servidor ni sus canales.
  - Emite `server.deleted` a `server:{serverId}` y después saca todos los sockets de
    esa room (ver `socket-events.md`).
  - Las solicitudes de transferencia de propiedad pendientes del servidor quedan
    `CANCELLED` (`resolved_at = deletedAt`), sin push. A los dos usuarios de cada una
    se les emite `ownership_transfer.updated` con `reason: "SERVER_DELETED"`. Los
    avisos del servidor dejan de contar y de aparecer en el historial (como las
    menciones de un servidor borrado).

### `server.suspended` / `server.reactivated`

- **Campos usados:** `payload.serverId` y `payload.suspendedAt` / `payload.reactivatedAt`.
  `reason`, `suspendedBy` y `channelIds` se descartan en el parseo.
- **Efecto:** upsert en `server_suspensions` (`suspended` true/false) solo si el
  timestamp es más nuevo que el `occurred_at` guardado: una suspensión que llega tarde
  después de la reactivación (o al revés) se ignora. Toma el lock del servidor.
- Mientras `suspended` es true, `GET /read-states` no devuelve canales de ese servidor
  ni `GET /read-states/history` sus menciones (el filtro está en `channelReadPoints`).
  No se tocan membresías, canales ni señaladores: al reactivarse vuelve a aparecer
  como estaba.
- Emite `server.suspended` / `server.reactivated` a `server:{serverId}` (ver
  `socket-events.md`).

### `server.updated`

- **Campos usados:** `payload.serverId`, `payload.name`, `payload.iconUrl`,
  `payload.bannerUrl` y `payload.updatedAt`. `changedFields` y `updatedBy` se descartan
  en el parseo. Contrato del productor: `discordia-infra/contracts/server-settings-contract.md`.
- **Efecto:** upsert en `server_updates` (`updated_at`) solo si `updatedAt` es posterior
  al guardado y el servidor no está en `deleted_servers`: una edición que llega tarde
  después de otra más nueva, o después del borrado, se ignora. Toma el lock del
  servidor. **No guarda el nombre ni las imágenes:** notifications no muestra datos del
  servidor (el historial, los avisos y el push llevan solo ids) y la fuente de verdad
  es discordia-servers. La fila existe solo para ordenar.
- Si se aplicó, emite `server.updated` a `server:{serverId}` con el estado vigente (ver
  `socket-events.md`).

### `channel.deleted`

- **Campos usados:** `payload.serverId`, `payload.channelId` y `payload.deletedAt`.
- **Efecto:** upsert en `channels` con
  `deleted_at = COALESCE(existente, deletedAt)` y
  `server_id = COALESCE(existente, serverId)`. Si el canal no existía, queda una lápida
  sin datos de mensajes.
- También borra los `read_states` y las `mentions` del canal y su puntero al último mensaje,
  y las preferencias de notificación de ese canal (`notification_settings`, ADR 0005).
- `channelCreatedAt` (aditivo, lo usa messaging para la purga) se descarta al parsear.

### `report.created` / `report.resolved`

- **Campos usados:** `payload.reportId`, `payload.serverId`, `payload.reviewerIds` y,
  según el evento, `payload.targetType` y `payload.createdAt`, o `payload.status`
  (`RESOLVED` o `DISMISSED`), `payload.resolvedBy` y `payload.resolvedAt`. Cualquier
  otro campo se descarta al parsear (servers no manda ni el motivo ni el texto).
- **Efecto:** ninguno en las tablas: solo se registra el `eventId` en
  `processed_events`, así una reentrega no avisa dos veces. `reviewerIds` los calcula
  servers con sus roles (notifications no los conoce).
- Emite `report.created` o `report.resolved` a `user:{id}` de cada `reviewerIds` (ver
  `socket-events.md`).

### `member.timeout.updated` / `member.timeout.expired`

- **Campos usados:** `payload.serverId` y `payload.userId`. `payload.until` (solo en
  `updated`; `null` = levantado) se descarta al parsear.
- **Por qué no se usa `until`:** `expired` es diferido y puede llegar viejo (por
  ejemplo, si el aislamiento se reemplazó por otro más largo). Ninguno de los dos
  significa por sí solo "aislado" o "ya no aislado".
- **Efecto:** ninguno en las tablas. Solo se registra el `eventId` en
  `processed_events`, así una reentrega no avisa dos veces. Tampoco genera
  notificaciones persistentes ni push.
- Emite `member.timeout.changed` (ver `socket-events.md`).

### Transferencias de propiedad

`ownership.transfer.requested`, `ownership.transfer.rejected`,
`ownership.transfer.cancelled` y `ownership.transferred` (aceptada). Tabla
`ownership_transfer_notifications`: una fila por usuario y transferencia, con su
propio estado de lectura (`read_at`). No pasan por las preferencias de notificación
(ni silenciado ni niveles) y no suman al contador de menciones; el push solo respeta
`push_enabled`.

- **Campos usados:**
  - `requested`: `payload.transferId`, `serverId`, `fromOwnerId`, `toUserId` y
    `requestedAt`.
  - `rejected`: lo mismo más `resolvedAt`.
  - `cancelled`: lo mismo más `resolvedAt` y `reason` (`OWNER`, `RECIPIENT_LEFT`,
    `RECIPIENT_KICKED`, `RECIPIENT_BANNED`; se acepta cualquier texto, un motivo nuevo
    no va a la DLQ).
  - `ownership.transferred`: `payload.transferId`, `serverId`, `previousOwnerId`
    (dueño), `newOwnerId` (destinatario), `transferredAt` y `requestedAt` (opcional:
    los eventos anteriores a este cambio no lo traen; sin él se usa `transferredAt`).
- **Efecto** (con el lock del servidor; nada en un servidor borrado):
  - `requested`: inserta la solicitud del destinatario (`kind = 'request'`, `PENDING`,
    `created_at = requestedAt`). Si ya existía (aunque esté resuelta), no hace nada.
  - Resoluciones: la solicitud pasa a `ACCEPTED`/`REJECTED`/`CANCELLED` con
    `resolved_at`, solo si seguía `PENDING` (la primera resolución vale). Si su
    `requested` no había llegado, se inserta ya resuelta y el tardío no la reabre.
  - Aceptada o rechazada (y solo si esa resolución fue la que valió): inserta el aviso
    del resultado al dueño (`kind = 'accepted' | 'rejected'`, `created_at =
resolvedAt`). Cancelada: ningún aviso nuevo.
  - **`ownership.transferred` de más de 24 h** (`now() - transferredAt`) no hace nada:
    es el backlog que servers acumuló mientras nadie consumía este evento.
- Si cambió algo, emite `ownership_transfer.updated` a los dos usuarios (ver
  `socket-events.md`) y manda push (ver `push-notifications.md`): al destinatario por
  una solicitud nueva y al dueño por el resultado. Una cancelación no manda push.

## discordia-messaging

Evento plano, sin envoltura (`publishEvent` en
`discordia-messaging/src/infra/rabbitmq.ts`).

### `message.created`

- **Campos usados:** `eventId`, `channelId`, `messageId` (timeuuid), `authorId`,
  `createdAt`, `mentions` (opcional: `[]` si no hay), `serverId` (messaging lo publica
  cuando su chequeo de membresía lo devuelve; sigue siendo opcional) y
  `parentChannelId` (opcional, solo si el canal es un hilo: el canal del que salió).
- **Campos ignorados:** `bucket`, `edited`, `deleted`, `mentionedRoles`, `mentionsEveryone`
  y `clientMsgId`. **`content`** se descarta al parsear: no se persiste ni se loguea.<br>
  `mentions` son ids ya validados por messaging contra los miembros del servidor: es un
  dato estructurado, no el `content`, así que sí se consume. Con CA2 (mención a roles) y
  CA3 (`@everyone`), `mentions` ya viene **expandido** con los miembros de los roles
  aceptados o con todos los miembros del servidor, así que el fan-out de abajo no cambia;
  `mentionedRoles` y `mentionsEveryone` se aceptan pero se descartan porque la
  notificación es por usuario y no necesita metadata de la mención.
- **Efecto:**
  - Upsert en `channels`: `last_message_id` y `last_message_at` se actualizan solo si
    `createdAt` es posterior al `last_message_at` existente (o si es NULL).
  - `server_id = COALESCE(existente, serverId)`.
  - Si el canal **ya** tiene `deleted_at` (llegó después de su `channel.deleted` o
    `server.deleted`), no se toca nada: se registra como procesado sin cambios.
  - Si el `server_id` resultante está en `deleted_servers`, el canal queda con
    `deleted_at` de ese borrado (`server.deleted` solo pudo marcar los canales que ya
    conocía) y queda solo la lápida: sin puntero al mensaje ni señalador del autor.
  - Upsert en `read_states` del autor con
    `last_read_at = GREATEST(existente, createdAt)`: tu propio mensaje no te deja el
    canal como no leído.
  - Antes de la transacción (H-06), los ids de `mentions` que no pueden ver el canal se
    descartan (`POST /internal/channels/{id}/visibility` de servers, con caché): no se les
    guarda la mención ni se les avisa. Cubre `@everyone` y las menciones de rol, que
    llegan expandidas por usuario. Si servers no responde, se guardan todas, como antes.
  - Por cada id de `mentions` (excluyendo al `authorId`): inserta una fila en `mentions`
    (una notificación por usuario mencionado, idempotente por `(user_id, message_id)`),
    **solo si el canal, tal como quedó, está vivo**: con `server_id` conocido y sin
    `deleted_at` (la misma condición que `channel.activity`; un `server.deleted` también
    marca sus canales). El `server_id` de la fila es el del canal. Las menciones de un
    mensaje viejo (que no avanza el canal) también se guardan.
  - La mención no guarda estado de lectura: está leída cuando el punto de lectura del
    canal (`GREATEST(last_read_at, read_all_at, joined_at)`) alcanza su `created_at`.
  - Preferencias de notificación (ADR 0005): en un hilo, la del hilo si el usuario la
    configuró; si no, la de `parentChannelId`; después la regla de siempre (servidor
    silenciado absoluto). Se leen en la misma consulta (`scope_id IN (hilo, padre)`).
    `parentChannelId` solo cambia eso: los no leídos, las menciones y el historial
    siguen siendo del hilo. Sin el campo, el hilo se resuelve como cualquier canal.

### `message.deleted`

- **Campos usados:** `eventId`, `channelId`, `messageId` y `serverId` (opcional). El resto
  (`authorId`, `deletedBy`, `byModerator`, `edited`, `createdAt`, `bucket`) se descarta;
  `content` viene vacío por contrato y, si llegara, se descarta igual.
- **Efecto (H-11):**
  - Borra las filas de `mentions` de ese mensaje en ese canal, de todos los mencionados
    (`@everyone` y roles también, porque se guardan expandidos por usuario; un hilo es un
    canal más). Salen del historial (`GET /read-states/history`) y del `mentionCount`.
  - Deja una lápida en `deleted_messages`: un `message.created` del mismo mensaje que se
    aplique después (reintento o desorden) actualiza la actividad del canal como siempre,
    pero no vuelve a guardar sus menciones ni avisa. Toma el mismo advisory lock por
    servidor que `message.created`. Las lápidas se purgan con el canal.
  - A cada mencionado que tenía esa mención **sin leer** (posterior a su punto de lectura)
    le emite `read_state.updated` con su punto de lectura efectivo y el nuevo `mentionCount`
    del canal (ver `docs/contracts/socket-events.md`).
  - **No** cambia `channels.last_message_*`: notifications no conoce el mensaje anterior
    del canal. Si el borrado era el último, el canal sigue sin leer hasta el próximo ack.
- **DMs:** `dm.deleted` no se consume. Los DMs no tienen menciones en notifications
  (`direct_inbox`, no `mentions`) y ese evento trae `content`.

### `dm.created`

Mensaje directo nuevo (contrato en `discordia-messaging`,
`docs/contracts/direct-messages.contract.md`). Evento plano, como `message.created`:

```json
{
  "eventId": "uuid",
  "type": "dm.created",
  "conversationId": "uuid",
  "messageId": "timeuuid",
  "senderId": "uuid",
  "recipientId": "uuid",
  "createdAt": "ISO"
}
```

- **Campos usados:** todos. No trae `content`, y si trajera algún campo de más, el
  parseo lo descarta. Se rechaza (DLQ) si `senderId` es igual a `recipientId`.
- **Garantías de messaging:** se publica solo para mensajes nuevos (no para reintentos,
  ediciones, borrados ni reacciones), nunca si hay un bloqueo, y después de guardar el
  mensaje. Es best effort, sin outbox: si el broker falla, el DM existe pero no llega acá.
- **No se consumen** `dm.updated`, `dm.deleted` ni `dm.reaction.*`: traen el contenido del
  mensaje (o su snapshot). Por eso un DM borrado sigue contando hasta que se lee.
- **Efecto** (`applyDmCreated`):
  - Upsert en `direct_conversations` con los participantes ordenados
    (`LEAST`/`GREATEST`): `last_message_at` solo avanza si `createdAt` es posterior.
  - Upsert en `direct_read_states` del remitente con
    `last_read_at = GREATEST(existente, createdAt)`: su propio DM no le queda sin leer y,
    además, lee lo que tenía de la otra persona hasta ese momento.
  - Inserta la fila del destinatario en `direct_inbox`, idempotente por
    `(recipient_id, message_id)`: el mismo mensaje con otro `eventId` no duplica.
  - Si los participantes del evento no coinciden con los de la conversación ya guardada
    (messaging deriva `conversationId` del par), no se guarda nada: evento inconsistente.
  - Sin lock: cada sentencia es un upsert atómico de una fila y no hay un invariante
    entre tablas (a diferencia de los eventos con `serverId`).
- **Bloqueos:** messaging no publica eventos de bloqueo. Los DMs recibidos antes de un
  bloqueo siguen contando como sin leer hasta que se lee la conversación (limitación
  aceptada, ver [ADR 0002](../adr/ADR-0002-dm-notifications.md)).

## discordia-voice

Envoltura igual a la de servers (`discordia-voice/src/call-service.ts`, `publish`): los datos
de negocio van en `payload`; `eventId` y `type` en la raíz. Exchange `discordia.voice`
(topic, durable), routing key = `type`. Voice publica también `call.accepted` y
`call.ended`, y eventos de presencia: **no se enlazan**, la app los recibe por el socket de
voice.

### `call.incoming`

Llamada privada nueva que empezó a sonar para el destinatario.

```json
{
  "eventId": "uuid",
  "type": "call.incoming",
  "occurredAt": "ISO",
  "to": ["uuid del destinatario"],
  "payload": {
    "callId": "uuid",
    "conversationId": "uuid",
    "callerId": "uuid",
    "calleeId": "uuid",
    "caller": { "name": "…", "avatarUrl": null },
    "expiresAt": "ISO"
  }
}
```

- **Campos usados:** `payload.callId`, `payload.conversationId`, `payload.callerId`,
  `payload.calleeId` y `payload.expiresAt`. `to`, `occurredAt` y `payload.caller` (nombre y
  avatar) se descartan: el push no lleva nombres (ADR 0003, punto 4). Se rechaza (DLQ) si
  `callerId` es igual a `calleeId`.
- **Efecto:** solo un push al `calleeId` (tipo `call`). No hay proyección ni tablas: la
  llamada vive en voice. El `eventId` se registra en `processed_events`, así una reentrega no
  avisa dos veces.
- **Garantías de voice:** se publica con confirmación y persistente; si el aviso no sale,
  voice cancela la llamada. Es at-least-once.
- **Vigencia:** el notifier no manda el push si `expiresAt` ya pasó cuando le toca enviarlo
  (evento demorado o reintentos), y usa lo que le queda de timbre como TTL.

## discordia-users

US Amigos. Users publica desde su outbox (`discordia-users/app/core/events.py`, ver
`discordia-users/docs/EVENTOS_RABBITMQ.md`). La envoltura es igual a la de voice:
`{ eventId, type, occurredAt, payload }`. Exchange `discordia.users` (topic, durable),
routing key = `type`, mensajes persistentes y con confirmación. Es at-least-once y **sin
orden garantizado**: los eventos son avisos y el cliente vuelve a pedir
`GET /users/me/friends`.

### `friend.request.created`

```json
{
  "eventId": "uuid",
  "type": "friend.request.created",
  "occurredAt": "ISO",
  "payload": { "requesterId": "uuid", "addresseeId": "uuid", "createdAt": "ISO" }
}
```

- **Efecto:** `friend.updated` `request_received` al `addresseeId` y `request_sent` al
  `requesterId` (sus otras pestañas y dispositivos).
- Se rechaza (DLQ) si `requesterId` es igual a `addresseeId`.

### `friend.request.accepted`

`payload: { requesterId, addresseeId, acceptedAt }`. `requesterId` mandó la solicitud y
`addresseeId` la aceptó (a mano, o mandando una solicitud cruzada).

- **Efecto:** `friend.updated` `request_accepted` a los dos, cada uno con el otro.

### `friend.removed`

`payload: { userId, otherUserId, reason, removedAt }`. `userId` la borró. `reason` es
`declined`, `cancelled` o `removed`.

- **Efecto:** `friend.updated` `removed` a los dos. `reason` se valida pero **no se
  reenvía**: no se le avisa a nadie "te rechazaron".

En los tres: no hay proyección ni tablas (las amistades viven en users). El `eventId` se
registra en `processed_events`, así una reentrega no avisa dos veces.

# Incidentes de plataforma

Origen: módulo de incidentes de discordia-notifications, exchange topic durable `discordia.platform`.
Routing key: `platform.status.updated`. Cola durable con DLQ:
`discordia-notifications.platform`. Envelope:

```json
{ "eventId": "UUID", "type": "platform.status.updated", "payload": {} }
```

El módulo de incidentes conserva la notificación pendiente en Cassandra hasta el publisher
confirm de RabbitMQ. Las reentregas se deduplican por `eventId` en `processed_events`.
No hay proyección de incidentes ni copia de contenido: después del commit se emite
una invalidación global por Socket.IO. Los eventos tardíos también invalidan;
los clientes recuperan el estado vigente con REST, por lo que el orden no importa.
