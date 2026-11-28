import { type } from 'arktype';
import { field, secretString } from '@prisma/composer/arktype';
import { compute } from '@prisma/composer-prisma-cloud';
import nodeBuild from '@prisma/composer/node';
/**
 * The proxy service: a VLESS-over-WebSocket server. The VLESS client UUID is
 * the credential that authenticates proxy clients; the WebSocket path is the
 * second path check clients must connect through.
 */
export default compute({
    name: 'proxy',
    deps: {},
    input: type({
        uuid: secretString(),
        wsPath: field(type('string')),
    }),
    build: nodeBuild({
        module: import.meta.url,
        dir: '.',
        entry: './server.js',
        dependencies: 'external',
    }),
});
