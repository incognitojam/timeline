import type { PlatformMeta } from "../types";

export const bankMeta = {
  id: "bank",
  color: "#5b8c5a",
  sources: [
    {
      id: "bank",
      label: "Bank",
      eventTypes: [
        "transaction",
        "transaction:bills",
        "transaction:cash",
        "transaction:credit",
        "transaction:entertainment",
        "transaction:food",
        "transaction:groceries",
        "transaction:shopping",
        "transaction:transport",
      ],
    },
  ],
} as const satisfies PlatformMeta;
