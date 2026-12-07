/** Call events from any source: `call:*` (phone, Skype logs) and `…:call` messages (Facebook, Skype, Discord). */
export function isCallEventType(type: string): boolean {
  return type.startsWith("call:") || type.endsWith(":call");
}
