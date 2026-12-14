import { buildFamilyPrograms, stageFamilyPrograms } from "./build-family.ts"

buildFamilyPrograms(["-p", "waffle-coreutils", "--bin", "ls"], ["ls"])
await stageFamilyPrograms(["ls"])
