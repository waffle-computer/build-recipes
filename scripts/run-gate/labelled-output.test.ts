import { expect, test } from "bun:test"
import { labelledOutput } from "./labelled-output.ts"

const encoder = new TextEncoder()

test("names the gate on every line, however the output is cut", () => {
  const text = "first é line\nsecond\n\nlast without newline"
  for (let size = 1; size <= text.length; size += 1) {
    const written: string[] = []
    const output = labelledOutput("image", (part) => written.push(part))
    const bytes = encoder.encode(text)
    for (let at = 0; at < bytes.length; at += size) output.add(bytes.subarray(at, at + size))
    output.end()
    expect(written).toEqual([
      "[image] first é line\n",
      "[image] second\n",
      "[image] \n",
      "[image] last without newline\n",
    ])
  }
})

test("writes a line as soon as it is complete", () => {
  const written: string[] = []
  const output = labelledOutput("image", (part) => written.push(part))
  output.add(encoder.encode("testHuf: started\ntest"))
  expect(written).toEqual(["[image] testHuf: started\n"])
})

test("keeps GitHub's annotations at the start of the line", () => {
  const written: string[] = []
  const output = labelledOutput("image", (part) => written.push(part))
  output.add(encoder.encode("::error file=a.ts::failed\n"))
  output.end()
  expect(written).toEqual(["::error file=a.ts::failed\n"])
})
