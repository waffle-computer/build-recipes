import { STATIC_LIBRARY } from "../../../../tools/static-libraries.ts"
import { oneTbbShardTest } from "../../libraries/onetbb/test.ts"
import { describeLibrary } from "../library-tests.ts"

describeLibrary(STATIC_LIBRARY.ONETBB, oneTbbShardTest(5))
