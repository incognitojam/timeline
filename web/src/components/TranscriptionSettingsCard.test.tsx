import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptionStatus } from "../lib/api";
import TranscriptionSettingsCard from "./TranscriptionSettingsCard";

const KEY = { name: "ELEVENLABS_API_KEY", label: "Key", description: "Your ElevenLabs API key.", origin: null };

function status(overrides: Partial<TranscriptionStatus> = {}): TranscriptionStatus {
  return { key: { ...KEY, source: null, updatedAt: null }, balance: null, balanceError: null, ...overrides };
}

describe("TranscriptionSettingsCard", () => {
  afterEach(cleanup);

  it("sets a key write-only, then shows the credits left", async () => {
    const [current, setCurrent] = createSignal(status());
    const onSaveKey = vi.fn(async (_name: string, _value: string | null) => {
      setCurrent(status({
        key: { ...KEY, source: "store", updatedAt: "2026-12-07T10:00:00.000Z" },
        balance: { remaining: 88_000, limit: 100_000, resetsAt: "2027-01-01T00:00:00.000Z" },
      }));
    });
    const view = render(() => <TranscriptionSettingsCard status={current()} loadError={null} onSaveKey={onSaveKey} />);

    expect(view.getByText(/Not set\./)).toBeTruthy();
    const create = view.getByRole("link", { name: "Create a key" }) as HTMLAnchorElement;
    expect(create.href).toBe("https://elevenlabs.io/app/developers/api-keys");
    expect(create.target).toBe("_blank");
    expect(create.rel).toBe("noopener noreferrer");
    expect(create.parentElement?.textContent).toContain("with Speech to Text and User read access.");
    expect(view.getByText("Set a key to see them")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Set key" }));
    const input = view.getByLabelText("Key") as HTMLInputElement;
    expect(input.type).toBe("password");
    fireEvent.input(input, { target: { value: "example-key" } });
    fireEvent.click(view.getByRole("button", { name: "Save key" }));

    await waitFor(() => expect(onSaveKey).toHaveBeenCalledWith("ELEVENLABS_API_KEY", "example-key"));
    await waitFor(() => expect(view.getByText("88,000")).toBeTruthy());
    expect(view.container.textContent).toContain("of 100,000");
    expect(view.container.textContent).not.toContain("example-key");
    expect(view.getByRole("button", { name: "Replace" })).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(onSaveKey).toHaveBeenLastCalledWith("ELEVENLABS_API_KEY", null));
  });

  it("shows why there is no balance, and a key from the environment file without buttons", () => {
    const view = render(() => (
      <TranscriptionSettingsCard
        status={status({
          key: { ...KEY, source: "environment", updatedAt: null },
          balanceError: "ElevenLabs refused the API key (HTTP 401, invalid_api_key)",
        })}
        loadError={null}
        onSaveKey={vi.fn()}
      />
    ));
    expect(view.getByRole("alert").textContent).toBe("ElevenLabs refused the API key (HTTP 401, invalid_api_key)");
    expect(view.container.textContent).toContain("Set in the environment file");
    expect(view.queryByRole("button")).toBeNull();
  });
});
