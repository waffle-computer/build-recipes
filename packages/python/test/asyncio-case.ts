const ASYNCIO_SCRIPT = String.raw`import asyncio, os

async def shout(reader, writer):
    while line := await reader.readline():
        writer.write(line.upper())
        await writer.drain()
    writer.close()
    await writer.wait_closed()

async def ask(connection, words):
    reader, writer = await connection
    replies = []
    for word in words:
        writer.write(word.encode() + b"\n")
        await writer.drain()
        replies.append((await reader.readline()).decode().strip())
    writer.close()
    await writer.wait_closed()
    return replies

async def tcp():
    async with await asyncio.start_server(shout, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        clients = [ask(asyncio.open_connection("127.0.0.1", port), [f"tcp {n}", "again"]) for n in range(3)]
        print(await asyncio.gather(*clients))

async def unix():
    path = "/tmp/shout.sock"
    os.makedirs("/tmp", exist_ok=True)
    async with await asyncio.start_unix_server(shout, path):
        print(await ask(asyncio.open_unix_connection(path), ["unix"]))

async def pipe():
    reader = asyncio.StreamReader()
    readable, writable = os.pipe()
    loop = asyncio.get_running_loop()
    transport, _ = await loop.connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), open(readable, "rb", 0))
    loop.call_later(0.05, os.write, writable, b"through a pipe\n")
    print((await reader.readline()).decode().strip())
    os.close(writable)
    transport.close()

async def main():
    async with asyncio.timeout(30):
        await tcp()
        await unix()
        await pipe()

asyncio.run(main())
`

/** `asyncio.run` with servers on TCP and on a Unix socket, and a pipe, all in one program. */
export const asyncioCase = {
  script: ASYNCIO_SCRIPT,
  stdout:
    "[['TCP 0', 'AGAIN'], ['TCP 1', 'AGAIN'], ['TCP 2', 'AGAIN']]\n['UNIX']\nthrough a pipe\n",
} as const
