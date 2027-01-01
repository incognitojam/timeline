import { expect, vi } from "vitest";

export class ChangeStream extends EventTarget {
  static connections: ChangeStream[] = [];
  static stub() {
    ChangeStream.connections = [];
    vi.stubGlobal("EventSource", ChangeStream);
  }

  close = vi.fn();
  onopen?: () => void;
  onmessage?: () => void;
  onerror?: () => void;

  constructor(url: string) {
    super();
    expect(url).toBe("/api/changes");
    ChangeStream.connections.push(this);
  }
}
