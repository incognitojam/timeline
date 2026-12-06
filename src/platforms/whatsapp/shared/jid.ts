/** `+447700900123` from `447700900123@s.whatsapp.net`; null for any other JID (groups, LIDs, broadcasts). */
export function phoneNumberFromJid(jid: unknown): string | null {
  if (typeof jid !== "string") return null;
  const match = /^(\d+)@s\.whatsapp\.net$/.exec(jid);
  return match ? `+${match[1]}` : null;
}
