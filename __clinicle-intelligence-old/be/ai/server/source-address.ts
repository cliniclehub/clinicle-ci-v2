/** One way to write a client address, and what its sign-in tries are counted under. */
import { BlockList, isIP } from "node:net";

import { addressKey } from "../relay/src/limits.ts";

/** No brackets, port or zone; IPv6 in its short lower-case form; an IPv4 address carried inside IPv6 (::ffff:a.b.c.d)
 * as plain IPv4. Anything that is not an address (the phone relay's names) is left as it is. */
export function canonicalAddress(value: string): string {
  const bare = /^\[([^\]]*)\](?::\d+)?$/.exec(value)?.[1] ?? /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(value)?.[1] ?? value;
  const address = bare.split("%")[0]!;
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6) return value;
  const short = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(short);
  if (!mapped) return short;
  const high = parseInt(mapped[1]!, 16);
  const low = parseInt(mapped[2]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** Ranges where one /64 holds many parties, so each address counts on its own. Tailscale gives each device its own
 * address in fd7a:115c:a1e0::/48 and ties it to the device's key, so no device can move to another's. 64:ff9b::/96 is
 * how a NAT64 or SIIT translator writes an IPv4 visitor, whose address is in the last 32 bits. */
const ONE_BY_ONE = new BlockList();
ONE_BY_ONE.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");
ONE_BY_ONE.addSubnet("64:ff9b::", 96, "ipv6");

/** One machine is routinely given a whole IPv6 /64 and could change address within it, so a /64 is one source, the
 * ranges above aside. All of 127.0.0.0/8 is this machine, and a program on it may use any of those addresses (Linux), so
 * it is one source too. `::1` stays itself: it is this machine, which the pairing lockout treats apart. */
export function countedSource(source: string): string {
  const address = canonicalAddress(source);
  if (isIP(address) === 4) return address.startsWith("127.") ? "127.0.0.1" : address;
  return isIP(address) !== 6 || address === "::1" || ONE_BY_ONE.check(address, "ipv6") ? address : addressKey(address);
}
