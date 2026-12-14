import type { Runtime } from "@waffle-os/runtime"
import {
  defineProgramPackage,
  installPrograms,
  type GuestLauncher,
  type PreparedReceipt,
} from "@waffle-os/runtime/programs"
import type { DnsCall, DnsWorld } from "../../../tools/network-fixtures/dns-world.ts"
import type { UdpEgressWorld } from "../../../tools/network-fixtures/udp-egress-world.ts"
import { createPythonPayload, PYTHON_ARGV0, type PythonStdlib } from "../src/python-payload.ts"

const SCRIPT = "/home/guest/net.py"
const PYTHON_PATH = "/usr/bin/python"
const OUTPUT_LIMIT = 16_384
const RUN_DEADLINE_MS = 60_000
const CLOSE_WAIT_MS = 30_000
const TAG = "python"

const script = String.raw`import http.client, socket, sys

def names(infos):
    return " ".join(f"{family.name}:{address[0]}" for family, _, _, _, address in infos)

def resolution():
    stream = socket.SOCK_STREAM
    print("localhost:", names(socket.getaddrinfo("localhost", 80, type=stream)))
    print("numeric:", socket.getaddrinfo("192.0.2.1", 80, type=stream)[0][4])
    print("lab:", names(socket.getaddrinfo("a.test", 443, type=stream)))
    print("lab v4:", socket.gethostbyname("v4.test"))
    try:
        socket.getaddrinfo("nx.test", 80)
    except socket.gaierror as error:
        print("unknown:", error.errno == socket.EAI_NONAME, error.strerror)
    print("http/tcp:", socket.getservbyname("http", "tcp"))
    print("53/udp:", socket.getservbyport(53, "udp"))

def udp_echo():
    peer = ("198.51.100.7", 7000)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(30)
        sock.sendto(b"python datagram", peer)
        data, source = sock.recvfrom(2048)
        print("unconnected:", data.decode(), source)
        sock.connect(peer)
        sock.send(b"connected datagram")
        print("connected:", sock.recv(2048).decode())

def udp_loopback(family, host):
    with socket.socket(family, socket.SOCK_DGRAM) as a, socket.socket(family, socket.SOCK_DGRAM) as b:
        a.bind((host, 0))
        b.bind((host, 0))
        b.sendto(b"ping", a.getsockname())
        data, source = a.recvfrom(64)
        a.sendto(data.upper(), source)
        reply, replier = b.recvfrom(64)
        print(f"{family.name} loopback:", reply.decode(), source == b.getsockname(), replier == a.getsockname())

def tcp():
    with socket.create_server(("127.0.0.1", 0)) as server:
        # "localhost" tries ::1 first, which nothing listens on, then 127.0.0.1.
        client = http.client.HTTPConnection("localhost", server.getsockname()[1], timeout=30)
        client.request("GET", "/hello")
        conn, _ = server.accept()
        with conn:
            request = b""
            while not request.endswith(b"\r\n\r\n"):
                request += conn.recv(1024)
            print("request:", request.split(b"\r\n", 1)[0].decode())
            body = b"hi from waffle"
            conn.sendall(b"HTTP/1.0 200 OK\r\nContent-Length: %d\r\n\r\n%s" % (len(body), body))
        response = client.getresponse()
        print("response:", response.status, response.read().decode())
        client.close()

def loopback():
    udp_loopback(socket.AF_INET, "127.0.0.1")
    udp_loopback(socket.AF_INET6, "::1")

{"resolution": resolution, "udp-echo": udp_echo, "loopback": loopback, "tcp": tcp}[sys.argv[1]]()
`

export const networkCases = [
  {
    mode: "resolution",
    stdout: [
      "localhost: AF_INET6:::1 AF_INET:127.0.0.1",
      "numeric: ('192.0.2.1', 80)",
      "lab: AF_INET6:2001:db8::10 AF_INET:192.0.2.10",
      "lab v4: 192.0.2.11",
      "unknown: True Name does not resolve",
      "http/tcp: 80",
      "53/udp: domain",
    ],
  },
  {
    mode: "udp-echo",
    stdout: [
      "unconnected: python datagram ('198.51.100.7', 7000)",
      "connected: connected datagram",
    ],
  },
  {
    mode: "loopback",
    stdout: ["AF_INET loopback: PING True True", "AF_INET6 loopback: PING True True"],
  },
  { mode: "tcp", stdout: ["request: GET /hello HTTP/1.1", "response: 200 hi from waffle"] },
] as const

export interface NetworkAssets {
  readonly workerUrl: URL
  readonly wasmUrl: URL
  readonly archiveUrl: URL
  readonly prepared: PreparedReceipt
  readonly stdlib: PythonStdlib
}

export interface NetworkCaseResult {
  readonly mode: string
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

const decoder = new TextDecoder()

function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    )
  }
}

export async function runNetworkCases(
  runtime: Runtime,
  assets: NetworkAssets,
  dns: DnsWorld,
  udp: UdpEgressWorld,
): Promise<{
  readonly results: readonly NetworkCaseResult[]
  readonly exchanges: readonly DnsCall[]
}> {
  const egress = { ...dns.egress(TAG, "192.0.2.1"), ...udp.egress(TAG) }
  const launcher: GuestLauncher = (context, service) =>
    service.launchWorker(context, {
      worker: assets.workerUrl.href,
      networkEgress: egress,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    })
  const payload = createPythonPayload(runtime, assets.stdlib, { archiveUrl: assets.archiveUrl })
  const pkg = defineProgramPackage({
    name: "python",
    programs: [
      {
        path: PYTHON_PATH,
        aliases: ["/usr/bin/python3", "/bin/python3"],
        argv0: PYTHON_ARGV0,
        prepared: assets.prepared,
        source: () =>
          payload.load(async (signal) => {
            const response = await fetch(assets.wasmUrl, { signal })
            if (!response.ok) {
              throw new Error(`Python wasm fetch failed: ${response.status}`)
            }
            return new Uint8Array(await response.arrayBuffer())
          }),
      },
    ],
  })
  const installation = await installPrograms(runtime, [pkg], { launcher })
  const results: NetworkCaseResult[] = []
  try {
    await runtime.filesystem.mkdirp("/home/guest")
    await runtime.filesystem.writeFile(SCRIPT, script)
    for (const { mode, stdout } of networkCases) {
      results.push(await runCase(runtime, mode, stdout))
    }
  } finally {
    await installation.dispose()
    await payload.dispose()
  }
  const asked = (name: string) => dns.callsFor(name).length
  assertEqual([asked("localhost"), asked("192.0.2.1")], [0, 0], "hosts bypass DNS")
  assertEqual(
    ["a.test", "v4.test", "nx.test"].filter((name) => asked(name) === 0),
    [],
    "lab names the record was never asked",
  )
  assertEqual(
    udp.opened.map((entry) => entry.tag),
    [TAG],
    "opened UDP association tags",
  )
  assertEqual(await udp.allClosed(CLOSE_WAIT_MS), true, "the UDP association outlived its socket")
  return { results, exchanges: dns.calls }
}

async function runCase(
  runtime: Runtime,
  mode: string,
  stdout: readonly string[],
): Promise<NetworkCaseResult> {
  const run = await runtime.run(PYTHON_PATH, [SCRIPT, mode], {
    env: { PYTHONDONTWRITEBYTECODE: "1", LC_ALL: "C.UTF-8" },
    stdout: { limitBytes: OUTPUT_LIMIT },
    stderr: { limitBytes: OUTPUT_LIMIT },
    deadlineMs: RUN_DEADLINE_MS,
  })
  const result = {
    mode,
    status: run.exit?.kind === "exited" ? run.exit.code : -1,
    stdout: decoder.decode(run.stdout.bytes),
    stderr: decoder.decode(run.stderr.bytes),
  }
  assertEqual(
    result,
    { mode, status: 0, stdout: stdout.concat("").join("\n"), stderr: "" },
    `python network case ${mode}`,
  )
  return result
}
