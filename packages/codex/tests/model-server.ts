import type { SpawnCommandOptions } from "@waffle-os/runtime"

/** An address that is reserved for documentation. Nothing leaves the process. */
export const SERVER = { host: "192.0.2.1", port: 8088 } as const
const HEAD_END = "\r\n\r\n"

interface Tool {
  readonly name?: string
  readonly type: string
  readonly tools?: readonly Tool[]
  /** The model doesn't see such a tool before it has searched for it. */
  readonly defer_loading?: boolean
}
interface InputItem {
  readonly call_id?: string
  readonly output?: unknown
  readonly type: string
  readonly role?: string
  readonly tools?: readonly Tool[]
}
export interface ModelRequest {
  readonly model: string
  readonly tools?: readonly Tool[]
  readonly input: readonly InputItem[]
}

/** The names of all tools that a request offers for use at once. Newer models get them as an item of the input, some inside a namespace. */
export function offeredTools(request: ModelRequest): string[] {
  const added = request.input.flatMap(({ type, tools }) =>
    type === "additional_tools" ? (tools ?? []) : [],
  )
  const all = (request.tools ?? []).concat(added)
  return all
    .flatMap((tool) => (tool.name === "functions" ? (tool.tools ?? []) : [tool]))
    .filter(({ defer_loading }) => !defer_loading)
    .map(({ name, type }) => name ?? type)
}

const json = (value: unknown) => ({ type: "application/json", body: JSON.stringify(value) })
const event = (type: string, data: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const NO_TOKENS = {
  input_tokens: 1,
  input_tokens_details: null,
  output_tokens: 1,
  output_tokens_details: null,
  total_tokens: 2,
}
const MESSAGE = {
  type: "message",
  role: "assistant",
  id: "m1",
  content: [{ type: "output_text", text: "done" }],
}
let calls = 0
const nextCall = () => `call-${++calls}`
const command = (cmd: string) => ({
  type: "function_call",
  name: "exec_command",
  call_id: nextCall(),
  arguments: JSON.stringify({ cmd }),
})
const newFile = (path: string) => ({
  type: "custom_tool_call",
  name: "apply_patch",
  call_id: nextCall(),
  input: `*** Begin Patch\n*** Add File: ${path}\n+new\n*** End Patch\n`,
})
const answer = (item: object) => ({
  type: "text/event-stream",
  body: [
    event("response.created", { response: { id: "r1" } }),
    event("response.output_item.done", { item }),
    event("response.completed", { response: { id: "r1", usage: NO_TOKENS } }),
  ].join(""),
})

/** The call that the user asks for, if the last word is the user's: "Run: mkdir a" or "Create: a.txt". */
function callFor({ input }: ModelRequest): object | undefined {
  const last = input.at(-1)
  if (last?.role !== "user") return undefined
  const [, verb, what] = /\b(Run|Create): ([^"]+)/.exec(JSON.stringify(last)) ?? []
  if (!what) return undefined
  return verb === "Run" ? command(what) : newFile(what)
}

/** A model service inside the test: it lists `models` and keeps what it was asked. It makes the call that it is asked for, and answers "done" to everything else. */
export class ModelServer {
  readonly requests: ModelRequest[] = []
  lists = 0
  private readonly models: readonly object[]

  private readonly respond: (request: ModelRequest) => object | undefined

  constructor(models: readonly object[], respond = callFor) {
    this.respond = respond
    this.models = models
  }

  private reply(head: string, body: string) {
    if (/^GET \S*\/models\b/.test(head)) {
      this.lists++
      return json({ models: this.models })
    }
    const request = JSON.parse(body) as ModelRequest
    this.requests.push(request)
    return answer(this.respond(request) ?? MESSAGE)
  }

  /** The whole answer once `received` is a whole request. */
  private answerTo(received: Uint8Array): Uint8Array | undefined {
    const text = Buffer.from(received).toString("latin1")
    const end = text.indexOf(HEAD_END)
    if (end < 0) return undefined
    const length = Number(/content-length: *(\d+)/i.exec(text.slice(0, end))?.[1] ?? 0)
    const body = received.subarray(end + HEAD_END.length)
    if (body.length < length) return undefined
    const { type, body: reply } = this.reply(text.slice(0, end), Buffer.from(body).toString())
    const head = `HTTP/1.1 200 OK\r\ncontent-type: ${type}\r\ncontent-length: ${Buffer.byteLength(reply)}\r\nconnection: close`
    return Buffer.from(`${head}${HEAD_END}${reply}`)
  }

  readonly egress: NonNullable<SpawnCommandOptions["networkEgress"]> = {
    connect: async ({ host, port }) => {
      if (host !== SERVER.host || port !== SERVER.port)
        throw new Error(`the test has no network, but ${host}:${port} was asked for`)
      const received: Uint8Array[] = []
      let out: ReadableStreamDefaultController<Uint8Array>
      const readable = new ReadableStream<Uint8Array>({
        start: (controller) => void (out = controller),
      })
      const writable = new WritableStream<Uint8Array>({
        write: (chunk) => {
          received.push(chunk.slice())
          const reply = this.answerTo(Buffer.concat(received))
          if (!reply) return
          received.length = 0
          out.enqueue(reply)
          out.close()
        },
      })
      return { readable, writable, remote: { address: host, family: "IPv4", port } }
    },
  }
}
