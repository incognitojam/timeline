import { expect, spyOn, test } from "bun:test";
import { app } from "./index";

// A malformed escape makes decodeURIComponent throw inside the handler.
test("an unexpected API error is JSON without its details", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  const response = await app.request("/api/identities/%25E0%25A4");
  expect(response.status).toBe(500);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toEqual({ error: "Internal Server Error" });
  expect(log).toHaveBeenCalledWith(expect.any(URIError));
});
