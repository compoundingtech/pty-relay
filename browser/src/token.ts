export const TOKEN_UPGRADE_MESSAGE = "Missing or invalid pre-shared key. Upgrade the daemon and get a new token URL (with #key.secret?psk=…).";

export interface TokenCredentials {
  publicKey: Uint8Array;
  publicKeyB64: string;
  secret: Uint8Array;
  preSharedKey: Uint8Array;
  clientToken: string | null;
}

const base64urlDecode = (input: string): Uint8Array => {
  let s = input.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

/** PSK parameters belong inside the fragment, never the HTTP query. */
export const parseTokenFragment = (fragment: string): TokenCredentials | null => {
  const queryStart = fragment.indexOf("?");
  const credentials = queryStart === -1 ? fragment : fragment.slice(0, queryStart);
  const parts = credentials.split(".");
  if (parts.length < 2 || parts.length > 3) return null;
  const [keyB64, secretB64] = parts;
  let publicKey: Uint8Array;
  let secret: Uint8Array;
  try {
    publicKey = base64urlDecode(keyB64);
    secret = base64urlDecode(secretB64);
  } catch {
    return null;
  }
  if (publicKey.length !== 32 || secret.length !== 32) return null;

  const params = new URLSearchParams(queryStart === -1 ? "" : fragment.slice(queryStart + 1));
  const pskValues = params.getAll("psk");
  if (pskValues.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(pskValues[0])) {
    throw new Error(TOKEN_UPGRADE_MESSAGE);
  }
  const preSharedKey = base64urlDecode(pskValues[0]);
  if (preSharedKey.length !== 32) throw new Error(TOKEN_UPGRADE_MESSAGE);

  return {
    publicKey,
    publicKeyB64: keyB64,
    secret,
    preSharedKey,
    clientToken: parts.length === 3 ? parts[2] : null,
  };
};
