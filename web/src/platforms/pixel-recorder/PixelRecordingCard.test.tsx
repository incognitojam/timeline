import { fireEvent, render, screen } from "@solidjs/testing-library";
import { expect, it, vi } from "vitest";
import PixelRecordingCard from "./PixelRecordingCard";

it("plays the selected Google passage without inventing a speaker", () => {
  const event = {
    id: 42,
    timestamp: "2026-03-12T12:15:55Z",
    duration_ms: 12000,
    raw_data: JSON.stringify({ words: [{ start: 6000, text: "\nPlant" }, { start: 6500, text: "rosemary." }] }),
  };
  const { container } = render(() => <PixelRecordingCard event={event} />);
  const audio = container.querySelector("audio");
  if (!audio) throw new Error("Missing player");
  audio.play = vi.fn().mockResolvedValue(undefined);
  fireEvent.click(screen.getByText("Google transcript"));
  fireEvent.click(screen.getByText("Plant rosemary."));
  expect(audio.getAttribute("src")).toBe("/api/call-recordings/42/audio");
  expect(audio.currentTime).toBe(6);
  expect(audio.play).toHaveBeenCalled();
  expect(container.textContent).not.toMatch(/speaker|call/i);
});
