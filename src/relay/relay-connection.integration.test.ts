import { beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import sodium from "libsodium-wrappers-sumo";
import { generateKeypair, generateSecret, generateSigningKeypair, ready } from "../crypto/keys.ts";
import { Handshake, KK, NK, NKpsk2, type Pattern } from "../crypto/noise.ts";
import { RelayConnection, type PairedMeta, type RelayAuth } from "./relay-connection.ts";

beforeAll(ready);

// Exercise pairing through real WebSocket frames, not private responder methods.
const pair = async (meta: PairedMeta, auth: RelayAuth, pattern: Pattern): Promise<void> => {
  const config = { ...generateKeypair(), ...generateSigningKeypair(), secret: generateSecret() };
  const clientSigning = generateSigningKeypair();
  const clientKeys = meta.client_public_key
    ? {
        publicKey: sodium.crypto_sign_ed25519_pk_to_curve25519(clientSigning.signPublicKey),
        privateKey: sodium.crypto_sign_ed25519_sk_to_curve25519(clientSigning.signSecretKey),
      }
    : undefined;
  if (clientKeys) {
    meta = { ...meta, client_public_key: sodium.to_base64(clientSigning.signPublicKey, sodium.base64_variants.URLSAFE_NO_PADDING) };
  }
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  let connection: RelayConnection | undefined;
  try {
    let resolveHandshake!: () => void;
    let rejectHandshake!: (error: Error) => void;
    const completed = new Promise<void>((resolve, reject) => {
      resolveHandshake = resolve;
      rejectHandshake = reject;
    });
    const initiator = new Handshake({
      pattern,
      initiator: true,
      staticKeys: clientKeys,
      remoteStaticPublicKey: config.publicKey,
      preSharedKey: pattern === NKpsk2 ? auth.preSharedKey ?? generateSecret() : undefined,
    });
    server.once("connection", (socket) => {
      socket.send(JSON.stringify({ type: "paired", ...meta }));
      // The responder consumes the paired frame before the first Noise frame.
      socket.send(initiator.writeMessage());
      socket.once("message", (data) => {
        try {
          if (!Buffer.isBuffer(data)) throw new Error("Expected binary welcome");
          initiator.readMessage(new Uint8Array(data));
          initiator.split();
          resolveHandshake();
        } catch (error) {
          rejectHandshake(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    connection = new RelayConnection(`ws://127.0.0.1:${address.port}`, config, {
      onPaired: () => {},
      onHandshakeComplete: () => {},
      onEncryptedMessage: () => {},
      onPeerDisconnected: () => {},
      onError: rejectHandshake,
      onClose: () => rejectHandshake(new Error("Connection closed before handshake completed")),
    }, auth);
    connection.connect();
    await completed;
  } finally {
    connection?.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

describe("self-hosted Noise policy", () => {
  it("refuses plain NK even when the daemon has no PSK auth option", async () => {
    await expect(pair({}, {}, NK)).rejects.toThrow(/Upgrade your client.*fresh URL/);
  });

  it("refuses plain NK when the daemon has a PSK", async () => {
    await expect(pair({}, { preSharedKey: generateSecret() }, NK)).rejects.toThrow(/refusing non-PSK pairing/);
  });

  it("requires configured PSK for NKpsk2", async () => {
    await expect(pair({ noise_pattern: "NKpsk2" }, {}, NKpsk2)).rejects.toThrow(/no PSK configured/);
  });

  it("completes NKpsk2 with a configured PSK", async () => {
    await pair({ noise_pattern: "NKpsk2" }, { preSharedKey: generateSecret() }, NKpsk2);
  });

  it("keeps public enrollment NK even with a local PSK", async () => {
    await pair({ pairing_hash_id: "public-enrollment" }, { preSharedKey: generateSecret() }, NK);
  });

  it("keeps registered-client KK even with a local PSK", async () => {
    await pair({ client_public_key: "registered" }, { preSharedKey: generateSecret() }, KK);
  });
});
