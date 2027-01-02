import { mintRelayToken } from "@waffle-os/relay/token"
import { CODEX_HOSTS, RELAY_PATH } from "../network.ts"

// Bun accepts upstream request headers on an outbound WebSocket.
const RelaySocket = WebSocket as typeof WebSocket & {
  new (url: string, options: { headers: { Origin: string } }): WebSocket
}
const HTTPS = 443
const TOKEN_SECONDS = 120
const INTERNAL_ORIGIN = "https://relay.invalid"
const STATUS = { BAD_REQUEST: 400, FORBIDDEN: 403, UNAVAILABLE: 503 } as const
const CLOSE = { NORMAL: 1000, POLICY: 1008, INTERNAL: 1011, APPLICATION: 4000 } as const
export interface RelayLane {
  relay?: WebSocket
  early: (Uint8Array<ArrayBuffer> | string)[]
}
export interface RelayOptions {
  port: number
  secret: string
  /** The exact public origin, including the scheme and any non-default port. */
  origin: string
  hosts?: readonly string[]
}

export function relayConfig(port: number, hosts: readonly string[] = CODEX_HOSTS) {
  const destinations = hosts.map((host) => ({ host, port: HTTPS }))
  return {
    listen: { host: "127.0.0.1", port },
    allowedOrigins: [INTERNAL_ORIGIN],
    tcp: { destinations, limits: { attemptsPerMinute: 1200, maxConnectionsPerSubject: 64 } },
  }
}

export function checkOrigin(origin: string) {
  const url = URL.parse(origin)
  if (!url || !["https:", "http:"].includes(url.protocol) || url.origin !== origin)
    throw new TypeError("Expected an HTTP origin without a path.")
}
export function relayRoutes({ port, secret, origin, hosts }: RelayOptions) {
  checkOrigin(origin)
  const config = relayConfig(port, hosts)
  const controller = new AbortController()
  const sockets = new Set<Bun.ServerWebSocket<RelayLane>>()
  const base = "127.0.0.1:" + port
  async function handle(
    request: Request,
    server: Pick<Bun.Server<RelayLane>, "upgrade">,
  ): Promise<Response | undefined | null> {
    const path = new URL(request.url).pathname
    if (path !== RELAY_PATH.token && path !== RELAY_PATH.tcp && path !== RELAY_PATH.dns) return null
    if (request.headers.get("origin") !== origin)
      return new Response(null, { status: STATUS.FORBIDDEN })
    if (controller.signal.aborted) return new Response(null, { status: STATUS.UNAVAILABLE })
    if (path === RELAY_PATH.tcp) {
      return server.upgrade(request, { data: { early: [] } })
        ? undefined
        : new Response(null, { status: STATUS.BAD_REQUEST })
    }
    if (request.method !== "POST") return new Response(null, { status: STATUS.BAD_REQUEST })
    const headers = { "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin" }
    if (path === RELAY_PATH.token) {
      const token = await mintRelayToken(secret, {
        exp: Math.floor(Date.now() / 1000) + TOKEN_SECONDS,
        sub: "codex",
        dst: config.tcp.destinations,
      })
      return new Response(token, { headers })
    }
    const answer = await fetch("http://" + base + path, {
      method: "POST",
      headers: {
        Origin: INTERNAL_ORIGIN,
        Authorization: request.headers.get("authorization") ?? "",
        "Content-Type": request.headers.get("content-type") ?? "",
      },
      body: await request.arrayBuffer(),
      signal: AbortSignal.any([request.signal, controller.signal]),
      redirect: "error",
    }).catch(() => undefined)
    if (!answer) return new Response(null, { status: STATUS.UNAVAILABLE })
    return new Response(answer.body, {
      status: answer.status,
      headers: { ...headers, "Content-Type": answer.headers.get("content-type") ?? "" },
    })
  }
  const websocket: Bun.WebSocketHandler<RelayLane> = {
    perMessageDeflate: false,
    idleTimeout: 0,
    open(client) {
      if (controller.signal.aborted) return client.close(CLOSE.INTERNAL)
      sockets.add(client)
      const relay = new RelaySocket("ws://" + base + RELAY_PATH.tcp, {
        headers: { Origin: INTERNAL_ORIGIN },
      })
      client.data.relay = relay
      relay.binaryType = "arraybuffer"
      relay.onopen = () => {
        for (const message of client.data.early.splice(0)) relay.send(message)
      }
      relay.onmessage = ({ data }) => void client.send(data)
      relay.onclose = ({ code }) =>
        client.close(
          code >= CLOSE.APPLICATION || code === CLOSE.NORMAL || code === CLOSE.POLICY
            ? code
            : CLOSE.INTERNAL,
        )
      relay.onerror = () => client.close(CLOSE.INTERNAL)
    },
    message(client, message) {
      const { relay, early } = client.data
      if (relay?.readyState === WebSocket.CONNECTING)
        return void early.push(typeof message === "string" ? message : Uint8Array.from(message))
      if (relay?.readyState === WebSocket.OPEN) relay.send(message)
    },
    close(client) {
      sockets.delete(client)
      client.data.relay?.close()
      client.data.early.length = 0
    },
  }
  function dispose() {
    controller.abort()
    for (const client of sockets) {
      client.data.relay?.close()
      client.close()
    }
    sockets.clear()
  }
  return { config, handle, websocket, dispose }
}
