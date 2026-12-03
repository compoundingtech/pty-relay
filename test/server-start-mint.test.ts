import { describe, it, expect, beforeAll, vi } from "vitest";
import sodium from "libsodium-wrappers-sumo";
import { handleMintRequest, dispatchPublicClientPlaintext } from "../src/commands/server/start.ts";
import { encodeFrame, FRAME_TYPE } from "../src/relay/channel-framing.ts";
import { preauthSigningPayload } from "../src/crypto/canonical-json.ts";
import { verifySignature } from "../src/crypto/signing.ts";

beforeAll(async () => {
  await sodium.ready;
});

describe("enrollment transport authorization", () => {
  const app = (type: string, channel = 0): Uint8Array =>
    encodeFrame(channel, FRAME_TYPE.DATA, new TextEncoder().encode(JSON.stringify({ type })));

  it.each(["list", "attach", "spawn", "peek", "send", "tag", "events_subscribe", "channel_open", "keepalive"])(
    "closes enrollment peers sending %s before session/channel dispatch",
    (type) => {
      const dispatch = vi.fn();
      const close = vi.fn();
      dispatchPublicClientPlaintext(app(type), "preauth", dispatch, close);
      expect(close).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it.each(["hello", "mint_request"])("permits enrollment %s", (type) => {
    const dispatch = vi.fn();
    const close = vi.fn();
    dispatchPublicClientPlaintext(app(type), "preauth", dispatch, close);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it("closes enrollment peers sending terminal-channel bytes or malformed frames", () => {
    for (const bytes of [app("hello", 1), new Uint8Array([0]), new TextEncoder().encode('{"type":"mint_request"}')]) {
      const dispatch = vi.fn();
      const close = vi.fn();
      dispatchPublicClientPlaintext(bytes, "preauth", dispatch, close);
      expect(close).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    }
  });

  it("leaves registered-client session and channel dispatch unchanged", () => {
    const dispatch = vi.fn();
    const close = vi.fn();
    dispatchPublicClientPlaintext(app("attach"), undefined, dispatch, close);
    dispatchPublicClientPlaintext(app("channel_open"), undefined, dispatch, close);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
  });
});

describe("handleMintRequest (minter side of the preauth-claim flow)", () => {
  it("signs a valid payload using the pairing_hash_id from the paired frame", async () => {
    const kp = sodium.crypto_sign_keypair();
    const replies: Array<Record<string, unknown>> = [];
    const reply = (p: Record<string, unknown>) => { replies.push(p); };

    await handleMintRequest(
      {
        type: "mint_request",
        public_key: "joiner_pk_b64",
        label: "new-laptop",
        role: "client",
        nonce: "nnn",
        exp: 1_700_000_300,
      },
      kp.privateKey,
      "01HVCACCT0000000000000000",
      "01HVCPH00000000000000000",
      reply
    );

    expect(replies).toHaveLength(1);
    const reply0 = replies[0] as any;
    expect(reply0.type).toBe("mint_ready");
    expect(reply0.preauth_hash_id).toBe("01HVCPH00000000000000000");
    expect(reply0.account_id).toBe("01HVCACCT0000000000000000");
    expect(typeof reply0.minter_signature).toBe("string");

    // Sig verifies against the canonical preauth signing payload
    const expected = preauthSigningPayload({
      accountId: "01HVCACCT0000000000000000",
      exp: 1_700_000_300,
      nonce: "nnn",
      preauthHashId: "01HVCPH00000000000000000",
      publicKey: "joiner_pk_b64",
    });
    const sig = sodium.from_base64(
      reply0.minter_signature,
      sodium.base64_variants.URLSAFE_NO_PADDING
    );
    expect(verifySignature(expected, sig, kp.publicKey)).toBe(true);
  });

  it("rejects when pairing_hash_id is missing from the paired frame", async () => {
    const kp = sodium.crypto_sign_keypair();
    const replies: any[] = [];

    await handleMintRequest(
      {
        type: "mint_request",
        public_key: "joiner",
        label: "new",
        role: "client",
        nonce: "n",
        exp: 1_700_000_300,
      },
      kp.privateKey,
      "01HVCACCT",
      undefined,
      (p) => replies.push(p)
    );

    expect(replies).toHaveLength(1);
    expect(replies[0].type).toBe("error");
    expect(replies[0].message).toMatch(/pairing_hash_id missing/);
  });

  it("rejects a malformed request (missing role)", async () => {
    const kp = sodium.crypto_sign_keypair();
    const replies: any[] = [];
    await handleMintRequest(
      {
        type: "mint_request",
        public_key: "p",
        label: "l",
        nonce: "n",
        exp: 1,
      },
      kp.privateKey,
      "acct",
      "ph",
      (p) => replies.push(p)
    );
    expect(replies[0].type).toBe("error");
    expect(replies[0].message).toMatch(/malformed/);
  });

  it("rejects role=daemon — preauth claims are client-only now", async () => {
    const kp = sodium.crypto_sign_keypair();
    const replies: any[] = [];
    await handleMintRequest(
      {
        type: "mint_request",
        public_key: "p",
        label: "l",
        role: "daemon",
        nonce: "n",
        exp: 1_700_000_300,
      },
      kp.privateKey,
      "acct",
      "ph",
      (p) => replies.push(p)
    );
    expect(replies[0].type).toBe("error");
    expect(replies[0].message).toMatch(/role must be client/);
  });
});
