import { STATIC_LIBRARY } from "../../../../tools/static-libraries.ts"
import { oneTbbShardTest } from "../../libraries/onetbb/test.ts"
import { describeShard } from "../library-tests.ts"

describeShard(STATIC_LIBRARY.ONETBB, oneTbbShardTest(2))
