# ADR 0001 — Menciones persistidas y aviso en tiempo real

- Estado: Propuesto
- Fecha: 2026-10-16
- Autores: (completar)
- Repos afectados: `discordia-notifications`
- Relacionado con: contrato de mensajería (`discordia-messaging`), épico de roles/permisos (pendiente)

## Contexto

La US de menciones (CA1) pide que el usuario mencionado reciba una **notificación destacada**.
Hoy `discordia-notifications` solo calcula "no leídos" (proyección de membresías, canales y
señaladores de lectura): no persiste ninguna notificación ni emite nada dirigido a un usuario
por haber sido mencionado. Los eventos que emite (`channel.activity`, `read_state.updated`)
son avisos para la UI de no leídos, no notificaciones.

Además, se quiere que esta base sea **ampliable a un centro de notificaciones / push** más
adelante, sin rehacer el modelo.

`discordia-messaging` ya valida las menciones contra los miembros del servidor y las publica
como dato estructurado (`mentions: string[]`) en `message.created`. El `content` nunca se
persiste ni se loguea en este servicio.

## Decisión

Para CA1, "notificación destacada" = **resaltado + aviso**, con respaldo persistido:

1. **Consumir `mentions`** del evento `message.created` (ids ya validados por messaging).
2. **Persistir** una fila por usuario mencionado en una tabla `mentions`
   (`user_id`, `server_id`, `channel_id`, `message_id`, `author_id`, `created_at`),
   idempotente por `(user_id, message_id)`. Se ignora la auto-mención, y solo se guarda
   en canales vivos (con `server_id` conocido y sin borrar: la misma condición que
   `channel.activity`). Esta tabla es el **seam del futuro centro de notificaciones/push**.
3. **El "leído" sale de read-states, no de la tabla.** La mención no tiene `read_at`:
   está leída cuando el punto de lectura del canal
   (`GREATEST(read_states.last_read_at, user_settings.read_all_at,
server_memberships.joined_at)`, el mismo que define un canal sin leer) alcanza su
   `created_at`. Así, los mismos acks (`POST /read-states/:channelId/ack` y `ack-all`)
   marcan leídas las menciones. `GET /read-states` y `read_state.updated` exponen
   `mentionCount` por canal.
4. **Emitir `mention.received`** a la room `user:{userId}` (ya existente) para el aviso en
   vivo, con el `createdAt` del mensaje.
5. El **resaltado** del mensaje no lo hace este servicio: el cliente ya recibe
   `message.created` (con `mentions`) por el WebSocket de `discordia-messaging`.

La inserción se hace dentro de la transacción de la proyección (junto con `processed_events`),
y el `mention.received` se emite después del commit y solo si la proyección aplicó.

## Alternativas descartadas

- **Solo emitir por socket, sin persistir.** El aviso es at-most-once: un usuario offline lo
  pierde y no queda respaldo para el centro de push. Contradice el objetivo de ser ampliable.
- **`read_at` propio en `mentions`.** Daba dos nociones de "leído" sin relación: abrir el
  canal (ack) no marcaba la mención, y habría hecho falta otra API para marcarlas. Con el
  punto de lectura de read-states hay una sola regla y ningún endpoint nuevo. A cambio,
  una mención no se puede marcar leída sin leer el canal hasta ese mensaje.
- **Recalcular las menciones en notifications parseando `content`.** Rompe la regla de no
  persistir ni loguear contenido, y duplicaría la validación de membresía que ya hace
  messaging (con acceso a `discordia-servers`).

## Consecuencias

- Tabla nueva `mentions` + migración de Prisma.
- Nuevo efecto de tiempo real `mention.received` en `RealtimeNotifier`.
- Una fila por `(usuario, mensaje)`; la misma mención entregada dos veces no duplica (dedupe
  por `eventId` y por clave única).
- La entrega del aviso sigue siendo **at-most-once**; el respaldo es la fila persistida,
  que el cliente recupera como `mentionCount` en `GET /read-states` al (re)conectar.
- Índice `(user_id, channel_id, created_at)` para contar las menciones pendientes por canal.
- Las filas no se borran ante `channel.deleted`, `server.deleted` o `membership.revoked`:
  dejan de contar porque esos canales y servidores salen de `GET /read-states`.
- `content` nunca se persiste ni se loguea: solo ids (`userId`, `channelId`, `messageId`,
  `authorId`).
- Los roles/`@everyone` (CA2/CA3) no cambian este modelo: cuando existan, messaging expandirá
  los tokens a la lista de `mentions` y esta proyección no necesita cambios.
- **Editar** un mensaje para agregar/quitar menciones y re-notificar queda fuera de alcance.
