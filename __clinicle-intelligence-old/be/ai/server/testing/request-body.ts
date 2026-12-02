// A test server's request body as text: the bytes are joined first and decoded once, so a character split across chunks
// (Arabic, any multi-byte UTF-8) survives. Decoding each chunk (`chunk.toString()`) turns the split halves into U+FFFD.
export async function requestBody(request: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
