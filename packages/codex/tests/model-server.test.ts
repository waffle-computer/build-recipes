import assert from "node:assert/strict"
import { test } from "node:test"
import { offeredTools } from "./model-server.ts"

const tool = (name: string, more: object = {}) => ({ type: "function", name, ...more })
const request = (tools: readonly object[], added: readonly object[] = []) =>
  ({ model: "m", tools, input: [{ type: "additional_tools", tools: added }] }) as never

test("only tools that a model can call at once count", () => {
  const hidden = { defer_loading: true }
  assert.deepEqual(offeredTools(request([])), [])
  assert.deepEqual(offeredTools(request([tool("exec_command", hidden)])), [])
  const space = tool("functions", { tools: [tool("apply_patch"), tool("exec_command", hidden)] })
  assert.deepEqual(offeredTools(request([tool("wait")], [space])), ["wait", "apply_patch"])
})
