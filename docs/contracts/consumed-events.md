# Eventos consumidos por discordia-notifications

Este servicio mantiene una proyección local (membresías, canales y señaladores de
lectura) para calcular los "no leídos": compara la última actividad de cada canal
(`channels.last_message_at`) con hasta cuándo leyó cada usuario
(`read_states.last_read_at`). No publica eventos en RabbitMQ. Los efectos de tiempo real
(rooms y `channel.activity`) están en [`socket-events.md`](socket-events.md).

## Colas

| Cola                                | Exchange (tipo topic)                                 | Routing keys                                                                                                            |
| ----------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `discordia-notifications.servers`   | `discordia.servers` (`RABBITMQ_SERVERS_EXCHANGE`)     | `membership.added`, `membership.revoked`, `server.deleted`, `channel.deleted`, `server.suspended`, `server.reactivated` |
| `discordia-notifications.messaging` | `discordia.messaging` (`RABBITMQ_MESSAGING_EXCHANGE`) | `message.created`                                                                                                       |

Ambas colas son durables y tienen su DLQ: `<cola>.dlq`, detrás del exchange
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

### `server.deleted`

- **Campos usados:** `payload.serverId` y `payload.deletedAt`.
- **Efecto:**
  - Inserta en `deleted_servers` (idempotente: se conserva el primer `deletedAt`).
  - Cierra las membresías abiertas del servidor: `left_at = deletedAt` y `occurred_at`
    pasa a ser el mayor entre el existente y `deletedAt`.
  - Marca `deleted_at = deletedAt` en los canales del servidor que todavía no lo
    tienen.

### `server.suspended` / `server.reactivated`

- **Campos usados:** `payload.serverId` y `payload.suspendedAt` / `payload.reactivatedAt`.
  `reason`, `suspendedBy` y `channelIds` se descartan en el parseo.
- **Efecto:** upsert en `server_suspensions` (`suspended` true/false) solo si el
  timestamp es más nuevo que el `occurred_at` guardado: una suspensión que llega tarde
  después de la reactivación (o al revés) se ignora. Toma el lock del servidor.
- Mientras `suspended` es true, `GET /read-states` no devuelve canales de ese servidor.
  No se tocan membresías, canales ni señaladores: al reactivarse vuelve a aparecer
  como estaba.
- Emite `server.suspended` / `server.reactivated` a `server:{serverId}` (ver
  `socket-events.md`).

### `channel.deleted`

- **Campos usados:** `payload.serverId`, `payload.channelId` y `payload.deletedAt`.
- **Efecto:** upsert en `channels` con
  `deleted_at = COALESCE(existente, deletedAt)` y
  `server_id = COALESCE(existente, serverId)`. Si el canal no existía, queda una lápida
  sin datos de mensajes.

## discordia-messaging

Evento plano, sin envoltura (`publishEvent` en
`discordia-messaging/src/infra/rabbitmq.ts`).

### `message.created`

- **Campos usados:** `eventId`, `channelId`, `messageId` (timeuuid), `authorId`,
  `createdAt` y `serverId` (opcional: hoy messaging no lo publica).
- **Campos ignorados:** `bucket`, `edited`, `deleted` y `clientMsgId`. **`content`**
  se descarta al parsear: no se persiste ni se loguea.
- **Efecto:**
  - Upsert en `channels`: `last_message_id` y `last_message_at` se actualizan solo si
    `createdAt` es posterior al `last_message_at` existente (o si es NULL).
  - `server_id = COALESCE(existente, serverId)`.
  - Si el `server_id` resultante está en `deleted_servers`, el canal queda con
    `deleted_at` de ese borrado: `server.deleted` solo pudo marcar los canales que ya
    conocía.
  - Upsert en `read_states` del autor con
    `last_read_at = GREATEST(existente, createdAt)`: tu propio mensaje no te deja el
    canal como no leído.
