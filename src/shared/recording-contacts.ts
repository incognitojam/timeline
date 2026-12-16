// Distinguish a manual link from a contact reference copied from an imported call.
export const recordingPerson = (id: number) => `contact:${id}:recording`;

export function recordingContactId(person: string): number | undefined {
  const match = /^contact:(\d+):recording$/.exec(person);
  return match ? Number(match[1]) : undefined;
}

export function recordingContacts(people: string | null): number[] {
  const identifiers: string[] = JSON.parse(people ?? "[]");
  return identifiers.map(recordingContactId).filter(id => id !== undefined);
}

export interface RecordingContactEdit {
  previous: number[];
  contacts: number[];
  newName?: string;
}
