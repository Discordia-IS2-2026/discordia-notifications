# ADR 0006: invalidaciones de incidentes por el socket de notificaciones

Estado: aceptado.

La ubicación de la API, Cassandra y el publisher fue actualizada por
[ADR 0007](./ADR-0007-platform-ownership.md): ahora pertenecen al servicio de
notificaciones. Se mantiene el protocolo de eventos de este ADR.

El estado y los incidentes se almacenan en Cassandra por el gateway. La web los
consultaba cada 15 segundos, abriendo dos ciclos independientes para el aviso y
la pantalla de estado.

Se reutiliza RabbitMQ y el WebSocket autenticado existente de notifications. El
gateway guarda una notificación pendiente en la misma fila y escritura condicional
del incidente; un worker la publica con confirmación del broker. Notifications
consume `platform.status.updated`, deduplica con `processed_events` y emite una
invalidación vacía a la room global de usuarios autenticados, después del commit.

El consumidor no replica datos ni modifica incidentes. La web consulta REST al
recibir la invalidación, abrir la pantalla, reconectar o recuperar el foco. Las
reentregas y el desorden solo generan una consulta del estado vigente. Los permisos
para publicar, resolver y eliminar siguen validándose en el gateway.

El broker puede estar caído sin perder las notificaciones pendientes en Cassandra.
Los incidentes eliminados se ocultan de REST de inmediato y se purgan al confirmar
su evento. Los clientes desconectados recuperan lo perdido al reconectar; no hay
historial de notificaciones de plataforma en el navegador ni polling del estado.

Contratos: [consumidos](../contracts/consumed-events.md) y
[Socket.IO](../contracts/socket-events.md).
