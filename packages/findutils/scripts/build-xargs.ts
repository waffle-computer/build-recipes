import { buildFindutils, stageFindutils } from "./build-findutils.ts"

buildFindutils({ programs: ["xargs"] })
await stageFindutils(["xargs"])
