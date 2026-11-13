# Notificaciones push de discordia-notifications

Payload que este servicio manda por Web Push (VAPID) y que recibe el Service Worker del
cliente en el evento `push` (`event.data.json()`). Decisiones en
[ADR 0003](../adr/ADR-0003-web-push.md). Endpoints de suscripción y preferencias: OpenAPI
(`GET /openapi.json`, tag `Push`).

## Cuándo se manda

| Origen                           | A quién                                                      | Tipo      |
| -------------------------------- | ------------------------------------------------------------ | --------- |
| `message.created` con `mentions` | Cada usuario con una fila nueva en `mentions` (no el autor)  | `mention` |
| `message.created` (nivel `all`)  | Cada miembro con nivel efectivo `all` que no esté mencionado | `message` |
| `dm.created`                     | El destinatario, si se guardó su fila en `direct_inbox`      | `dm`      |
| `call.incoming` (voice)          | El destinatario de la llamada, mientras sigue sonando        | `call`    |

- **Mensajes de canal (`mention` y `message`):** solo si el nivel efectivo del usuario lo
  permite (silenciado o `none`: nada; `mentions`: solo menciones; `all`: todo) y si puede
  ver el canal según discordia-servers (si no se sabe, no se manda: fail-closed). Ver
  [ADR 0005](../adr/ADR-0005-notification-settings.md). Los DMs no tienen preferencias por
  conversación: solo `push_enabled`.

- Después del commit y solo si el evento se aplicó: un duplicado, un DM repetido o una
  mención en un canal borrado no mandan nada.
- A todas las suscripciones del usuario (`push_subscriptions`), salvo que tenga
  `push_enabled = false` o ninguna suscripción.
- Si el conteo actual ya es 0 (lo leyó antes de que saliera el push), no se manda.
- Se manda aunque el usuario tenga la app abierta: el Service Worker decide si lo
  muestra (por ejemplo, no mostrarlo si hay una pestaña visible en esa conversación).
- El ack, el ack-all y `PUT /push/preferences` nunca mandan push.

## Payload

JSON, sin contenido de mensajes ni nombres de usuarios, canales o servidores. Todos los
ids son UUID en minúsculas tal como llegaron en el evento.

### `mention`

```json
{
  "type": "mention",
  "title": "Nueva mención",
  "body": "Te mencionaron en un canal",
  "tag": "mention:<channelId>",
  "url": "/servers/<serverId>/channels/<channelId>",
  "serverId": "uuid",
  "channelId": "uuid",
  "messageId": "timeuuid",
  "mentionCount": 1
}
```

- `body` con `mentionCount > 1`: `"Tenés N menciones sin leer en un canal"`.
- `mentionCount`: menciones sin leer del usuario en ese canal al momento del envío (el
  mismo valor que `GET /read-states`).

### `dm`

```json
{
  "type": "dm",
  "title": "Nuevo mensaje directo",
  "body": "Tenés 2 mensajes directos sin leer",
  "tag": "dm:<conversationId>",
  "url": "/messages/<conversationId>",
  "conversationId": "uuid",
  "messageId": "timeuuid",
  "unreadCount": 2
}
```

- `body` con `unreadCount = 1`: `"Tenés 1 mensaje directo sin leer"`.
- `unreadCount`: DMs sin leer de esa conversación al momento del envío.

### `message`

```json
{
  "type": "message",
  "title": "Mensajes nuevos",
  "body": "Hay mensajes nuevos en un canal",
  "tag": "channel:<channelId>",
  "url": "/servers/<serverId>/channels/<channelId>",
  "serverId": "uuid",
  "channelId": "uuid",
  "messageId": "timeuuid"
}
```

- Se manda solo si el canal sigue sin leer. El `data` de Expo es
  `{ "type": "message", "serverId", "channelId", "messageId" }` (la app lo abre como una
  mención).

### `call`

```json
{
  "type": "call",
  "title": "Llamada entrante",
  "body": "Te están llamando por un chat directo",
  "tag": "call:<callId>",
  "url": "/messages/<conversationId>",
  "callId": "uuid",
  "conversationId": "uuid",
  "expiresAt": "ISO"
}
```

- Sin el nombre de quien llama (ADR 0003): la app lo muestra al abrir la conversación.
- Solo suena si la llamada sigue vigente: no se manda si `expiresAt` ya pasó, y el TTL (web
  y Expo) es lo que le queda de timbre (entre 1 s y el TTL por defecto), porque un aviso
  tardío de una llamada cortada solo confunde. No hay conteo de no leídos que consultar.
- El Service Worker debería mostrarla con `requireInteraction` y no ocultarla porque haya
  una pestaña abierta en otra pantalla: si la pestaña está visible, la app ya muestra el
  aviso propio y el SW puede omitirla. El `data` de Expo es
  `{ "type": "call", "callId", "conversationId", "expiresAt" }` y la app abre la
  conversación `conversationId`.
- Respeta `push_enabled`. Voice ya verificó que no haya bloqueo entre las dos personas.
- Si la llamada se corta antes de que el aviso se vea, el cliente puede cerrarla por `tag`.

### Campos comunes

| Campo   | Uso en el Service Worker                                                                 |
| ------- | ---------------------------------------------------------------------------------------- |
| `title` | `registration.showNotification(title, …)`                                                |
| `body`  | `options.body`                                                                           |
| `tag`   | `options.tag`: una notificación nueva del mismo canal o conversación reemplaza la previa |
| `url`   | Ruta relativa del front (`src/routes/AppRoutes.tsx` de discordia-web) para el click      |

### Dispositivos mobile (Expo Push)

A los dispositivos (`kind = 'expo'`, `POST /push/devices`) se les manda un mensaje de la
API de Expo por dispositivo, con el mismo `title` y `body` y `data` solo con ids (sin
`tag` ni `url`, que son de la web):

```json
{
  "to": "ExponentPushToken[…]",
  "title": "Nueva mención",
  "body": "Te mencionaron en un canal",
  "data": { "type": "mention", "serverId": "…", "channelId": "…", "messageId": "…" },
  "sound": "default",
  "priority": "high",
  "channelId": "default"
}
```

- `data` de un DM: `{ "type": "dm", "conversationId": "…", "messageId": "…" }`.
- `channelId: "default"`: el canal de notificaciones de Android que crea la app.
- La app decide qué abrir al tocarla: mención → el canal (`serverId`, `channelId`); DM →
  la conversación (`conversationId`).

## Garantías de entrega

- **Best effort**, como Socket.IO: los reintentos son en memoria. Si el proceso se
  reinicia con envíos en curso, esos push se pierden (los no leídos no).
- TTL de 1 hora en el push service: un dispositivo offline más tiempo no lo recibe.
- Respuestas del push service:

| Respuesta              | Qué hace                                                  |
| ---------------------- | --------------------------------------------------------- |
| 2xx                    | Listo                                                     |
| 404, 410               | Borra la suscripción (el navegador ya no la tiene)        |
| 400, 413 y otros 4xx   | `warn`, sin reintentar                                    |
| 429, 5xx, red, timeout | Hasta 2 reintentos (1 s y 2 s); si sigue fallando, `warn` |

- Hasta 10 envíos simultáneos en total. Un fallo nunca afecta el ack del evento ni los
  no leídos.
- Logs solo con tipo, `userId` e id de la suscripción: nunca el endpoint ni las claves.
- **Expo Push:** un envío batch por efecto (lotes de 100). `DeviceNotRegistered` en el
  ticket o en el receipt (pedido una vez, ~15 min después, en memoria) borra el
  dispositivo; otros errores de ticket o receipt van a `warn`. 429, 5xx y errores de red
  se reintentan 2 veces (1 s y 2 s). El token nunca se loguea.
