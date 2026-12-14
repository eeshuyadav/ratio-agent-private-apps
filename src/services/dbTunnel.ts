import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { cfg } from '../config.ts';
import { addEvent } from '../db.ts';
import { getSecret, putSecret } from './credentials.ts';

export const BRIDGE_PORT = 3307;

export function rotateTunnelToken(projectId: string): string {
  const token = `dbt_${randomBytes(24).toString('hex')}`;
  putSecret(projectId, 'db_tunnel_token', token);
  return token;
}

export function tunnelToken(projectId: string): string {
  return getSecret(projectId, 'db_tunnel_token') ?? rotateTunnelToken(projectId);
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function attachDbTunnel(server: Server): void {
  const wss = new WebSocketServer({ noServer: true });
  const [host, port] = (cfg.devDbTunnelTarget ?? '127.0.0.1:3308').split(':');

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const m = /^\/dbtunnel\/([a-z0-9]+)$/i.exec(new URL(req.url ?? '/', 'http://x').pathname);
    if (!m || cfg.devDbMode !== 'external') {
      socket.destroy();
      return;
    }
    const projectId = m[1];
    wss.handleUpgrade(req, socket, head, (ws) => {
      let tcp: ReturnType<typeof connect> | null = null;
      const pending: Buffer[] = [];
      const timer = setTimeout(() => ws.close(4401, 'no token'), 10_000);

      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (!tcp) {
          clearTimeout(timer);
          const expected = getSecret(projectId, 'db_tunnel_token');
          if (isBinary || !expected || !same(data.toString('utf8'), expected)) {
            addEvent(projectId, 'db-tunnel-rejected');
            ws.close(4403, 'bad token');
            return;
          }
          tcp = connect({ host, port: Number(port) });
          tcp.on('connect', () => {
            for (const b of pending.splice(0)) tcp?.write(b);
          });
          tcp.on('data', (b) => ws.readyState === ws.OPEN && ws.send(b, { binary: true }));
          tcp.on('close', () => ws.close());
          tcp.on('error', () => ws.close(1011, 'database unreachable'));
          return;
        }
        if (tcp.readyState === 'open') tcp.write(data);
        else pending.push(Buffer.from(data));
      });
      ws.on('close', () => {
        clearTimeout(timer);
        tcp?.destroy();
      });
      ws.on('error', () => tcp?.destroy());
    });
  });
}

export const BRIDGE_SCRIPT = `import net from 'node:net';
const { TUNNEL_URL, TUNNEL_TOKEN } = process.env;
net
  .createServer((sock) => {
    sock.pause();
    const ws = new WebSocket(TUNNEL_URL);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      ws.send(TUNNEL_TOKEN);
      sock.resume();
    };
    sock.on('data', (d) => ws.send(d));
    ws.onmessage = (e) => sock.write(Buffer.from(e.data));
    ws.onclose = () => sock.destroy();
    ws.onerror = () => sock.destroy();
    sock.on('close', () => ws.close());
    sock.on('error', () => ws.close());
  })
  .listen(${BRIDGE_PORT}, '127.0.0.1');
`;
