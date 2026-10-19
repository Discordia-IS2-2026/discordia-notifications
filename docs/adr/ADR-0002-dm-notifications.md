# ADR 0002 — No leídos de mensajes directos

- Estado: Propuesto
- Fecha: 2026-10-18
- Autores: (completar)
- Repos afectados: `discordia-notifications`
- Relacionado con: contrato de DMs de `discordia-messaging`
  (`docs/contracts/direct-messages.contract.md`, ADR 0003 de messaging), ADR 0001
  (menciones)

## Contexto

`discordia-messaging` implementó mensajes directos (DMs): conversaciones de exactamente
dos participantes fijos, sin servidor ni canal. Publica `dm.created` en
`discordia.messaging` con `{ eventId, conversationId, messageId, senderId, recipientId,
createdAt }`, sin contenido, solo para mensajes nuevos y nunca si hay un bloqueo. El
resto de los eventos de DM (`dm.updated`, `dm.deleted`, `dm.reaction.*`) traen el
contenido del mensaje.

Este servicio calcula los no leídos de canales con `channels.last_message_at >
GREATEST(read_states.last_read_at, user_settings.read_all_at,
server_memberships.joined_at)` y cuenta las menciones contra ese mismo punto de lectura.
Se quiere lo mismo para DMs, con contador (badge con número).

## Decisión

1. **Una conversación es un "canal sin servidor".** Mismo modelo que los canales: última
   actividad por conversación, un punto de lectura por participante y un ack por timeuuid
   que nunca retrocede.
2. **Tablas paralelas, no `read_states`/`channels`.** `direct_conversations`
   (participantes ordenados, con CHECK, y `last_message_at`), `direct_read_states`
   (`last_read_at` por usuario y conversación) y `direct_inbox` (un DM recibido por
   fila). Reusar `read_states` mezclaría ids de canal y de conversación en la misma
   tabla: el ack de canal (que no chequea membresía) podría mover el punto de lectura de
   un DM, y cualquier cambio en la consulta de canales afectaría a los DMs.
3. **Contador por fila, sin `read_at`.** Igual que las menciones: un DM está sin leer si
   `created_at > GREATEST(direct_read_states.last_read_at, user_settings.read_all_at)`, y
   `unreadCount` es la cantidad. No hay `joined_at`: el primer DM ya cuenta. La
   definición vive en un solo lugar (`unreadDirects`), como `unreadChannels`.
4. **El ack-all también aplica a DMs**, porque `read_all_at` es parte del punto de
   lectura. No hace falta un evento aparte: `read_state.updated { readAllAt }` alcanza.
5. **Solo se consume `dm.created`.** No se enlazan los demás eventos de DM para no
   recibir contenido. El remitente avanza su propio punto de lectura (como el autor en
   canales), y un evento cuyos participantes no coinciden con la conversación guardada
   no cambia nada.
6. **Eventos de tiempo real propios**, a `user:{id}` y solo con ids:
   `dm.activity` al destinatario, y `dm_read_state.updated` después del ack de DM o de
   un DM propio. Se separan de `read_state.updated` para no romper a los clientes que ya
   lo distinguen por `channelId`/`readAllAt`.
7. **Sin lock por conversación.** El lock por servidor existe porque hay un invariante
   entre tablas (una membresía abierta en un servidor borrado). En DMs cada sentencia es
   un upsert atómico de una fila (`GREATEST`, `DO NOTHING`) y no hay ese tipo de invariante.

## Alternativas descartadas

- **Reusar `read_states` y `channels` con `server_id` NULL.** `listUnread` ya descarta
  los canales sin servidor y sin membresía; adaptarlo cambiaría el comportamiento de los
  canales. Ver punto 2.
- **Un evento `read_state.updated` unificado con `conversationId`.** Un tercer formato
  de payload en el mismo evento haría que los clientes actuales trataran la
  conversación como un canal.
- **Consumir `dm.deleted` para descontar DMs borrados.** Trae el contenido; además,
  un borrado no debería cambiar lo que el usuario ya vio o no vio.

## Consecuencias

- Migración nueva con las tres tablas, un índice `(recipient_id, conversation_id,
created_at)` y un CHECK escrito a mano (`first_user_id < second_user_id`).
- `GET /read-states` agrega `directs`; `servers` no cambia.
- `POST /read-states/directs/:conversationId/ack`: 404 si el usuario no es participante.
  Una conversación de la que nunca llegó un `dm.created` tampoco existe acá (404).
- **Limitación aceptada — bloqueos:** messaging no publica eventos de bloqueo. Los DMs
  recibidos antes de un bloqueo siguen contando como sin leer hasta que se lee la
  conversación (ack de DM o ack-all).
- Un DM editado o borrado sigue contando como recibido hasta que se lee.
- La entrega es best effort de punta a punta (sin outbox en messaging, at-most-once en
  el socket): lo perdido en vivo se recupera con `GET /read-states`, salvo que el
  `dm.created` nunca haya llegado a RabbitMQ.
