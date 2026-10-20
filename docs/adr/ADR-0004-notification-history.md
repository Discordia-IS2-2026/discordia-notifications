# ADR 0004 — Centro de notificaciones con historial

- Estado: Propuesto
- Fecha: 2026-10-19
- Autores: (completar)
- Repos afectados: `discordia-notifications`
- Relacionado con: SCRUM-82, ADR 0001 (menciones), ADR 0002 (DMs), ADR 0003 (push)

## Contexto

SCRUM-82 pide un centro de notificaciones: si el usuario tuvo menciones o DMs en los
últimos días, ve un listado cronológico de esa actividad con acceso directo a cada
conversación (CA1), o se le indica que no hay notificaciones (CA2), con paginación.

Los datos ya existen. `mentions` tiene una fila por mención recibida y `direct_inbox` una
por DM recibido, las dos con `created_at`. "Leído" ya está definido por el punto de
lectura del canal o de la conversación (ADR 0001 y 0002).

## Decisión

1. **El historial se deriva de `mentions` + `direct_inbox`, sin tabla nueva.** Un
   `UNION ALL` de las dos fuentes, cada una con su índice nuevo
   `(user_id | recipient_id, created_at DESC, message_id DESC)` y su propio `LIMIT`, y
   el merge arriba. No hay doble escritura, ni backfill, ni un estado que se pueda
   desincronizar de los no leídos.
2. **`read` se calcula con el punto de lectura**, igual que los no leídos. Para eso se
   factorizaron `channelReadPoints` (canales vivos de membresías activas, con
   `GREATEST(last_read_at, read_all_at, joined_at)`) y `directReadPoints`
   (conversaciones propias, con `GREATEST(last_read_at, read_all_at)`). `unreadChannels`,
   `unreadDirects` y el historial se arman sobre ellos: un ack o un ack-all marcan leído
   el ítem sin tocarlo. No hay "marcar esta notificación como leída" por separado.
3. **Los mismos filtros que los no leídos:** solo menciones de canales vivos (la condición
   de `isLiveChannel`) de servidores con membresía activa, y solo DMs de conversaciones de
   las que el usuario es participante. Un canal o servidor borrado, o una membresía
   revocada, sacan esas menciones del historial.
4. **Paginación por cursor (keyset), no por offset.** El orden es
   `(created_at, type, message_id)` descendente; `type` desempata entre una mención y un
   DM del mismo instante, y `message_id` entre dos del mismo tipo. El cursor es opaco
   (base64url de `created_at|type|message_id`), con `created_at` en microsegundos, como
   lo guarda PostgreSQL. Así una página nunca repite ni saltea aunque lleguen ítems
   nuevos mientras se pagina, y cada página cuesta lo mismo.
5. **Ventana configurable** (`NOTIFICATION_HISTORY_DAYS`, 30 por defecto): acota el
   recorrido y cumple el "en los últimos días" de la historia. No se borra nada fuera de
   la ventana: las filas siguen sirviendo para los conteos.
6. **Sin contenido de mensajes ni nombres.** Igual que el resto del servicio: el ítem
   trae ids (`serverId`/`channelId` o `conversationId`, `messageId`, autor o remitente)
   y el cliente resuelve los nombres con sus APIs. El `id` (`mention:<messageId>` o
   `dm:<messageId>`) es estable y único, para usarlo como key.
7. **Path `GET /read-states/history`.** El gateway ya rutea `/read-states` con
   `injectUserId`: no hace falta una ruta nueva. Un `/notifications/*` en el gateway
   habría convivido con `/notifications/socket.io`, el path del socket.

## Alternativas descartadas

- **Una tabla `notifications` propia, escrita por las proyecciones.** Duplica lo que ya
  está en `mentions` y `direct_inbox` y obliga a mantener su estado de lectura en
  paralelo al punto de lectura.
- **Paginación por offset.** Con ítems nuevos llegando en vivo, repite o saltea
  resultados, y cuesta más cuanto más profunda es la página.
- **Estado de lectura por notificación (`read_at`).** Ya se descartó en ADR 0001: dos
  definiciones de "leído" terminan contradiciéndose (badge en 0 con notificaciones sin
  leer, o al revés).

## Consecuencias

- Migración nueva con los dos índices del historial.
- Refactor sin cambio de comportamiento: `unreadChannels` y `unreadDirects` pasan a
  armarse sobre `channelReadPoints` y `directReadPoints`.
- Una mención de un canal que se borró, o de un servidor del que el usuario salió,
  desaparece del historial (no hay a dónde llevarlo).
- Los DMs de un usuario bloqueado siguen apareciendo hasta que pasan la ventana, igual
  que en los no leídos (ADR 0002).
