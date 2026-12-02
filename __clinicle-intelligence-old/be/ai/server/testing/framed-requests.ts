// Raw requests a forwarding hop must pass on as exactly one request. Each carries a second request in its body, which only
// a hop that loses the body's framing would send as a request of its own.
import { connect, type NetConnectOpts } from "node:net";
import { expect } from "vitest";

export const HIDDEN_REQUEST = "POST /api/hidden HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n";

export interface FramedRequest { name: string; method: string; raw: string }

export const chunked = (body: string) => `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`;

export function framedRequests(path: string, body = HIDDEN_REQUEST): FramedRequest[] {
  const length = `Content-Length: ${Buffer.byteLength(body)}`;
  return ["GET", "HEAD", "DELETE", "OPTIONS", "POST", "PUT"].flatMap((method) => {
    const request = (name: string, headers: string, sent: string) => ({ name: `${method} ${name}`, method, raw: `${method} ${path} HTTP/1.1\r\nHost: x\r\n${headers}\r\n\r\n${sent}` });
    return [
      request("chunked", "Transfer-Encoding: chunked\r\nConnection: close", chunked(body)),
      request("chunked, named in Connection", "Transfer-Encoding: chunked\r\nConnection: close, transfer-encoding", chunked(body)),
      request("Content-Length named in Connection", `${length}\r\nConnection: close, content-length`, body),
    ];
  });
}

/** Sends the bytes as they are and answers with what came back once the connection closed, or after `ms`. */
export function sendRaw(where: NetConnectOpts, raw: string, ms = 2_000): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(where, () => socket.write(raw));
    let answer = "";
    const timer = setTimeout(() => socket.destroy(), ms);
    socket.on("data", (chunk) => { answer += chunk; });
    socket.on("error", () => {});
    socket.on("close", () => { clearTimeout(timer); resolve(answer); });
  });
}

/** `seen` is what the server behind the hop received: for every form, the one request it sent, with its whole body. */
export async function expectOneForOne(where: NetConnectOpts, seen: Array<{ line: string; body: string }>, forms: FramedRequest[], forwarded: string, body = HIDDEN_REQUEST): Promise<void> {
  const got: Record<string, unknown> = {};
  const wanted: Record<string, unknown> = {};
  for (const form of forms) {
    seen.length = 0;
    await sendRaw(where, form.raw);
    // A second request would follow the first at once on the same connection.
    await new Promise((resolve) => setTimeout(resolve, 40));
    got[form.name] = [...seen];
    wanted[form.name] = [{ line: `${form.method} ${forwarded}`, body }];
  }
  expect(got).toEqual(wanted);
}
