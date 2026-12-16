import { expect, test } from "bun:test"
import { FAMILY_VERIFY_GATES, ONBOARDED_FAMILIES_LIST } from "../tools/family-spec.ts"
import { buildFamilySpecs } from "./build-family-specs.ts"

test.each(ONBOARDED_FAMILIES_LIST)(
  "%s verify steps are exactly its required verify gates",
  (family) => {
    const steps = buildFamilySpecs()[family].verifySteps.map((step) => step.name)
    expect(steps.toSorted()).toEqual(FAMILY_VERIFY_GATES[family].toSorted())
  },
)
