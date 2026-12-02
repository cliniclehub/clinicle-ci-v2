import { expect, it } from "vitest";

import { storageSize } from "./AttachmentStorageSettings";

it("isolates each size as its own left-to-right run, so Arabic text cannot reorder the number and its unit", () => {
  expect(storageSize(0)).toBe("⁦0 MB⁩");
  expect(storageSize(512 * 1024 * 1024)).toBe("⁦512 MB⁩");
  expect(storageSize(2048)).toBe("⁦2 KB⁩");
});
