import { describe, expect, it } from "bun:test";
import { describeLiveStatus, type LiveStatus } from "./live-status";

const at = (state: LiveStatus["state"], lastPushAt: string | null = null): LiveStatus => ({ state, since: "2026-11-29T01:00:00.000Z", lastPushAt });
const clock = (iso: string) => iso.slice(11, 16);

describe("describeLiveStatus", () => {
  it("names each state with the moment it began", () => {
    expect(describeLiveStatus(at("live", "2026-11-29T01:05:00.000Z"), clock)).toBe("live, last push 01:05");
    expect(describeLiveStatus(at("live"), clock)).toBe("live, connected 01:00, nothing pushed yet");
    expect(describeLiveStatus(at("connecting"), clock)).toBe("connecting, started 01:00");
    expect(describeLiveStatus(at("reconnecting"), clock)).toBe("reconnecting, started 01:00");
    expect(describeLiveStatus(at("phone_not_responding"), clock)).toBe("Waiting for phone since 01:00 · no successful sync yet");
    expect(describeLiveStatus(at("restarting"), clock)).toBe("restarting, stopped 01:00");
    expect(describeLiveStatus(at("repair_needed", "2026-11-28T23:00:00.000Z"), clock)).toBe("re-pair needed, rejected 01:00");
  });
});
