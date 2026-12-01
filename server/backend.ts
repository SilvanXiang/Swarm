import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { randomBytes } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { Coordinator, type Link, type Peer } from '../runtime/coordinator.ts';
import { PROBE_BYTES, PROBE_MAGIC, PROTOCOL, VERSION, type SlotProgress } from '../runtime/protocol.ts';
import { appSocket, type SocketApp } from './socket-app.ts';

export interface Setup {
  token: string;
  invites: { name: string; url: string }[];
  version: string;
}

export interface BackendContext {
  cluster: Coordinator;
  setup(): Setup;
  sendState(): void;
}

export interface BackendOptions {
  port?: number;
  bind?: string;
  apps?: readonly SocketApp[];
  /** Custom routes under /api/ require loopback and the host bearer token. */
  handle?: (
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    context: BackendContext,
  ) => boolean | Promise<boolean>;
  onHostJoin?: (cluster: Coordinator) => void;
}

function loopback(req: IncomingMessage) {
  return (
    ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress ?? '') &&
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host ?? '')
  );
}
export function json(res: ServerResponse, status: number, body: unknown) {
  res
    .writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    .end(JSON.stringify(body));
}
function lanAddresses() {
  const nets = Object.entries(networkInterfaces()).flatMap(([name, items]) =>
    (items ?? [])
      .filter(
        (a) => a.family === 'IPv4' && !a.internal && !/^(169\.254\.|198\.(18|19)\.)/.test(a.address),
      )
      .map((a) => ({ name, ip: a.address })),
  );
  function rank(n: (typeof nets)[number]) {
    if (/wi-?fi|wlan|airport/i.test(n.name)) return 0;
    if (
      /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.ip) &&
      !/virtual|vmware|docker|wsl|vpn/i.test(n.name)
    )
      return 1;
    return 2;
  }
  return nets.sort((a, b) => rank(a) - rank(b));
}
function validHello(h: Record<string, unknown>) {
  return (
    h.type === 'hello' &&
    h.protocol === PROTOCOL &&
    typeof h.identity === 'string' &&
    /^[\da-f]{32}$/.test(h.identity) &&
    typeof h.name === 'string' &&
    h.name.length > 0 &&
    h.name.length <= 64 &&
    typeof h.agent === 'string' &&
    h.agent.length <= 500 &&
    Number.isInteger(h.threads) &&
    Number(h.threads) >= 1 &&
    Number(h.threads) <= 4 &&
    Array.isArray(h.kernels) &&
    h.kernels.length > 0 &&
    h.kernels.length <= 16 &&
    h.kernels.every((k) => typeof k === 'string' && k.length <= 80)
  );
}
export async function startBackend({
  port = 4317,
  bind = '0.0.0.0',
  apps = [],
  handle,
  onHostJoin,
}: BackendOptions = {}) {
  const cluster = new Coordinator(),
    hostKey = randomBytes(24).toString('hex'),
    joinKey = randomBytes(12).toString('base64url');
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  const mounts = new Map(
    apps.map((app) => [
      app.path,
      appSocket(app, (token, req) =>
        token === hostKey && loopback(req) ? 'host' : token === joinKey ? 'guest' : null,
      ),
    ]),
  );
  let actualPort = port;
  const setup = (): Setup => {
    const nets = bind === '127.0.0.1' ? [] : lanAddresses();
    const addresses = nets.length ? nets : [{ name: 'Loopback', ip: '127.0.0.1' }];
    return {
      token: hostKey,
      version: VERSION,
      invites: addresses.map((n) => ({
        name: n.name,
        url: 'http://' + n.ip + ':' + actualPort + '/join#' + joinKey,
      })),
    };
  };
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    const url = URL.parse(req.url ?? '/', 'http://localhost');
    if (!url) {
      json(res, 400, { error: 'Invalid URL' });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      if (!loopback(req)) {
        json(res, 403, { error: 'Open the host console on this computer' });
        return;
      }
      if (url.pathname === '/api/setup' && req.method === 'GET') {
        json(res, 200, setup());
        return;
      }
      if (req.headers.authorization !== 'Bearer ' + hostKey) {
        json(res, 403, { error: 'Host credentials required' });
        return;
      }
      if (url.pathname === '/api/state' && req.method === 'GET') {
        json(res, 200, cluster.state());
        return;
      }
      if (url.pathname === '/api/report' && req.method === 'GET') {
        if (!cluster.run?.finalDevices) {
          json(res, 409, { error: 'Run is incomplete' });
          return;
        }
        json(res, 200, { run: cluster.state().run, devices: cluster.run.finalDevices });
        return;
      }
      if (url.pathname === '/api/stop' && req.method === 'POST') {
        if (!cluster.stop(Number(url.searchParams.get('run')))) {
          json(res, 409, { error: 'That run is no longer active' });
          return;
        }
        sendState();
        res.writeHead(204).end();
        return;
      }
    }
    if (handle && (await handle(req, res, url, { cluster, setup, sendState }))) return;
    if (url.pathname.startsWith('/api/')) json(res, 404, { error: 'Unknown endpoint' });
    else res.writeHead(404).end();
  };
  const server = createServer((req, res) => {
    void serve(req, res).catch((error) => {
      console.error('Swarm HTTP request:', error);
      if (res.headersSent) res.destroy();
      else json(res, 500, { error: 'Request failed' });
    });
  });
  server.on('upgrade', (req, socket, head) => {
    const endpoint = req.url === '/socket' ? wss : mounts.get(req.url ?? '');
    if (!endpoint || (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
      socket.destroy();
      return;
    }
    endpoint.handleUpgrade(req, socket, head, (ws) => endpoint.emit('connection', ws, req));
  });
  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    let peer: Peer | undefined,
      pingAt = -1,
      probeAt = -1,
      lastProbe = -Infinity;
    const link: Link = {
      send(msg) {
        if (ws.readyState === WebSocket.OPEN) {
          const data = JSON.stringify(msg);
          peer?.traffic(cluster.clock(), Buffer.byteLength(data), false);
          ws.send(data);
        }
      },
      close(code, reason) {
        if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
      },
    };
    const sayPing = () => {
      pingAt = cluster.clock();
      link.send({ type: 'ping', at: pingAt });
    };
    const deadline = setTimeout(() => {
      if (!peer) ws.close(4003, 'Join timed out');
    }, 12000);
    const heartbeat = setInterval(() => {
      if (peer?.link === link) sayPing();
    }, 2000);
    ws.on('message', (raw: Buffer, binary: boolean) => {
      const now = cluster.clock();
      if (peer && peer.link !== link) return;
      if (peer) {
        peer.traffic(now, raw.byteLength, true);
        peer.lastSeen = now;
      }
      if (binary && peer) {
        if (raw.length === PROBE_BYTES && raw.readUInt32LE(0) === PROBE_MAGIC && probeAt >= 0) {
          cluster.probe(peer, raw.length, now - probeAt);
          probeAt = -1;
          return;
        }
        cluster.result(peer, new DataView(raw.buffer, raw.byteOffset, raw.byteLength));
        return;
      }
      if (binary || raw.length > 4096) {
        ws.close(4003, 'Invalid message');
        return;
      }
      let m;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        ws.close(4003, 'Invalid JSON');
        return;
      }
      if (!m || typeof m !== 'object') {
        ws.close(4003, 'Invalid message');
        return;
      }
      if (!peer) {
        const host = m.token === hostKey && loopback(req);
        if (!validHello(m) || (!host && m.token !== joinKey)) {
          ws.close(4003, 'Invalid or expired invitation');
          return;
        }
        clearTimeout(deadline);
        peer = cluster.join(
          {
            identity: host ? 'host' : m.identity,
            name: m.name,
            host,
            threads: m.threads,
            agent: m.agent,
            kernels: m.kernels,
          },
          link,
        );
        if (host) onHostJoin?.(cluster);
        link.send({ type: 'state', state: cluster.state() });
        sayPing();
        return;
      }
      if (m.type === 'leave') {
        cluster.drop(peer);
        return;
      }
      if (
        m.type === 'pong' &&
        m.at === pingAt &&
        Array.isArray(m.slots) &&
        m.slots.length <= peer.threads
      ) {
        const valid = m.slots.every(
          (s: SlotProgress) =>
            s &&
            Number.isInteger(s.task) &&
            Number.isInteger(s.lease) &&
            Number.isInteger(s.row) &&
            s.row >= 0,
        );
        if (!valid) {
          cluster.drop(peer, 4003, 'Invalid worker progress');
          return;
        }
        cluster.latency(peer, now - pingAt);
        pingAt = -1;
        cluster.progress(peer, m.slots);
        if (now - lastProbe > 12000) {
          lastProbe = probeAt = now;
          link.send({ type: 'probe' });
        }
      }
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(deadline);
      clearInterval(heartbeat);
      if (peer?.link === link) cluster.drop(peer);
    });
  });
  function sendState() {
    const state = cluster.state();
    for (const p of cluster.peers.values()) p.link?.send({ type: 'state', state });
  }
  const broadcast = setInterval(() => {
    cluster.tick();
    sendState();
  }, 500);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, bind, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (e) {
    clearInterval(broadcast);
    throw e;
  }
  actualPort = (server.address() as { port: number }).port;
  return {
    cluster,
    port: actualPort,
    setup: setup(),
    getSetup: setup,
    sendState,
    url: 'http://127.0.0.1:' + actualPort,
    async close() {
      clearInterval(broadcast);
      for (const endpoint of [wss, ...mounts.values()]) {
        for (const sock of endpoint.clients) sock.terminate();
        endpoint.close();
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
