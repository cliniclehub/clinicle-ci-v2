import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { requestBody } from "./request-body.ts";

it("decodes a multi-byte character split across chunks once, not per chunk", async () => {
  const bytes = Buffer.from("مرحبا", "utf8");
  const split = [bytes.subarray(0, 3), bytes.subarray(3)];
  expect(await requestBody(Readable.from(split))).toBe("مرحبا");
});

it("takes string chunks too", async () => {
  expect(await requestBody(Readable.from(["a", "b"]))).toBe("ab");
});
