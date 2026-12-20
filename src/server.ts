import { createGatewayServer } from './gateway-server.ts';

const app = await createGatewayServer({ closeGraceMs: 2_000 });
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExit = setTimeout(() => {
      app.flush();
      process.exit(0);
    }, 3_000);
    forceExit.unref();
    void app.close().finally(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  });
}

try {
  const { port } = await app.listen();
  console.log(app.startupBanner(port));
} catch (e) {
  if (!shuttingDown) throw e;
}
