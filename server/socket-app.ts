import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import type { IncomingMessage } from 'node:http';
import { PROTOCOL } from '../runtime/protocol.ts';

/** A LAN application uses its own protocol over authenticated browser sessions. */
export interface AppSession {
  host: boolean;
  name: string;
  send(value: unknown): number;
  close(code: number, reason: string): void;
}
export interface SocketApp {
  pages: readonly string[];
  path: string;
  open(session: AppSession): { message(value: unknown, bytes: number): void; close(): void };
}
type Authorize = (token: unknown, request: IncomingMessage) => 'host' | 'guest' | null;

export function appSocket(app: SocketApp, authorize: Authorize) {
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    perMessageDeflate: false,
  });
  server.on('connection', (ws: WebSocket, request: IncomingMessage) => {
    let handler: ReturnType<SocketApp['open']> | undefined;
    let lastPong = performance.now();
    const heartbeat = setInterval(() => {
      if (performance.now() - lastPong > 6500) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 2000);
    const deadline = setTimeout(() => {
      if (!handler) ws.close(4003, 'Join timed out');
    }, 8000);
    ws.on('pong', () => {
      lastPong = performance.now();
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearInterval(heartbeat);
      clearTimeout(deadline);
      handler?.close();
    });
    ws.on('message', (raw: RawData, binary: boolean) => {
      if (binary) {
        ws.close(4003, 'Expected a JSON message');
        return;
      }
      let value;
      try {
        value = JSON.parse(raw.toString());
      } catch {
        ws.close(4003, 'Invalid JSON');
        return;
      }
      if (handler) {
        handler.message(value, (raw as Buffer).byteLength);
        return;
      }
      const role = authorize(value?.token, request);
      if (
        value?.type !== 'hello' ||
        value.protocol !== PROTOCOL ||
        !role ||
        typeof value.name !== 'string' ||
        !value.name.trim() ||
        value.name.length > 64
      ) {
        ws.close(4003, 'Invalid or expired invitation');
        return;
      }
      clearTimeout(deadline);
      handler = app.open({
        host: role === 'host',
        name: value.name.trim(),
        send(message) {
          if (ws.readyState !== WebSocket.OPEN) return 0;
          if (ws.bufferedAmount > 16 * 1024 * 1024) {
            ws.terminate();
            return 0;
          }
          const data = JSON.stringify(message);
          ws.send(data);
          return Buffer.byteLength(data);
        },
        close(code, reason) {
          ws.close(code, reason);
        },
      });
    });
  });
  return server;
}
