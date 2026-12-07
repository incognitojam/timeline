import { describe, expect, it } from "vitest";
import type { TimelineEvent } from "./types";
import { callSummary } from "./calls";

function call(type: string, duration_ms: number | null): TimelineEvent {
  return {
    id: 1, source: "phone", source_id: "c1", source_account: "owner", type, timestamp: "2026-07-10T10:20:00.000Z",
    end_timestamp: null, duration_ms, title: "Alice", content: null, latitude: null, longitude: null, location_name: null,
    people: null, tags: null, raw_data: "{}", imported_at: "2026-07-10T10:20:00.000Z", import_batch: null, conversation_id: null,
  };
}

describe("callSummary", () => {
  it("gives a call's direction and length, or that nobody answered", () => {
    expect(callSummary(call("call:incoming", 300_000))).toBe("Incoming call • 5m");
    expect(callSummary(call("call:outgoing", 13_000))).toBe("Outgoing call • 13s");
    expect(callSummary(call("call:outgoing", 0))).toBe("Outgoing call • no answer");
    expect(callSummary(call("call:missed", 0))).toBe("Missed call");
    expect(callSummary(call("call:type7", null))).toBe("Call");
    expect(callSummary(call("message:dm:call", 720_000))).toBe("Call • 12m");
    expect(callSummary(call("message:call", 0))).toBe("Missed call");
  });

  it("is null for anything that isn't a call", () => {
    expect(callSummary(call("sms:received", null))).toBeNull();
  });
});
