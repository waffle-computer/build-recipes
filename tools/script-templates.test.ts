import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { collectFamilySpdxClosure } from "./program-license-closure.ts";
import { wasiLibcNotices } from "./notices/library-notices.ts";
import { verifyAdmittedScriptTemplates } from "./script-templates.ts";

function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function writeScriptTemplateRecipe(
  root: string,
  entry: {
    readonly path: string;
    readonly sha256: string;
    readonly substitutions: readonly {
      readonly placeholder: string;
      readonly replacement: string;
    }[];
  },
): void {
  writeFileSync(
    join(root, "package-artifacts.json"),
    `${JSON.stringify(
      {
        files: ["dist/python-stdlib.tgz"],
        scriptTemplates: [entry],
      },
      null,
      2,
    )}\n`,
  );
}

describe("scriptTemplates pin verification and embedded SPDX markers", () => {
  test("verifies a pinned archived script template and extracts embedded SPDX markers", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-script-templates-"));
    try {
      const templateBody =
        "// SPDX-License-Identifier: MIT\nconst payload = {{FLAMEGRAPH_DATA}};\nconsole.log(payload);\n";
      const templateBytes = new TextEncoder().encode(templateBody);
      const memberPath = "Lib/profiling/sampling/_flamegraph_assets/flamegraph.js";
      const archivePath = "dist/python-stdlib.tgz";
      writeScriptTemplateRecipe(scratch, {
        path: `${archivePath}!/${memberPath}`,
        sha256: sha256Hex(templateBytes),
        substitutions: [{ placeholder: "{{FLAMEGRAPH_DATA}}", replacement: "null" }],
      });

      const archiveMembers = new Map([[archivePath, new Map([[memberPath, templateBytes]])]]);
      const result = verifyAdmittedScriptTemplates({
        packageRoot: scratch,
        declaredFiles: [archivePath],
        family: "python",
        archiveMembersByArchive: archiveMembers,
      });
      expect(result.verifiedTemplates).toHaveLength(1);
      expect(result.embeddedLicenseMarkers).toEqual([
        { path: `${archivePath}!/${memberPath}`, expression: "MIT" },
      ]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("rejects wrong sha256 pin, placeholder inside a comment, missing member, and unparseable script", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-script-templates-neg-"));
    try {
      const archivePath = "dist/python-stdlib.tgz";
      const memberPath = "Lib/flamegraph.js";
      const templateBytes = new TextEncoder().encode("const x = {{FLAMEGRAPH_DATA}};\n");

      // 1. Wrong SHA-256 pin
      writeScriptTemplateRecipe(scratch, {
        path: `${archivePath}!/${memberPath}`,
        sha256: "0".repeat(64),
        substitutions: [{ placeholder: "{{FLAMEGRAPH_DATA}}", replacement: "null" }],
      });
      assert.throws(
        () =>
          verifyAdmittedScriptTemplates({
            packageRoot: scratch,
            declaredFiles: [archivePath],
            family: "python",
            archiveMembersByArchive: new Map([
              [archivePath, new Map([[memberPath, templateBytes]])],
            ]),
          }),
        /is pinned as a script template at sha256/,
      );

      // 2. Placeholder inside a comment (line comment and inside template literal expression)
      const commentTemplate = new TextEncoder().encode("// {{FLAMEGRAPH_DATA}}\nconst x = 1;\n");
      writeScriptTemplateRecipe(scratch, {
        path: `${archivePath}!/${memberPath}`,
        sha256: sha256Hex(commentTemplate),
        substitutions: [{ placeholder: "{{FLAMEGRAPH_DATA}}", replacement: "null" }],
      });
      assert.throws(
        () =>
          verifyAdmittedScriptTemplates({
            packageRoot: scratch,
            declaredFiles: [archivePath],
            family: "python",
            archiveMembersByArchive: new Map([
              [archivePath, new Map([[memberPath, commentTemplate]])],
            ]),
          }),
        /has a template placeholder inside a comment/,
      );

      const templateExprComment = new TextEncoder().encode(
        "const x = `${/* {{FLAMEGRAPH_DATA}} */ 1}`;\n",
      );
      writeScriptTemplateRecipe(scratch, {
        path: `${archivePath}!/${memberPath}`,
        sha256: sha256Hex(templateExprComment),
        substitutions: [{ placeholder: "{{FLAMEGRAPH_DATA}}", replacement: "null" }],
      });
      assert.throws(
        () =>
          verifyAdmittedScriptTemplates({
            packageRoot: scratch,
            declaredFiles: [archivePath],
            family: "python",
            archiveMembersByArchive: new Map([
              [archivePath, new Map([[memberPath, templateExprComment]])],
            ]),
          }),
        /has a template placeholder inside a comment/,
      );

      // 2b. SPDX marker inside a template literal expression comment must be extracted.
      const templateExprSpdx = new TextEncoder().encode(
        "const x = `${/* SPDX-License-Identifier: MIT */ 1}`;\n",
      );
      writeFileSync(
        join(scratch, "package-artifacts.json"),
        '{"files":["dist/python-stdlib.tgz"]}\n',
      );
      const extracted = verifyAdmittedScriptTemplates({
        packageRoot: scratch,
        declaredFiles: [archivePath],
        family: "python",
        archiveMembersByArchive: new Map([
          [archivePath, new Map([[memberPath, templateExprSpdx]])],
        ]),
      });
      expect(extracted.embeddedLicenseMarkers).toEqual([
        { path: `${archivePath}!/${memberPath}`, expression: "MIT" },
      ]);

      // Restore pin before checking missing member
      writeScriptTemplateRecipe(scratch, {
        path: `${archivePath}!/${memberPath}`,
        sha256: sha256Hex(commentTemplate),
        substitutions: [{ placeholder: "{{FLAMEGRAPH_DATA}}", replacement: "null" }],
      });

      // 3. Missing member in archive
      assert.throws(
        () =>
          verifyAdmittedScriptTemplates({
            packageRoot: scratch,
            declaredFiles: [archivePath],
            family: "python",
            archiveMembersByArchive: new Map([[archivePath, new Map()]]),
          }),
        /Pinned script template not found in admitted archive/,
      );

      // 4. Unpinned unparseable script in archive
      writeFileSync(
        join(scratch, "package-artifacts.json"),
        '{"files":["dist/python-stdlib.tgz"]}\n',
      );
      assert.throws(
        () =>
          verifyAdmittedScriptTemplates({
            packageRoot: scratch,
            declaredFiles: [archivePath],
            family: "python",
            archiveMembersByArchive: new Map([
              [archivePath, new Map([[memberPath, templateBytes]])],
            ]),
          }),
        /does not parse, so its license comments cannot be read/,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("collectFamilySpdxClosure rejects embedded SPDX markers not declared in closure", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-script-templates-spdx-"));
    try {
      mkdirSync(scratch, { recursive: true });
      const lic = "MIT License\n";
      writeFileSync(join(scratch, "LICENSE"), lic);
      const wasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      writeFileSync(join(scratch, "awk.wasm"), wasm);
      const notices = wasiLibcNotices();
      writeFileSync(join(scratch, "THIRD_PARTY_NOTICES.txt"), notices);
      const artifacts = [
        { path: "LICENSE", bytes: Buffer.byteLength(lic), sha256: sha256Hex(lic) },
        { path: "awk.wasm", bytes: wasm.byteLength, sha256: sha256Hex(wasm) },
        {
          path: "THIRD_PARTY_NOTICES.txt",
          bytes: Buffer.byteLength(notices),
          sha256: sha256Hex(notices),
        },
      ];
      const ok = collectFamilySpdxClosure({
        family: "awk",
        packageName: "awk",
        packageVersion: "0.0.0",
        declaredSpdx: "MIT",
        packageLicensePaths: ["LICENSE"],
        admittedRoot: scratch,
        artifacts,
        embeddedLicenseMarkers: [{ path: "dist/demo.js", expression: "MIT" }],
      });
      expect(ok.selectedBranches).toContain("MIT");

      assert.throws(
        () =>
          collectFamilySpdxClosure({
            family: "awk",
            packageName: "awk",
            packageVersion: "0.0.0",
            declaredSpdx: "MIT",
            packageLicensePaths: ["LICENSE"],
            admittedRoot: scratch,
            artifacts,
            embeddedLicenseMarkers: [{ path: "dist/demo.js", expression: "GPL-3.0-only" }],
          }),
        /embeds code marked GPL-3\.0-only, and no closure component declares GPL-3\.0-only/,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
