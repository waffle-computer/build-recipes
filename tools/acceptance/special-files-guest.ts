import type { ProgramPackage } from "@waffle-os/runtime/programs";

// A minimal pure-TypeScript Wasm binary guest that creates a FIFO, a symlink to it,
// and a bound Unix stream socket in the target directory without needing wabt or host syscalls.

export const SPECIAL_FILES_PROGRAM = "/usr/bin/make-special-files";
export const SpecialFile = { FIFO: "fifo", SOCKET: "sock", LINK: "link" } as const;

const ROOT_FD = 3;
const FIFO_MODE = 0o644;
const UNIX_DOMAIN = 3;
const STREAM = 1;
const MEMORY = { socketFd: 16, fifo: 64, link: 128, linkTarget: 192, address: 256 } as const;
const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] as const;
const VALTYPE_I32 = 0x7f;
const encoder = new TextEncoder();

function encodeU32(value: number): number[] {
  const out: number[] = [];
  let rest = value >>> 0;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest !== 0) byte |= 0x80;
    out.push(byte);
  } while (rest !== 0);
  return out;
}

function encodeS32(value: number): number[] {
  const out: number[] = [];
  let current = value | 0;
  for (;;) {
    const byte = current & 0x7f;
    current >>= 7;
    const done = (current === 0 && (byte & 0x40) === 0) || (current === -1 && (byte & 0x40) !== 0);
    out.push(done ? byte : byte | 0x80);
    if (done) return out;
  }
}

function encodeName(text: string): number[] {
  const bytes = Array.from(encoder.encode(text));
  return encodeU32(bytes.length).concat(bytes);
}

function encodeVector(items: readonly number[][]): number[] {
  return encodeU32(items.length).concat(items.flat());
}

function encodeSection(id: number, payload: readonly number[]): number[] {
  return [id].concat(encodeU32(payload.length), payload);
}

function i32Const(value: number): number[] {
  return [0x41].concat(encodeS32(value));
}

function dataSegment(offset: number, bytes: Uint8Array): number[] {
  return [0x00].concat(i32Const(offset), [0x0b], encodeU32(bytes.byteLength), Array.from(bytes));
}

function exitOnNonZero(base: number): number[] {
  return [
    0x20,
    0x00, // local.get 0 ($rc)
    0x04,
    0x40, // if (void)
    0x20,
    0x00, // local.get 0
    ...i32Const(base),
    0x6a, // i32.add
    0x10,
    0x00, // call 0 ($proc_exit)
    0x0b, // end if
  ];
}

function buildSpecialFilesGuest(directory: string): Uint8Array {
  const relative = directory.slice(1);
  const fifoBytes = encoder.encode(`${relative}/${SpecialFile.FIFO}`);
  const linkBytes = encoder.encode(`${relative}/${SpecialFile.LINK}`);
  const targetBytes = encoder.encode(SpecialFile.FIFO);
  const socketPathBytes = encoder.encode(`${directory}/${SpecialFile.SOCKET}`);
  const addressBytes = new Uint8Array(1 + socketPathBytes.byteLength);
  addressBytes[0] = UNIX_DOMAIN;
  addressBytes.set(socketPathBytes, 1);

  const types = encodeVector([
    [0x60, 0x01, VALTYPE_I32, 0x00], // 0: (i32) -> ()
    [
      0x60,
      0x05,
      VALTYPE_I32,
      VALTYPE_I32,
      VALTYPE_I32,
      VALTYPE_I32,
      VALTYPE_I32,
      0x01,
      VALTYPE_I32,
    ], // 1: path_symlink
    [0x60, 0x04, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, 0x01, VALTYPE_I32], // 2: mkfifo / socket
    [0x60, 0x03, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, 0x01, VALTYPE_I32], // 3: bind
    [0x60, 0x00, 0x00], // 4: () -> ()
  ]);

  const imports = encodeVector([
    encodeName("wasi_snapshot_preview1").concat(encodeName("proc_exit"), [0x00, 0x00]), // func 0
    encodeName("wasi_snapshot_preview1").concat(encodeName("path_symlink"), [0x00, 0x01]), // func 1
    encodeName("runtime_fs").concat(encodeName("path_mkfifo"), [0x00, 0x02]), // func 2
    encodeName("runtime_net").concat(encodeName("socket"), [0x00, 0x02]), // func 3
    encodeName("runtime_net").concat(encodeName("bind"), [0x00, 0x03]), // func 4
  ]);

  const codeInstructions = [
    // local.set 0 (call $mkfifo ROOT_FD MEMORY.fifo fifo.len FIFO_MODE)
    ...i32Const(ROOT_FD),
    ...i32Const(MEMORY.fifo),
    ...i32Const(fifoBytes.byteLength),
    ...i32Const(FIFO_MODE),
    0x10,
    0x02,
    0x21,
    0x00,
    ...exitOnNonZero(0),
    // local.set 0 (call $symlink MEMORY.linkTarget target.len ROOT_FD MEMORY.link link.len)
    ...i32Const(MEMORY.linkTarget),
    ...i32Const(targetBytes.byteLength),
    ...i32Const(ROOT_FD),
    ...i32Const(MEMORY.link),
    ...i32Const(linkBytes.byteLength),
    0x10,
    0x01,
    0x21,
    0x00,
    ...exitOnNonZero(100),
    // local.set 0 (call $socket UNIX_DOMAIN STREAM 0 MEMORY.socketFd)
    ...i32Const(UNIX_DOMAIN),
    ...i32Const(STREAM),
    ...i32Const(0),
    ...i32Const(MEMORY.socketFd),
    0x10,
    0x03,
    0x21,
    0x00,
    ...exitOnNonZero(200),
    // local.set 0 (call $bind (i32.load MEMORY.socketFd) MEMORY.address address.len)
    ...i32Const(MEMORY.socketFd),
    0x28,
    0x02,
    0x00, // i32.load align=2 offset=0
    ...i32Const(MEMORY.address),
    ...i32Const(addressBytes.byteLength),
    0x10,
    0x04,
    0x21,
    0x00,
    ...exitOnNonZero(300),
    0x0b, // end func
  ];

  const funcBody = [0x01, 0x01, VALTYPE_I32].concat(codeInstructions);
  const codeSection = encodeVector([encodeU32(funcBody.length).concat(funcBody)]);
  const dataSection = encodeVector([
    dataSegment(MEMORY.fifo, fifoBytes),
    dataSegment(MEMORY.link, linkBytes),
    dataSegment(MEMORY.linkTarget, targetBytes),
    dataSegment(MEMORY.address, addressBytes),
  ]);

  const header: number[] = Array.from(WASM_HEADER);
  return new Uint8Array(
    header.concat(
      encodeSection(1, types),
      encodeSection(2, imports),
      encodeSection(3, encodeVector([[0x04]])),
      encodeSection(5, [0x01, 0x00, 0x01]),
      encodeSection(
        7,
        encodeVector([
          encodeName("memory").concat([0x02, 0x00]),
          encodeName("_start").concat([0x00, 0x05]),
        ]),
      ),
      encodeSection(10, codeSection),
      encodeSection(11, dataSection),
    ),
  );
}

export async function specialFilesPackage(directory: string): Promise<ProgramPackage> {
  const bytes = buildSpecialFilesGuest(directory);
  return {
    name: "special-files",
    programs: [{ path: SPECIAL_FILES_PROGRAM, source: async () => bytes }],
  };
}
