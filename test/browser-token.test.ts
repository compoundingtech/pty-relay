import { describe, expect, it } from "vitest";
import { parseTokenFragment, TOKEN_UPGRADE_MESSAGE } from "../browser/src/token.ts";

const key = Buffer.alloc(32, 1).toString("base64url");
const secret = Buffer.alloc(32, 2).toString("base64url");
const psk = Buffer.alloc(32, 3).toString("base64url");

describe("browser token fragment", () => {
  it("decodes a mandatory PSK from the fragment query without altering the client token", () => {
    const url = new URL(`https://relay.example/session#${key}.${secret}.approved-client?psk=${psk}`);
    const token = parseTokenFragment(url.hash.slice(1));
    expect(url.search).toBe("");
    expect(token).toEqual({
      publicKey: new Uint8Array(32).fill(1),
      publicKeyB64: key,
      secret: new Uint8Array(32).fill(2),
      preSharedKey: new Uint8Array(32).fill(3),
      clientToken: "approved-client",
    });
  });

  it("accepts tokens without an embedded client approval token", () => {
    expect(parseTokenFragment(`${key}.${secret}?psk=${psk}`)?.clientToken).toBeNull();
  });

  it.each([
    "",
    "?psk=",
    "?psk=invalid",
    `?psk=${Buffer.alloc(31).toString("base64url")}`,
    `?psk=${Buffer.alloc(33).toString("base64url")}`,
    `?psk=${"!".repeat(43)}`,
    `?psk=${psk}&psk=${psk}`,
  ])("rejects missing or malformed PSK suffix %s with an upgrade instruction", (suffix) => {
    expect(() => parseTokenFragment(`${key}.${secret}${suffix}`)).toThrow(TOKEN_UPGRADE_MESSAGE);
  });

  it("does not accept a PSK placed in the HTTP query", () => {
    const url = new URL(`https://relay.example/?psk=${psk}#${key}.${secret}`);
    expect(() => parseTokenFragment(url.hash.slice(1))).toThrow(TOKEN_UPGRADE_MESSAGE);
  });

  it("still validates the public key and pairing secret", () => {
    expect(parseTokenFragment(`bad.${secret}?psk=${psk}`)).toBeNull();
    expect(parseTokenFragment(`${key}.bad?psk=${psk}`)).toBeNull();
    expect(parseTokenFragment(`${key}.${secret}.client.extra?psk=${psk}`)).toBeNull();
  });
});
