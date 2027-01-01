// The Bun transports behind the DNS and UDP egress worlds: real UDP sockets on this host's
// loopback. Browser runs use the in-page transports in dns-world.ts and udp-egress-world.ts.
import { createSocket, type Socket } from "node:dgram";
import { answer, type Zone } from "./dns-lab.ts";
import type { DnsTransport } from "./dns-world.ts";
import type { TransportSocket, UdpTransport } from "./udp-egress-world.ts";

const HOST = "127.0.0.1";

function startDnsZoneServer(
  zone: Zone,
): Promise<{ readonly socket: Socket; readonly port: number }> {
  const socket = createSocket("udp4");
  socket.on("message", (message, from) => {
    const answered = answer(zone, new Uint8Array(message));
    if (!answered) return;
    setTimeout(() => socket.send(answered.message, from.port, from.address), answered.delayMs);
  });
  return new Promise<{ readonly socket: Socket; readonly port: number }>((resolve) =>
    socket.bind(0, HOST, () => resolve({ socket, port: socket.address().port })),
  );
}

function sendUdpDnsQuery(port: number, sent: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  const client = createSocket("udp4");
  return new Promise<Uint8Array>((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener("abort", onAbort);
      client.close();
    };
    const onAbort = () => {
      finish();
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    client.on("message", (message) => {
      finish();
      resolve(new Uint8Array(message));
    });
    client.send(sent, port, HOST);
  });
}

/** Host UDP DNS servers, one per lab zone, and a client socket per exchange. */
export function hostDnsTransport(): DnsTransport {
  const servers = new Map<Zone, Promise<{ readonly socket: Socket; readonly port: number }>>();
  return {
    async exchange(zone, sent, signal) {
      let server = servers.get(zone);
      if (!server) {
        server = startDnsZoneServer(zone);
        servers.set(zone, server);
      }
      const { port } = await server;
      return sendUdpDnsQuery(port, sent, signal);
    },
    dispose() {
      for (const server of servers.values()) void server.then(({ socket }) => socket.close());
      servers.clear();
    },
  };
}

function openHostUdpSocket(
  onMessage: (bytes: Uint8Array, port: number) => void,
): Promise<TransportSocket> {
  const socket = createSocket("udp4");
  socket.on("message", (message, from) => onMessage(new Uint8Array(message), from.port));
  return new Promise<TransportSocket>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, HOST, () => {
      socket.off("error", reject);
      resolve({
        port: socket.address().port,
        send: (bytes, port) => socket.send(bytes, port, HOST),
        close: () => socket.close(),
      });
    });
  });
}

/** Host UDP sockets on the loopback interface, one per transport endpoint. */
export function hostUdpTransport(): UdpTransport {
  return { open: openHostUdpSocket };
}
