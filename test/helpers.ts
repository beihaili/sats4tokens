import type { GatewayLike, GatewayServerIntervals, ShopLike } from '../src/gateway-server.ts';

export const DISABLED_INTERVALS: GatewayServerIntervals = {
  gwTickMs: 0,
  notifyMs: 0,
  bitcoinScanMs: 0,
  stableTickMs: 0,
  autoTopupMs: 0,
  funnelFlushMs: 0,
  poolCheckMs: 0,
};

export function stubGateway(overrides: Partial<GatewayLike> = {}): GatewayLike {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    mintUrl: 'https://mint.example',
    mintReady: false,
    mintError: 'offline test gateway',
    balance: () => 0,
    watch: () => {},
    serial: <T>(fn: () => Promise<T>): Promise<T> => {
      const run = queue.then(fn, fn);
      queue = run.catch(() => {});
      return run;
    },
    ensureQuote: async () => { throw new Error('mint unavailable'); },
    payWithToken: async () => { throw new Error('mint unavailable'); },
    withdrawAsToken: async () => { throw new Error('mint unavailable'); },
    checkSoon: () => {},
    tick: async () => {},
    ...overrides,
  };
}

export function stubShop(available = 10_000, overrides: Partial<ShopLike> = {}): ShopLike {
  return {
    url: 'http://127.0.0.1:1',
    pool: async () => ({ quota: available, owed: 0, available }),
    balance: async () => undefined,
    models: async () => [],
    usage: async () => ({ used: 0, remaining: 0, calls: [], totalCalls: 0 }),
    createKey: async () => { throw new Error('unused in test'); },
    topUp: async () => undefined,
    remaining: async () => undefined,
    freeToken: async () => { throw new Error('unused in test'); },
    resetFreeToken: async () => { throw new Error('unused in test'); },
    recentCalls: async () => [],
    ...overrides,
  };
}
