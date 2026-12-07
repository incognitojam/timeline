/** `+447700900123` from `447700900123@s.whatsapp.net`; null for any other JID (groups, LIDs, broadcasts, and WhatsApp's own `0@s.whatsapp.net`). E.164 numbers have at most 15 digits. */
export function phoneNumberFromJid(jid: unknown): string | null {
  if (typeof jid !== "string") return null;
  const match = /^(\d{7,15})@s\.whatsapp\.net$/.exec(jid);
  return match ? `+${match[1]}` : null;
}
