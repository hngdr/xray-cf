import { appRoot } from '@prisma/composer';
import { variable } from '@prisma/composer-prisma-cloud';
import proxy from './dist/service.js';

export default appRoot('uuuy', ({ provision }) => {
  const uuid = provision(variable.secret({ name: 'UUID' })); // Authenticates VLESS proxy clients.
  const wsPath = provision(variable({ name: 'WS_PATH' })); // WebSocket path VLESS clients connect through.
  provision(proxy, { input: { uuid, wsPath } });
});
