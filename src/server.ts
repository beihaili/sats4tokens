import { createGatewayServer } from './gateway-server.ts';

const app = await createGatewayServer();
const { port } = await app.listen();
console.log(app.startupBanner(port));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    app.flush();
    process.exit(0);
  });
}
