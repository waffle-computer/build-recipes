import { createRelayConnect } from "@waffle-os/relay"

export const CODEX_HOSTS = Object.freeze(["auth.openai.com", "chatgpt.com", "api.openai.com"])
export const RELAY_PATH = { token: "/token", tcp: "/v1/tcp", dns: "/v1/dns" } as const

/** Mount the matching Bun routes on this origin. Dispose when the runtime closes. */
export function codexNetwork(origin: string) {
  const endpoint = new URL("/", origin)
  const relay = createRelayConnect({
    endpoint,
    carriers: ["websocket"],
    async getToken() {
      const response = await fetch(new URL(RELAY_PATH.token, endpoint), {
        method: "POST",
        redirect: "error",
      })
      if (!response.ok) throw new Error("The relay refused the request.")
      return response.text()
    },
  })
  return { connect: relay.connect, resolve: relay.resolve, dispose: relay.close }
}
