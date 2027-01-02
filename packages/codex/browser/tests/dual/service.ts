import type { SpawnCommandOptions } from "@waffle-os/runtime"

const HOST = "192.0.2.1",
  PORT = 8088
export const ISSUER = `http://model.test:${PORT}`
const encoder = new TextEncoder()
const event = (type: string, fields: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
const token = (claims: object) =>
  [{ alg: "none" }, claims, "fixture"]
    .map((one) =>
      btoa(JSON.stringify(one)).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_"),
    )
    .join(".")
function exchange(body: string) {
  if (body.includes("token-exchange")) return { error: "no_key" }
  const exp = Math.floor(Date.now() / 1000) + 3600
  const claims = {
    iat: exp - 3600,
    exp,
    email: "test@example.invalid",
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "plus",
      chatgpt_user_id: "test",
      chatgpt_account_id: "test",
      account_routing_override: "NO_CONSTRAINT",
      completed_platform_onboarding: true,
    },
  }
  return {
    id_token: token(claims),
    access_token: token(claims),
    refresh_token: "fixture",
    token_type: "Bearer",
    expires_in: 3600,
  }
}

/** An in-memory issuer and a scripted reply. No host sockets or request logs. */
export function service() {
  let ran = false
  function reply(head: string, body: string) {
    if (head.includes("/oauth/token")) {
      return JSON.stringify(exchange(body))
    }
    if (head.includes("/wham/accounts/check"))
      return JSON.stringify({
        accounts: [
          {
            id: "test",
            account_user_id: "test",
            name: null,
            structure: "personal",
            plan_type: "plus",
            workspace_backend_origin: "https://model.test",
            account_routing_override: "NO_CONSTRAINT",
          },
        ],
      })
    if (!head.includes("/responses")) return "{}"
    const request = JSON.parse(body) as { input: { type: string; output?: unknown }[] }
    const result = request.input.findLast((item) => item.type === "custom_tool_call_output")
    if (result) ran = JSON.stringify(result.output).includes("71442")
    const id = result ? "second" : "first"
    const item = result
      ? {
          type: "message",
          id: "m",
          role: "assistant",
          content: [{ type: "output_text", text: "Finished exercise." }],
        }
      : { type: "custom_tool_call", call_id: "calc", name: "exec", input: "text(71 * 1000 + 442)" }
    return (
      event("response.created", { response: { id } }) +
      event("response.output_item.done", { item }) +
      event("response.completed", {
        response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
      })
    )
  }
  const egress: NonNullable<SpawnCommandOptions["networkEgress"]> = {
    async connect({ host, port }) {
      if (host !== HOST || port !== PORT) throw new Error("Outside the fixture")
      let output!: ReadableStreamDefaultController<Uint8Array>
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          output = controller
        },
      })
      let text = ""
      const decoder = new TextDecoder()
      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          text += decoder.decode(chunk, { stream: true })
          const end = text.indexOf("\r\n\r\n")
          if (end < 0) return
          const head = text.slice(0, end),
            body = text.slice(end + 4)
          if (encoder.encode(body).length < Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? 0))
            return
          const data = reply(head, body)
          const type = head.includes("/responses") ? "text/event-stream" : "application/json"
          const status = data.includes("no_key") ? "400 Bad Request" : "200 OK"
          output.enqueue(
            encoder.encode(
              `HTTP/1.1 ${status}\r\ncontent-type: ${type}\r\ncontent-length: ${encoder.encode(data).length}\r\nconnection: close\r\n\r\n${data}`,
            ),
          )
          text = ""
          output.close()
        },
      })
      return { readable, writable, remote: { address: HOST, family: "IPv4", port: PORT } }
    },
  }
  return { egress, ran: () => ran }
}
