// uso: TOKEN=<access token> node scripts/watch-notifications.mjs [url]
// url: http://localhost:4040 (directo, default) o http://localhost:3000 (por el gateway).
import { io } from 'socket.io-client';

const token = process.env.TOKEN;
if (!token) {
  console.error('Falta TOKEN=<access token>');
  process.exit(1);
}

const socket = io(process.argv[2] ?? 'http://localhost:4040', {
  path: '/notifications/socket.io',
  auth: { token },
  // El gateway autentica el upgrade con ?token= (directo a 4040 alcanza con auth).
  query: { token },
  transports: ['websocket'],
});

socket.on('connect', () => console.log(new Date().toISOString(), 'conectado', socket.id));
socket.on('connect_error', (error) => console.error('connect_error:', error.message));
socket.on('disconnect', (reason) => console.log('desconectado:', reason));
socket.onAny((event, payload) => console.log(new Date().toISOString(), event, payload));
