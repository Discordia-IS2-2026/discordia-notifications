# Eventos de Socket.IO de discordia-notifications

Eventos en tiempo real para mantener actualizados los "no leídos" del cliente sin
hacer polling de `GET /read-states`. Son **avisos**: el estado de verdad sigue siendo
`GET /read-states`, y el cliente lo vuelve a pedir al conectar y al reconectar
(Socket.IO no reenvía lo emitido mientras el socket estaba caído).

## Conexión

- **Path:** `/notifications/socket.io`. No es el default `/socket.io`, que usa
  `discordia-messaging` detrás del mismo gateway.
- **Auth:** el access token va en `auth.token` del handshake. Tiene que estar firmado
  con `JWT_SECRET`, tener `type: "access"` y no ser anterior a
  `password_revoked:{userId}` en Redis.
- **Transporte:** si se pasa por el gateway, solo WebSocket (`transports: ['websocket']`).

Errores de handshake (`connect_error`, `error.message`):

| Mensaje                                             | Causa                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| `missing or invalid access token in handshake auth` | Sin token, token inválido o vencido, o de tipo `refresh`           |
| `access token has been revoked`                     | Token anterior a un reset de contraseña                            |
| `revocation check failed`                           | Falló el chequeo de revocación                                     |
| `could not load server memberships, please retry`   | Falló la consulta de membresías. Transitorio: el cliente reintenta |

## Rooms

| Room                | Quién está                                              |
| ------------------- | ------------------------------------------------------- |
| `user:{userId}`     | Todos los sockets del usuario (pestañas y dispositivos) |
| `server:{serverId}` | Los sockets de los miembros activos del servidor        |

- **Al conectar:** el socket entra a `user:{userId}` y a `server:{serverId}` por cada
  membresía abierta (`left_at` NULL) de un servidor no borrado. Es el criterio de
  `GET /read-states`, salvo que **incluye los servidores suspendidos**: el socket tiene
  que estar en la room para recibir `server.reactivated`.
- **En caliente:** siempre después del commit y solo si el evento se aplicó (no si fue
  duplicado o llegó tarde).
  - `membership.added`: se emite `member.added` a `server:{serverId}` y después los
    sockets del usuario entran a esa room.
  - `membership.revoked`: los sockets del usuario salen de `server:{serverId}`.
  - `server.deleted`: se emite `server.deleted` a `server:{serverId}` y después todos
    los sockets salen de esa room.
  - `server.suspended` / `server.reactivated`: los sockets **siguen** en la room.
  - `server.updated`: se emite `server.updated` a `server:{serverId}`; no mueve rooms.
  - `member.timeout.*`: se emite `member.timeout.changed` a `server:{serverId}` y
    `user:{userId}`; no mueve rooms.
- **Varias instancias:** las rooms y los emits pasan por el redis-adapter (key
  `discordia-notifications`), así que alcanzan a los sockets de todas las instancias.

**Ventana conocida:** un `membership.*` aplicado mientras un socket todavía está en el
handshake (entre la consulta de membresías y el fin de la conexión) no lo alcanza.
Queda corregido en la próxima reconexión.

## Eventos (servidor → cliente)

Los timestamps son ISO 8601 en UTC y los ids son UUID en minúsculas. Ningún evento lleva
el contenido de los mensajes. Los eventos pueden llegar duplicados: aplicarlos dos
veces tiene que dar el mismo resultado.

### `channel.activity`

- **Room:** `user:{userId}` de cada miembro activo del servidor que **puede ver el canal**
  (H-06): notifications le pregunta a servers (`POST /internal/channels/{id}/visibility`,
  con caché de 45 s) después del commit. Un hilo se ve si se ve su canal padre. Si servers
  no responde, no se emite (fail-closed): lo recuperan con `GET /read-states`. Sin
  visibilidad configurada (tests), sigue yendo a `server:{serverId}`. El payload no cambia.
- **Cuándo:** después del commit de un `message.created` que **avanzó** el último
  mensaje del canal.
- **Cuándo no se emite:**
  - Si el evento fue duplicado o llegó tarde (un mensaje más viejo que el último
    conocido).
  - Si solo completó el `server_id` del canal.
  - Si el canal no tiene `server_id` conocido o está borrado.
- **`serverId`:** el que quedó guardado en el canal (del evento o de antes).

```json
{
  "serverId": "uuid",
  "channelId": "uuid",
  "lastMessageId": "timeuuid",
  "lastMessageAt": "2026-09-30T12:00:00.000Z",
  "authorId": "uuid"
}
```

El autor también lo recibe. El backend ya avanzó su señalador, así que el cliente no
debería marcarle el canal como no leído si `authorId` es el usuario actual.

### `mention.received`

- **Room:** `user:{userId}`. Le llega a **todos** los sockets del usuario mencionado
  (pestañas y dispositivos).
- **Cuándo:** después del commit de un `message.created` cuyas `mentions` incluyen al
  usuario y no es el autor (la auto-mención no notifica). Solo si la fila en `mentions`
  se insertó (evento aplicado), y eso solo pasa en un canal vivo: con `server_id`
  conocido y sin borrar, la misma condición que `channel.activity`. Una mención en un
  canal o servidor borrado no se guarda ni se avisa.
- **Qué es:** el **aviso** de la notificación destacada. El resaltado del mensaje en el
  canal ya lo resuelve el cliente con el evento `message.created` de
  `discordia-messaging` (que lleva `mentions`); este evento solo avisa "te mencionaron".
- **Datos:** ids, el `createdAt` del mensaje (no el momento del aviso) y `notify`,
  nunca contenido.
- **`notify`** ([ADR 0005](../adr/ADR-0005-notification-settings.md)): si se muestra como
  notificación destacada (toast, banner). Es `false` si el canal o el servidor están
  silenciados o si el nivel efectivo es `none`. El evento se emite **igual**: alimenta el
  contador de menciones. El cliente no muestra el aviso con `notify: false`. Un cliente
  viejo que no conoce el campo lo trata como `true`.
- **A quien no puede ver el canal (`VIEW_CHANNEL`) no se le emite** (H-06), ni tampoco si
  no se pudo saber (servers caído, fail-closed; el contador se recupera con
  `GET /read-states`). A quien no ve el canal tampoco se le guarda la mención.

```json
{
  "serverId": "uuid",
  "channelId": "uuid",
  "messageId": "timeuuid",
  "authorId": "uuid",
  "createdAt": "2026-09-30T12:00:00.000Z",
  "notify": true
}
```

- **Leída:** la mención no tiene estado propio. Está leída cuando el punto de lectura
  del canal (el mismo de `GET /read-states`: el mayor entre el último ack del canal, el
  último ack-all y la fecha de ingreso al servidor) alcanza su `createdAt`. El cliente
  lleva la cuenta con `mentionCount` de `GET /read-states` y de `read_state.updated`.
- Entrega **at-most-once**, igual que `channel.activity`: no hay buffer para sockets
  desconectados. Lo que se perdió se recupera al (re)conectar con `GET /read-states`,
  que trae el `mentionCount` de cada canal (ver
  [ADR 0001](../adr/ADR-0001-menciones-persistidas.md)).

### `channel.notification`

- **Room:** `user:{userId}`.
- **Cuándo:** después del commit de un `message.created` que avanzó un canal vivo, a cada
  miembro con nivel efectivo `all` en ese canal que lo puede ver, salvo el autor y salvo
  quien ya recibe un `mention.received` por el mismo mensaje (una sola notificación).
- **Qué es:** el aviso destacado de "mensaje nuevo" del nivel `all` (#65). No va al
  historial del centro de notificaciones ni cambia los no leídos (eso es `channel.activity`).
- **Datos:** solo ids y el `createdAt` del mensaje.

```json
{
  "serverId": "uuid",
  "channelId": "uuid",
  "messageId": "timeuuid",
  "authorId": "uuid",
  "createdAt": "2026-09-30T12:00:00.000Z"
}
```

### `notification_settings.updated`

- **Room:** `user:{userId}`: las otras pestañas y dispositivos del usuario.
- **Cuándo:** después de un `PUT` o `DELETE` en `/notification-settings/…`.
- **Datos:** la preferencia tal como quedó. `level: null` y `muted: false` es "sin
  configurar" (se borró: hereda).

```json
{
  "scopeType": "channel",
  "scopeId": "uuid",
  "serverId": "uuid",
  "level": "all",
  "muted": false
}
```

### `read_state.updated`

- **Room:** `user:{userId}`. Le llega a **todos** los sockets del usuario, incluido el
  de la pestaña que hizo el ack. Sirve para sincronizar pestañas y dispositivos.
- **Cuándo:** después de un `POST /read-states/:channelId/ack` o un
  `POST /read-states/ack-all` que respondió 204, y después de un `message.deleted` a cada
  mencionado que tenía esa mención sin leer (con el mismo payload que tras un ack de
  canal: su punto de lectura efectivo, sin cambios, y el `mentionCount` que le queda).
- **Valor:** siempre el **efectivo guardado**. Como el señalador nunca retrocede, un
  ack con un mensaje más viejo emite el valor que ya estaba.

Después de un ack de canal, con `mentionCount`: las menciones del canal que siguen sin
leer (posteriores al punto de lectura que quedó; 0 si el canal ya no está sin leer):

```json
{ "channelId": "uuid", "lastReadAt": "2026-09-30T12:34:56.789Z", "mentionCount": 0 }
```

Después de un ack-all, sin `mentionCount`: "todo leído" hasta `readAllAt` deja en 0 las
menciones de todos los canales, así que el campo sería redundante (y el evento no es de
un canal):

```json
{ "readAllAt": "2026-09-30T13:00:00.000Z" }
```

El cliente distingue los dos por la presencia de `channelId` o de `readAllAt`.

El ack-all también deja leídos todos los DMs hasta `readAllAt` (unreadCount 0 en todas
las conversaciones): no hay un evento aparte para eso.

### `dm.activity`

- **Room:** `user:{recipientId}`. Solo al destinatario: el remitente nunca lo recibe.
- **Cuándo:** después del commit de un `dm.created` que guardó la fila del destinatario
  (DM nuevo para él). No se emite si el evento fue duplicado o inconsistente.
- **Datos:** ids y el `createdAt` del mensaje, nunca el contenido.

```json
{
  "conversationId": "uuid",
  "senderId": "uuid",
  "messageId": "timeuuid",
  "createdAt": "2026-10-20T12:00:00.000Z"
}
```

- Como `mention.received`, se emite también si el DM llega tarde: el cliente lo
  descarta si `createdAt` no es posterior a su punto de lectura de esa conversación.
- Entrega at-most-once: lo perdido se recupera con `directs` de `GET /read-states`.

### `dm_read_state.updated`

- **Room:** `user:{userId}`, todos sus sockets.
- **Cuándo:**
  - después de un `POST /read-states/directs/:conversationId/ack` que respondió 204;
  - después de un `dm.created` propio que avanzó el punto de lectura del remitente (sus
    otras pestañas y dispositivos dejan de contar lo que tenía sin leer ahí).
- **Valor:** el `lastReadAt` efectivo guardado y los DMs que siguen sin leer.

```json
{ "conversationId": "uuid", "lastReadAt": "2026-10-20T12:00:00.000Z", "unreadCount": 0 }
```

Es un evento aparte de `read_state.updated` a propósito: los clientes actuales
distinguen ese evento por `channelId`/`readAllAt`, y un tercer formato les haría tratar
una conversación como canal.

### `member.added`

- **Room:** `server:{serverId}`. Se emite **antes** de que los sockets del nuevo
  miembro entren a la room, así que le llega a los que ya estaban y no al nuevo.
- **Cuándo:** después del commit de un `membership.added` que se aplicó (no si fue
  duplicado o llegó tarde). Incluye al dueño al crear el servidor, cuando la room
  todavía está vacía.
- **Uso:** el cliente vuelve a pedir el listado de miembros del servidor.

```json
{ "serverId": "uuid", "userId": "uuid" }
```

### `server.suspended` y `server.reactivated`

- **Room:** `server:{serverId}`.
- **Cuándo:** después del commit de un `server.suspended` / `server.reactivated` de
  discordia-servers que se aplicó (no si fue duplicado o llegó tarde).
- **Uso:** el cliente marca el servidor como suspendido (o activo), sale de sus vistas
  si las tenía abiertas y vuelve a pedir `GET /servers/me` y `GET /read-states`. No
  incluye el motivo de la suspensión: es información del staff.

```json
{ "serverId": "uuid" }
```

### `server.updated`

- **Room:** `server:{serverId}`, así que llega a todos los miembros conectados del
  servidor (aunque no lo tengan abierto) y a nadie más.
- **Cuándo:** después del commit de un `server.updated` de discordia-servers (SCRUM-53:
  el owner o un administrador editó nombre, ícono o banner) que se aplicó: no si el
  `eventId` ya estaba procesado, ni si su `updatedAt` no es posterior al último
  reemitido para ese servidor, ni si el servidor ya se borró.
- **Uso:** el cliente reemplaza `name`, `iconUrl` y `bannerUrl` del servidor en su lista
  (rail, encabezado, banner) sin pedir `GET /servers/me`. Trae el estado vigente
  completo, no solo lo que cambió. `null` en `iconUrl` o `bannerUrl` significa sin
  imagen. Conviene ignorarlo si `updatedAt` no es posterior al que ya tiene (por ejemplo,
  si `GET /servers/me` ya trajo uno más nuevo). Si el socket estaba caído, el cambio se
  ve en el próximo `GET /servers/me`.

```json
{
  "serverId": "uuid",
  "name": "Nuevo nombre",
  "iconUrl": "https://discordia-api.duckdns.org/discordia-media/server_icon/uuid.png",
  "bannerUrl": null,
  "updatedAt": "2026-10-29T15:00:00.000Z"
}
```

### `server.deleted`

- **Room:** `server:{serverId}`.
- **Cuándo:** después del commit de un `server.deleted` de discordia-servers que se
  aplicó, **antes** de sacar los sockets de la room (si no, nadie lo recibiría). Lo
  dispara tanto el borrado del owner como el del staff.
- **Uso:** el cliente saca el servidor de la lista y, si lo tenía abierto, sale de sus
  vistas. No incluye quién lo borró ni el motivo.

```json
{ "serverId": "uuid" }
```

### `report.created` y `report.resolved`

- **Room:** `user:{userId}` de cada moderador del servidor (owner y roles con permiso
  para revisar reportes, según discordia-servers). Un miembro común nunca los recibe.
- **Cuándo:** después del commit del evento homónimo de discordia-servers: un miembro
  reportó un mensaje o un usuario, o un moderador cerró un reporte.
- **Uso:** con `report.created` el cliente avisa al moderador conectado y recarga la
  lista de pendientes si la tiene abierta; con `report.resolved` saca ese reporte de
  la lista. Solo ids: el detalle (motivo, texto) se pide con
  `GET /servers/{serverId}/reports`. Si el socket estaba caído, la lista se ve
  completa en el próximo GET.

```json
{ "serverId": "uuid", "reportId": "uuid", "targetType": "MESSAGE", "createdAt": "2026-10-31T12:00:00.000Z" }
{ "serverId": "uuid", "reportId": "uuid", "status": "DISMISSED", "resolvedBy": "uuid", "resolvedAt": "2026-10-31T13:00:00.000Z" }
```

### `member.timeout.changed`

- **Rooms:** `server:{serverId}` y `user:{userId}` (el afectado), en una sola emisión.
  Socket.IO entrega una vez por socket aunque esté en las dos.
  - `server:{serverId}` llega a los moderadores (y al resto de los miembros
    conectados), para que actualicen la marca de la lista de miembros.
  - `user:{userId}` cubre al afectado aunque su socket no esté en la room del
    servidor: puede estar en la ventana del handshake, o haberse ido del servidor
    (el aislamiento sobrevive a irse).
- **Cuándo:** después del commit de un `member.timeout.updated` (aislar, reemplazar o
  levantar) o de un `member.timeout.expired` (vencimiento) de discordia-servers. No se
  reemite si el `eventId` ya estaba procesado.
- **Uso:** es solo un aviso. No trae `until` ni dice si quedó aislado o no, porque
  `expired` puede llegar viejo. El cliente vuelve a pedir el estado:
  - el afectado recarga `GET /servers/{serverId}/channels` (`effectivePermissions`
    sin `SEND_MESSAGES` = aislado) y su fila de `GET /servers/{serverId}/members`
    (`timedOutUntil`);
  - los moderadores recargan `GET /servers/{serverId}/members` (`timedOutUntil` de
    `userId`).
  - Si el socket estaba caído, el próximo GET ya trae el estado vigente.

```json
{ "serverId": "uuid", "userId": "uuid" }
```

### `friend.updated`

- **Room:** `user:{id}` de cada uno de los dos usuarios, con una emisión por usuario.
- **Cuándo:** después de procesar un `friend.request.created`, `friend.request.accepted` o
  `friend.removed` de discordia-users (US Amigos). No se reemite si el `eventId` ya estaba
  procesado.
- **`kind`**, desde el punto de vista de quien lo recibe:
  - `request_received`: `userId` me mandó una solicitud (el cliente muestra el aviso y
    suma el contador de pendientes).
  - `request_sent`: le mandé una a `userId` desde otra pestaña o dispositivo.
  - `request_accepted`: `userId` y yo pasamos a ser amigos.
  - `removed`: ya no hay relación con `userId`. No dice si fue un rechazo, una
    cancelación o una eliminación.
- **Uso:** es un aviso. El cliente vuelve a pedir `GET /users/me/friends` (los eventos
  pueden llegar fuera de orden) y resuelve el nombre de `userId` con la API de users.

```json
{ "kind": "request_received", "userId": "uuid", "at": "ISO" }
```

### `ownership_transfer.updated`

- **Room:** `user:{id}` de cada uno de los dos usuarios de la transferencia (el
  destinatario y el dueño), una emisión por usuario.
- **Cuándo:** después de procesar un `ownership.transfer.requested`,
  `ownership.transfer.rejected`, `ownership.transfer.cancelled` u
  `ownership.transferred` que cambió algo, y por cada solicitud pendiente que cancela un
  `server.deleted`. No se reemite si el `eventId` ya estaba procesado ni si el evento
  llegó tarde (0 filas).
- **`status`:** el estado de la transferencia: `PENDING` (pedida), `ACCEPTED`,
  `REJECTED` o `CANCELLED`.
- **`reason`:** solo con `CANCELLED`: `OWNER`, `RECIPIENT_LEFT`, `RECIPIENT_KICKED`,
  `RECIPIENT_BANNED` (de servers) o `SERVER_DELETED`; `null` en los demás.
- **`unreadCount`:** avisos de transferencia sin leer de quien lo recibe, después del
  cambio (el punto de la campana, igual que `GET /read-states/ownership-transfers`). No
  es el contador de menciones.
- **Uso:** es un aviso de sincronización, no una notificación: no se muestra como toast.
  El cliente vuelve a pedir la lista a servers (`GET /ownership-transfers/me`) para la
  corona y fija el punto de la campana con `unreadCount`.

```json
{
  "transferId": "uuid",
  "serverId": "uuid",
  "status": "CANCELLED",
  "reason": "RECIPIENT_LEFT",
  "unreadCount": 0
}
```

### `ownership_transfer.read_state`

- **Room:** `user:{id}`.
- **Cuándo:** después de `POST /read-states/ownership-transfers/ack`, para las otras
  pestañas y dispositivos del usuario.
- `POST /read-states/ack-all` no lo emite: su `read_state.updated` con `readAllAt`
  también deja en 0 los avisos de transferencia.

```json
{ "unreadCount": 0 }
```

## Garantías

- Los emits van siempre después del commit, nunca dentro de la transacción.
- Un fallo al emitir se loguea en `warn` (solo tipo de evento e ids) y no afecta el ack
  a RabbitMQ ni la respuesta HTTP.
- Entrega **at-most-once**: no hay reintentos ni buffer para sockets desconectados. El
  cliente reconcilia con `GET /read-states`.

## Ejemplo

```js
import { io } from 'socket.io-client';

const socket = io('http://localhost:4040', {
  path: '/notifications/socket.io',
  auth: { token: accessToken },
  transports: ['websocket'],
});

socket.on('channel.activity', (event) => {
  /* marcar event.channelId como no leído */
});
socket.on('dm.activity', (event) => {
  /* sumar 1 a event.conversationId, si createdAt es posterior al punto de lectura */
});
socket.on('dm_read_state.updated', (event) => {
  /* fijar unreadCount de event.conversationId */
});
socket.on('read_state.updated', (event) => {
  /* event.channelId ? marcar ese canal leído : marcar todo leído */
});
```

# Estado de plataforma

`platform.status.updated`, payload `{}`: se envía a la room `platform:status`,
a la que entra cada socket después de autenticar su JWT y comprobar revocación.
Solo invalida el snapshot: el cliente consulta `GET /platform/status` para obtener
el estado actual y los incidentes activos. También consulta al reconectar para
recuperar eventos perdidos mientras estuvo desconectado. No habilita publicar ni
resolver incidentes: esas operaciones siguen exigiendo rol staff en el gateway.
