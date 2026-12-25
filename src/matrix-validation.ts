export function isSafeHomeserver(value: string): boolean {
  if (
    value.length === 0 ||
    /\s/u.test(value) ||
    value.includes("\\") ||
    // eslint-disable-next-line no-control-regex -- homeserver values reject ASCII controls
    /[\u0000-\u001F\u007F]/u.test(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      !value.includes("?") &&
      !value.includes("#") &&
      url.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function isMatrixId(value: string, prefix: "@" | "!"): boolean {
  if (value[0] !== prefix) {
    return false;
  }
  const separator = value.indexOf(":", 1);
  if (separator === -1) {
    // v12 uses the create event's SHA-256 reference hash in unpadded base64url.
    return prefix === "!" && /^![A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(value);
  }
  if (separator === 1) {
    return false;
  }
  const localpart = value.slice(1, separator);
  const serverName = value.slice(separator + 1);
  return (
    // eslint-disable-next-line no-control-regex -- Matrix localparts reject ASCII controls
    /^[^\s\u0000-\u001F\u007F:[\],]+$/u.test(localpart) && isMatrixServerName(serverName)
  );
}

export function isMatrixServerName(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  const hostname = String.raw`[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?`;
  const match = new RegExp(`^(?:(${hostname})|\\[([0-9A-Fa-f:.]+)\\])(?::([0-9]{1,5}))?$`, "u").exec(value);
  return match !== null && (match[3] === undefined || Number(match[3]) <= 65_535);
}

export function isValidMatrixEventId(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("$") || value.length < 2) {
    return false;
  }

  // Event IDs are opaque across room versions. Keep validation to the common
  // client-facing constraints so historical and modern forms remain valid.
  if (Buffer.byteLength(value, "utf8") > 255) {
    return false;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint === undefined ||
      codePoint <= 0x1f ||
      codePoint === 0x7f ||
      (codePoint >= 0x80 && codePoint <= 0x9f) ||
      (codePoint >= 0xd8_00 && codePoint <= 0xdf_ff) ||
      /\s/u.test(character)
    ) {
      return false;
    }
  }
  return true;
}

export function isValidMatrixDeviceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._=-]+$/u.test(value);
}
