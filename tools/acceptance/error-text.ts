/** What went wrong and where. Firefox and WebKit leave the message out of the stack. */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const message = `${error.name}: ${error.message}`;
  if (!error.stack) return message;
  return error.stack.includes(error.message) ? error.stack : `${message}\n${error.stack}`;
}
