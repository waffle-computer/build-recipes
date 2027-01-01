import { expect, test } from "bun:test";
import { errorText } from "./error-text.ts";

function errorWithStack(stack: string | undefined): Error {
  const error = new RangeError("too late");
  if (stack === undefined) delete error.stack;
  else error.stack = stack;
  return error;
}

test("adds the message to a stack that leaves it out", () => {
  const stack = "check@http://127.0.0.1/app.js:1:2\nmain@http://127.0.0.1/app.js:3:4";
  expect(errorText(errorWithStack(stack))).toBe(`RangeError: too late\n${stack}`);
});

test("keeps a stack that already starts with the message", () => {
  const stack = "RangeError: too late\n    at check (http://127.0.0.1/app.js:1:2)";
  expect(errorText(errorWithStack(stack))).toBe(stack);
});

test("reports errors without a stack, and other values", () => {
  expect(errorText(errorWithStack(undefined))).toBe("RangeError: too late");
  expect(errorText("plain")).toBe("plain");
});
