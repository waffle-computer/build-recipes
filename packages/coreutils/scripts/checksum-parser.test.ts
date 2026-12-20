import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import { checksumSource, prepareChecksumSource } from "./prepare-checksum-source.ts"

const packageRoot = resolve(import.meta.dirname, "..")
const checksumManifest = resolve(packageRoot, "crates/checksums/Cargo.toml")

function between(source: string, start: string, end: string) {
  const first = source.indexOf(start)
  const last = source.indexOf(end, first)
  assert.ok(first >= 0 && last > first)
  return source.slice(first, last)
}

interface ResolvedCrate {
  readonly name: string
  readonly manifest_path: string
}

function resolveChecksumCrateRoot(name: string): string {
  const raw = execFileSync(
    "cargo",
    [
      "metadata",
      "--offline",
      "--locked",
      "--format-version",
      "1",
      "--manifest-path",
      checksumManifest,
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  )
  const parsed: unknown = JSON.parse(raw)
  assert.ok(
    parsed && typeof parsed === "object" && "packages" in parsed && Array.isArray(parsed.packages),
  )
  const entry = (parsed.packages as ResolvedCrate[]).find((pkg) => pkg.name === name)
  assert.ok(entry, `Missing resolved crate ${name} in checksums lockfile`)
  return dirname(entry.manifest_path)
}

test("the actual patched upstream record parsers decode escaped filenames once", () => {
  prepareChecksumSource()
  const checksum = resolve(checksumSource, "src/uucore/src/lib/features/checksum")
  const validate = readFileSync(resolve(checksum, "validate.rs"), "utf8")
  const algorithms = readFileSync(resolve(checksum, "mod.rs"), "utf8")
  const parsers = between(
    validate,
    "#[derive(Debug, PartialEq, Eq, Clone, Copy)]\nenum LineFormat",
    "/// Extract the expected digest",
  )
  const unescape = between(algorithms, "pub fn unescape_filename", "pub fn escape_filename")
  const parent = resolve(import.meta.dirname, "../../../.build")
  mkdirSync(parent, { recursive: true })
  const temporary = mkdtempSync(resolve(parent, "checksum-parser-"))
  try {
    const tests = resolve(checksum, "record_tests.rs")
    const prelude =
      "use std::ffi::OsStr;\nuse std::os::unix::ffi::OsStrExt;\nfn os_str_as_bytes(s: &OsStr) -> Result<&[u8], ()> { Ok(s.as_bytes()) }\n"
    const source =
      prelude + unescape + parsers + `\n#[path = ${JSON.stringify(tests)}]\nmod record_tests;\n`
    const input = resolve(temporary, "records.rs")
    const executable = resolve(temporary, "records")
    writeFileSync(input, source)
    execFileSync("rustc", ["--edition=2024", "--test", input, "-o", executable], {
      stdio: "inherit",
      timeout: 30_000,
    })
    execFileSync(executable, ["--nocapture"], { stdio: "inherit", timeout: 10_000 })
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
})

test("the actual patched upstream CRC digests preserve wide u64 lengths and GNU cksum parity", () => {
  prepareChecksumSource()
  const uucoreManifest = readFileSync(resolve(checksumSource, "src/uucore/Cargo.toml"), "utf8")
  assert.match(uucoreManifest, /^crc = \{/m)
  assert.doesNotMatch(uucoreManifest, /crc-fast/)

  const features = resolve(checksumSource, "src/uucore/src/lib/features")
  const sumSource = readFileSync(resolve(features, "sum.rs"), "utf8")
  const modSource = readFileSync(resolve(features, "checksum/mod.rs"), "utf8")
  const computeSource = readFileSync(resolve(features, "checksum/compute.rs"), "utf8")

  const digestReaderSource = between(
    modSource,
    "pub fn digest_reader<T: Read>(",
    "pub enum BlakeLength",
  )
  assert.match(digestReaderSource, /-> io::Result<\(DigestOutput, u64\)>/)
  assert.doesNotMatch(digestReaderSource, /as usize/)

  const crcSource = between(sumSource, "const POSIX_CKSUM:", "#[derive(Default)]\npub struct Bsd")
  const legacyWriter = between(
    computeSource,
    "pub(crate) fn write_legacy_checksum(",
    "fn write_tagged_checksum(",
  )
  const escapeFilename = between(modSource, "pub fn escape_filename", "#[cfg(test)]")

  const crcCatalogRoot = resolveChecksumCrateRoot("crc-catalog")
  const crcRoot = resolveChecksumCrateRoot("crc")

  const parent = resolve(import.meta.dirname, "../../../.build")
  mkdirSync(parent, { recursive: true })
  const temporary = mkdtempSync(resolve(parent, "checksum-crc-"))
  try {
    const crcCatalogLib = resolve(temporary, "libcrc_catalog.rlib")
    const crcLib = resolve(temporary, "libcrc.rlib")
    execFileSync(
      "rustc",
      [
        "--edition=2018",
        "--crate-type=lib",
        "--crate-name=crc_catalog",
        resolve(crcCatalogRoot, "src/lib.rs"),
        "-o",
        crcCatalogLib,
      ],
      { stdio: "inherit", timeout: 30_000 },
    )
    execFileSync(
      "rustc",
      [
        "--edition=2021",
        "--crate-type=lib",
        "--crate-name=crc",
        "--extern",
        `crc_catalog=${crcCatalogLib}`,
        resolve(crcRoot, "src/lib.rs"),
        "-o",
        crcLib,
      ],
      { stdio: "inherit", timeout: 30_000 },
    )

    const crcTestsPath = resolve(features, "crc_tests.rs")
    const harness = [
      "extern crate crc;",
      "pub mod line_ending {",
      "    #[derive(Debug, Clone, Copy, PartialEq, Eq)]",
      "    pub enum LineEnding { Newline, Nul }",
      "}",
      "pub mod sum {",
      "    use std::io::{self, Write};",
      "    #[derive(Debug, PartialEq, Eq)]",
      "    pub enum DigestOutput { Vec(Vec<u8>), Crc(u32), U16(u16) }",
      "    impl DigestOutput {",
      "        pub fn write_raw(&self, mut w: impl Write) -> io::Result<()> {",
      "            match self {",
      "                Self::Vec(buf) => w.write_all(buf),",
      "                Self::Crc(n) => w.write_all(&n.to_be_bytes()),",
      "                Self::U16(n) => w.write_all(&n.to_be_bytes()),",
      "            }",
      "        }",
      "    }",
      "    pub trait Digest {",
      "        fn hash_update(&mut self, input: &[u8]);",
      "        fn hash_finalize(&mut self, out: &mut [u8]);",
      "        fn reset(&mut self);",
      "        fn output_bits(&self) -> usize;",
      "        fn output_bytes(&self) -> usize { self.output_bits().div_ceil(8) }",
      "        fn result(&mut self) -> io::Result<DigestOutput> { unimplemented!() }",
      "    }",
      crcSource,
      `    #[path = ${JSON.stringify(crcTestsPath)}]`,
      "    mod crc_tests;",
      "}",
      "pub mod checksum {",
      "    use std::ffi::OsStr;",
      escapeFilename,
      "    #[derive(Debug, Clone, Copy, PartialEq, Eq)]",
      "    pub enum SizedAlgoKind { Sysv, Bsd, Crc, Crc32b }",
      "    impl SizedAlgoKind {",
      "        pub fn bitlen(&self) -> usize {",
      "            match self {",
      "                Self::Sysv => 512,",
      "                Self::Bsd => 1024,",
      "                Self::Crc => 256,",
      "                Self::Crc32b => 32,",
      "            }",
      "        }",
      "        pub fn is_legacy(&self) -> bool { true }",
      "    }",
      "    pub mod compute {",
      "        use std::ffi::OsStr;",
      "        use std::io;",
      "        use crate::checksum::{SizedAlgoKind, escape_filename};",
      "        use crate::line_ending::LineEnding;",
      "        use crate::sum::DigestOutput;",
      "        #[derive(Debug, PartialEq, Eq)]",
      "        pub enum OutputFormat { Legacy }",
      "        pub struct ChecksumComputeOptions {",
      "            pub algo_kind: SizedAlgoKind,",
      "            pub output_format: OutputFormat,",
      "            pub line_ending: LineEnding,",
      "        }",
      legacyWriter,
      "    }",
      "}",
    ].join("\n")

    const input = resolve(temporary, "crc_harness.rs")
    const executable = resolve(temporary, "crc_harness")
    writeFileSync(input, harness)
    execFileSync(
      "rustc",
      [
        "--edition=2024",
        "--test",
        "--extern",
        `crc=${crcLib}`,
        "-L",
        `dependency=${temporary}`,
        input,
        "-o",
        executable,
      ],
      { stdio: "inherit", timeout: 30_000 },
    )
    execFileSync(executable, ["--nocapture"], { stdio: "inherit", timeout: 10_000 })
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
})
