import { describe, expect, test } from "bun:test";
import { deriveT3ProjectIcon, parseT3ProjectIcon } from "./project-icon";

describe("parseT3ProjectIcon", () => {
  test("accepts each kind T3 Code stores", () => {
    expect(parseT3ProjectIcon({ kind: "lucide", name: "calendar-1", color: "blue" }))
      .toEqual({ kind: "lucide", name: "calendar-1", color: "blue" });
    expect(parseT3ProjectIcon({ kind: "emoji", emoji: "🧵" })).toEqual({ kind: "emoji", emoji: "🧵" });
    expect(parseT3ProjectIcon({ kind: "monogram", text: "AB", color: "rose" }))
      .toEqual({ kind: "monogram", text: "AB", color: "rose" });
  });

  test("reads an older lucide icon carrying monogram text as that monogram", () => {
    expect(parseT3ProjectIcon({ kind: "lucide", name: "box", color: "teal", monogramText: "QX" }))
      .toEqual({ kind: "monogram", text: "QX", color: "teal" });
  });

  test("treats unknown kinds and malformed values as no icon", () => {
    expect(parseT3ProjectIcon(null)).toBeNull();
    expect(parseT3ProjectIcon({ kind: "favicon", path: "icon.png" })).toBeNull();
    expect(parseT3ProjectIcon({ kind: "lucide", name: "box", color: "chartreuse" })).toBeNull();
    expect(parseT3ProjectIcon({ kind: "lucide", name: "Not A Name", color: "blue" })).toBeNull();
    expect(parseT3ProjectIcon({ kind: "emoji", emoji: " " })).toBeNull();
  });
});

describe("deriveT3ProjectIcon", () => {
  test("takes T3 Code's letters for a project", () => {
    expect(deriveT3ProjectIcon("northwind-ingest").text).toBe("NI");
    expect(deriveT3ProjectIcon("dotfiles").text).toBe("DS");
    expect(deriveT3ProjectIcon("P110/Parcels").text).toBe("P1");
    expect(deriveT3ProjectIcon("---").text).toBe("PR");
  });

  test("picks the same colour for the same name, whatever its case", () => {
    const icon = deriveT3ProjectIcon("Example-App");
    expect(icon).toEqual(deriveT3ProjectIcon("example-app"));
    expect(icon.kind).toBe("monogram");
  });
});
