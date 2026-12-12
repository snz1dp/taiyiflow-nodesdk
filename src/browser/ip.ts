export interface IpAddress {
  readonly version: 4 | 6;
  readonly bytes: Uint8Array;
}

export interface IpNetwork {
  readonly version: 4 | 6;
  readonly bytes: Uint8Array;
  readonly prefix: number;
}

export function parseIp(value: string): IpAddress | undefined {
  const trimmed = value.trim();
  return trimmed.includes(":") ? parseIpv6(trimmed) : parseIpv4(trimmed);
}

/** Accepts host bits outside the prefix, like Python's `ip_network(strict=False)`. */
export function parseNetwork(value: string): IpNetwork | undefined {
  const [address, prefix, extra] = value.trim().split("/");
  if (extra !== undefined) {
    return undefined;
  }
  const parsed = parseIp(address ?? "");
  if (!parsed) {
    return undefined;
  }
  const width = parsed.version === 4 ? 32 : 128;
  if (prefix === undefined) {
    return { version: parsed.version, bytes: parsed.bytes, prefix: width };
  }
  if (!/^\d{1,3}$/.test(prefix)) {
    return undefined;
  }
  const length = Number(prefix);
  return length <= width
    ? { version: parsed.version, bytes: parsed.bytes, prefix: length }
    : undefined;
}

export function networkContains(network: IpNetwork, address: IpAddress): boolean {
  if (network.version !== address.version) {
    return false;
  }
  let remaining = network.prefix;
  for (let index = 0; remaining > 0; index += 1) {
    const bits = Math.min(8, remaining);
    const mask = (0xff << (8 - bits)) & 0xff;
    if ((network.bytes[index] ?? 0) !== ((address.bytes[index] ?? 0) & mask)) {
      return false;
    }
    remaining -= bits;
  }
  return true;
}

const IPV4_PRIVATE: readonly string[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
];

const IPV6_PRIVATE: readonly string[] = [
  "::/128",
  "::1/128",
  "::ffff:0:0/96",
  "64:ff9b::/96",
  "100::/64",
  "2001::/23",
  "2001:db8::/32",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
];

// Global addresses inside 2001::/23 that Python's ipaddress does not treat as private.
const IPV6_PRIVATE_EXCEPTIONS: readonly string[] = [
  "2001:1::1/128",
  "2001:1::2/128",
  "2001:3::/32",
  "2001:4:112::/48",
  "2001:20::/28",
  "2001:30::/28",
];

const PRIVATE_V4 = IPV4_PRIVATE.map((cidr) => parseNetworkOrThrow(cidr));
const PRIVATE_V6 = IPV6_PRIVATE.map((cidr) => parseNetworkOrThrow(cidr));
const EXCEPTIONS_V6 = IPV6_PRIVATE_EXCEPTIONS.map((cidr) => parseNetworkOrThrow(cidr));

/** Local, private, multicast or otherwise non-public addresses are blocked. */
export function isNonPublicAddress(address: IpAddress): boolean {
  const networks = address.version === 4 ? PRIVATE_V4 : PRIVATE_V6;
  if (!networks.some((network) => networkContains(network, address))) {
    return false;
  }
  return !EXCEPTIONS_V6.some((network) => networkContains(network, address));
}

function parseNetworkOrThrow(cidr: string): IpNetwork {
  const network = parseNetwork(cidr);
  if (!network) {
    throw new Error(`Invalid CIDR literal: ${cidr}`);
  }
  return network;
}

function parseIpv4(value: string): IpAddress | undefined {
  const parts = value.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  const bytes = new Uint8Array(4);
  for (let index = 0; index < 4; index += 1) {
    const part = parts[index] ?? "";
    if (!/^\d{1,3}$/.test(part)) {
      return undefined;
    }
    const octet = Number(part);
    if (octet > 255) {
      return undefined;
    }
    bytes[index] = octet;
  }
  return { version: 4, bytes };
}

function parseIpv6(value: string): IpAddress | undefined {
  const halves = value.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const head = splitGroups(halves[0] ?? "");
  const tail = halves.length === 2 ? splitGroups(halves[1] ?? "") : [];
  if (!head || !tail) {
    return undefined;
  }
  const bytes = new Uint8Array(16);
  const headLength = writeGroups(head, bytes, 0, false);
  const tailLength = writeGroups(tail, bytes, 16, true);
  if (headLength === undefined || tailLength === undefined) {
    return undefined;
  }
  // Without `::` the eight groups must be complete; with it the halves leave room for it.
  if (halves.length === 1 ? headLength !== 16 : headLength + tailLength >= 16) {
    return undefined;
  }
  return { version: 6, bytes };
}

/** Each group is two bytes; a trailing IPv4 literal such as `::ffff:10.0.0.1` is four. */
function splitGroups(value: string): number[][] | undefined {
  if (!value) {
    return [];
  }
  const groups: number[][] = [];
  const parts = value.split(":");
  for (const [index, part] of parts.entries()) {
    const ipv4 = part.includes(".") ? parseIpv4(part) : undefined;
    if (ipv4) {
      return index === parts.length - 1 ? [...groups, [...ipv4.bytes]] : undefined;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) {
      return undefined;
    }
    const group = Number.parseInt(part, 16);
    groups.push([group >> 8, group & 0xff]);
  }
  return groups;
}

function writeGroups(
  groups: readonly number[][],
  target: Uint8Array,
  edge: number,
  fromEnd: boolean,
): number | undefined {
  let cursor = 0;
  for (const group of groups) {
    for (const byte of group) {
      const position = fromEnd ? target.length - 1 - cursor : edge + cursor;
      if (position < 0 || position >= target.length) {
        return undefined;
      }
      target[position] = byte;
      cursor += 1;
    }
  }
  return cursor;
}
