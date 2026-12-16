export const MAX_KEYTERMS = 100;
export const KEYTERM_ERROR = `Use up to ${MAX_KEYTERMS} distinct terms with a letter, at most 5 words and 50 characters each. Avoid < > { } [ ] and backslashes.`;

/** A spelling Scribe accepts as a key term: at most 50 characters and 5 words, none of `<>{}[]\`. */
export function isKeyterm(name: string): boolean {
  return !/\p{Cc}/u.test(name) && name.length > 0 && name.length <= 50 && name.split(/\s+/).length <= 5 && !/[<>{}[\]\\]/.test(name) && /\p{L}/u.test(name);
}

export function validKeyterms(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_KEYTERMS &&
    value.every(term => typeof term === "string" && term === term.trim() && isKeyterm(term)) &&
    new Set(value).size === value.length;
}

export function splitTerms(text: string): string[] {
  return text.split("\n").map(line => line.trim()).filter(Boolean);
}

export interface VocabularyList {
  id: number;
  revision: number;
  title: string;
  terms: string[];
  contactId: number | null;
  contact?: VocabularyContact;
  suggested: boolean;
}

export interface VocabularyContact {
  id: number;
  name: string;
}

export interface Vocabulary {
  contacts: VocabularyContact[];
  lists: VocabularyList[];
}

export type VocabularyChange =
  | { action: "create"; title: string; terms: string[]; contactId: number | null }
  | ({ action: "update" } & Omit<VocabularyList, "contact" | "suggested">)
  | { action: "delete"; id: number; revision: number };
