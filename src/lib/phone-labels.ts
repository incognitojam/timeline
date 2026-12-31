// The same address can appear alone as a sender or inside a participant-built title.
export function phoneLabel(value: string | null | undefined, fallback: string) {
  const label = value?.trim();
  if (!label || !/\p{L}/u.test(label) || /@|\blid:\d|gm:|gm-participant-/i.test(label)) return fallback;
  return (label.match(/\p{Nd}/gu)?.length ?? 0) >= 5 ? fallback : label;
}

export function phoneSender(sender: string | null, address: string | null, identity: string | null, self: number | null) {
  // Phone normalization can collapse unrelated business addresses such as O2 and Shop2 to the same identity.
  const label = address && /\p{L}/u.test(address) && identity !== address ? address : sender ?? address;
  return phoneLabel(label, self ? "You" : "Unknown sender");
}
