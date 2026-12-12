export interface GoogleWord {
  start: number;
  end: number;
  text: string;
}

export function googleText(words: GoogleWord[]) {
  return words.map(word => word.text).join(" ");
}

export function passages(words: GoogleWord[]) {
  const cues: { start: number; text: string }[] = [];
  for (const word of words) {
    const last = cues.at(-1);
    if (!last || word.text.startsWith("\n") || word.start - last.start >= 10000) cues.push({ start: word.start, text: word.text.trim() });
    else last.text += " " + word.text.trim();
  }
  return cues;
}
