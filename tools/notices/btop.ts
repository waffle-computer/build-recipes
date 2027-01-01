import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  readWasiLibcPin,
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
} from "@waffle-os/runtime/tooling";
import type { FamilyLicenseMetadata, LicenseFileCopy } from "../family-spec.ts";
import type { UpstreamLicenseDeclaration } from "../program-license-closure.ts";
import { FAMILY } from "../release-schema.ts";
import { compiledSourceNotices, familyUpstream } from "./compiled-sources.ts";

const LLVM_LIBRARIES = ["libcxx", "libcxxabi", "libunwind"] as const;
const LICENSE = {
  BTOP: "btop.txt",
  FMT: "fmt.txt",
  WIDTH: "widecharwidth.txt",
  CC0: "CC0-1.0.txt",
  UNICODE: "Unicode-3.0.txt",
} as const;

function license(file: string): LicenseFileCopy {
  return {
    sourceRelative: `licenses/${file}`,
    publicFilename: `btop-license-${file.replace(/\.txt$/i, ".txt")}`,
  };
}

function llvmLicense(library: string): string {
  return `${library}-LICENSE.TXT`;
}

export const BTOP_LICENSE_METADATA: FamilyLicenseMetadata = {
  declaredSpdx: "Apache-2.0",
  packageLicenseFiles: [license(LICENSE.BTOP)],
  extraLicenseFiles: [LICENSE.FMT, LICENSE.WIDTH, LICENSE.CC0, LICENSE.UNICODE]
    .map(license)
    .concat(LLVM_LIBRARIES.map((library) => license(llvmLicense(library)))),
};

interface BtopSource {
  readonly name: string;
  readonly version: string;
  readonly spdx: string;
  readonly archive: { readonly url: string };
  readonly bundled: {
    readonly fmt: { readonly version: string; readonly spdx: string };
    readonly widecharwidth: {
      readonly sha256: string;
      readonly spdx: string;
      readonly generator: string;
    };
    readonly unicode: { readonly version: string; readonly spdx: string; readonly data: string };
  };
}

export function btopUpstreams(raw: unknown): readonly UpstreamLicenseDeclaration[] {
  const { upstream, cxxNotices } = raw as {
    readonly upstream: BtopSource;
    readonly cxxNotices: Record<string, string>;
  };
  assert.deepEqual(
    new Set(Object.keys(cxxNotices)),
    new Set(LLVM_LIBRARIES),
    "Unexpected C++ notice inventory",
  );
  const { fmt, widecharwidth, unicode } = upstream.bundled;
  const { llvmRevision } = readWasiLibcPin(runtimeBuildInputs().root);
  const sources: UpstreamLicenseDeclaration[] = [
    {
      name: upstream.name,
      version: upstream.version,
      declaredSpdx: upstream.spdx,
      source: upstream.archive.url,
      licenseTextPaths: [license(LICENSE.BTOP).publicFilename, "btop-NOTICES.txt"],
    },
    {
      name: "fmt",
      version: fmt.version,
      declaredSpdx: fmt.spdx,
      source: upstream.archive.url,
      licenseTextPaths: [license(LICENSE.FMT).publicFilename],
    },
    {
      name: "widecharwidth",
      version: widecharwidth.sha256,
      declaredSpdx: widecharwidth.spdx,
      source: widecharwidth.generator,
      licenseTextPaths: [
        license(LICENSE.WIDTH).publicFilename,
        license(LICENSE.CC0).publicFilename,
      ],
    },
    {
      name: "Unicode",
      version: unicode.version,
      declaredSpdx: unicode.spdx,
      source: unicode.data,
      licenseTextPaths: [license(LICENSE.UNICODE).publicFilename],
    },
  ];
  return sources.concat(
    LLVM_LIBRARIES.map((library) => ({
      name: library,
      version: llvmRevision,
      declaredSpdx: "Apache-2.0 WITH LLVM-exception",
      source: `https://github.com/llvm/llvm-project/tree/${llvmRevision}/${library}`,
      licenseTextPaths: [license(llvmLicense(library)).publicFilename],
    })),
  );
}

/** Compare the archived recipe's tracked copies with the SDK actually used for the offline link. */
export function verifyBtopCxxLicenses(packageRoot: string, sysroot: string): void {
  for (const library of LLVM_LIBRARIES) {
    const file = llvmLicense(library);
    const original = readFileSync(join(sysroot, "share", WASI_THREADS_TARGET, "LICENSES", file));
    const tracked = readFileSync(join(packageRoot, license(file).sourceRelative));
    assert.ok(
      original.length && original.equals(tracked),
      `${file} differs from the pinned C++ sysroot`,
    );
  }
}

/** A notices artifact must retain the tracked license texts and traced source notices together. */
export function verifyBtopNotices(packageRoot: string, text: string): void {
  const { packageLicenseFiles, extraLicenseFiles } = BTOP_LICENSE_METADATA;
  for (const { sourceRelative } of packageLicenseFiles.concat(extraLicenseFiles)) {
    const licenseText = readFileSync(join(packageRoot, sourceRelative), "utf8");
    assert.ok(
      licenseText.length && text.includes(licenseText),
      `btop notices lack ${sourceRelative}`,
    );
  }
  const compiled = compiledSourceNotices({
    ...familyUpstream(FAMILY.BTOP),
    directory: packageRoot,
    recordDirectory: undefined,
  });
  assert.ok(
    compiled.length && text.includes(compiled),
    "btop notices lack compiled source notices",
  );
}
