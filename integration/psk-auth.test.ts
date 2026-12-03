import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  CLI_ENTRY,
  Session,
  createTestContext,
  destroyTestContext,
  extractTokenUrl,
  tokenWithSession,
  track,
  getPort,
  type TestContext,
} from "./helpers/index.ts";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Self-hosted NKpsk2: explicit overrides, URL-carried PSKs, legacy URL
 * rejection, and mismatched keys exercise the real daemon and client.
 *
 * Each case spawns a real self-hosted relay + a real connect client,
 * with --psk-file pointing at temp files. The `psk-gen` subcommand is
 * exercised once at the top to produce a PSK in the documented format.
 */

let ctx: TestContext;
let originalSessionDir: string | undefined;

beforeEach(() => {
  ctx = createTestContext();
  originalSessionDir = process.env.PTY_SESSION_DIR;
  process.env.PTY_SESSION_DIR = ctx.stateDir;
});

afterEach(async () => {
  await destroyTestContext(ctx);
  if (originalSessionDir !== undefined) {
    process.env.PTY_SESSION_DIR = originalSessionDir;
  } else {
    delete process.env.PTY_SESSION_DIR;
  }
});

function writePskFile(name: string, contents: string): string {
  const p = path.join(ctx.stateDir, name);
  fs.writeFileSync(p, contents, { mode: 0o600 });
  return p;
}

function generatePskViaCli(): string {
  // Exercise the actual subcommand so a regression in its plumbing
  // surfaces here, not just in the unit test.
  const result = spawnSync(
    "node",
    [CLI_ENTRY, "psk-gen"],
    { encoding: "utf-8" },
  );
  if (result.status !== 0) {
    throw new Error(
      `psk-gen failed: status=${result.status}, stderr=${result.stderr}`,
    );
  }
  const psk = result.stdout.trim();
  if (psk.length !== 43) {
    throw new Error(`Expected 43-char PSK from psk-gen, got ${psk.length}: ${psk}`);
  }
  return psk;
}

describe("PSK auth — server-required, client-supplied (Noise_NKpsk2)", () => {
  it("happy path: matching PSK on both sides → echo round-trip", async () => {
    const port = getPort();
    const psk = generatePskViaCli();
    const pskFile = writePskFile("psk", psk);

    // Start a pty session so the client has something to attach to.
    const ptySession = await Session.server("bash", [], {
      rows: 24,
      cols: 80,
    });
    track(ctx, ptySession);
    await ptySession.attach();
    await ptySession.waitForText("$", 5000);

    const server = track(
      ctx,
      Session.spawn(
        "node",
        [
          CLI_ENTRY,
          "local",
          "start",
          String(port),
          "--config-dir",
          path.join(ctx.stateDir, "relay"),
          "--psk-file",
          pskFile,
          "--auto-approve",
        ],
        { rows: 24, cols: 200, env: { PTY_SESSION_DIR: ctx.stateDir } },
      ),
    );

    // The startup banner confirms the responder is in PSK mode — the
    // assertion catches an upstream regression where --psk-file gets
    // silently dropped through cli.ts → start.ts before the per-client
    // RelayConnection sees it.
    await server.waitForText("PSK authentication enabled", 15000);
    await server.waitForText("Token URL", 15000);
    const serverScreen = server.screenshot();
    const baseToken = extractTokenUrl(serverScreen);
    const token = tokenWithSession(baseToken, ptySession.name);

    const client = track(
      ctx,
      Session.spawn(
        "node",
        [CLI_ENTRY, "connect", token, "--psk-file", pskFile],
        { rows: 24, cols: 80, env: { PTY_SESSION_DIR: ctx.stateDir } },
      ),
    );

    await client.waitForText("$", 15000);
    client.sendKeys("echo psk-handshake-ok\n");
    await client.waitForText("psk-handshake-ok", 5000);
  }, 60000);

  it("URL carries the server PSK; legacy URLs require an upgrade", async () => {
    const port = getPort();
    const psk = generatePskViaCli();
    const pskFile = writePskFile("psk", psk);

    const ptySession = await Session.server("bash", [], {
      rows: 24,
      cols: 80,
    });
    track(ctx, ptySession);
    await ptySession.attach();
    await ptySession.waitForText("$", 5000);

    const server = track(
      ctx,
      Session.spawn(
        "node",
        [
          CLI_ENTRY,
          "local",
          "start",
          String(port),
          "--config-dir",
          path.join(ctx.stateDir, "relay"),
          "--psk-file",
          pskFile,
          "--auto-approve",
        ],
        { rows: 24, cols: 200, env: { PTY_SESSION_DIR: ctx.stateDir } },
      ),
    );

    await server.waitForText("PSK authentication enabled", 15000);
    await server.waitForText("Token URL", 15000);
    const baseToken = extractTokenUrl(server.screenshot());
    const token = tokenWithSession(baseToken, ptySession.name);

    const legacyToken = token.replace(/\?psk=[^&]+/, "");
    const legacyClient = track(
      ctx,
      Session.spawn(
        "node",
        [CLI_ENTRY, "connect", legacyToken],
        { rows: 24, cols: 200, env: { PTY_SESSION_DIR: ctx.stateDir, PTY_RELAY_PSK: "" } },
      ),
    );
    await legacyClient.waitForText("Self-hosted connections require Noise_NKpsk2", 15000);
    await legacyClient.waitForText("fresh token URL", 15000);

    // No CLI PSK is needed: the fragment carries the effective server key.
    const client = track(
      ctx,
      Session.spawn(
        "node",
        [CLI_ENTRY, "connect", token],
        { rows: 24, cols: 80, env: { PTY_SESSION_DIR: ctx.stateDir } },
      ),
    );

    await client.waitForText("$", 15000);
    client.sendKeys("echo url-psk-handshake-ok\n");
    await client.waitForText("url-psk-handshake-ok", 5000);
  }, 60000);

  it("generated server PSK rejects a mismatched client override", async () => {
    const port = getPort();
    const psk = generatePskViaCli();
    const pskFile = writePskFile("psk", psk);

    const ptySession = await Session.server("bash", [], {
      rows: 24,
      cols: 80,
    });
    track(ctx, ptySession);
    await ptySession.attach();
    await ptySession.waitForText("$", 5000);

    // Server WITHOUT --psk-file generates and persists its own PSK.
    const server = track(
      ctx,
      Session.spawn(
        "node",
        [
          CLI_ENTRY,
          "local",
          "start",
          String(port),
          "--config-dir",
          path.join(ctx.stateDir, "relay"),
          "--auto-approve",
        ],
        { rows: 24, cols: 200, env: { PTY_SESSION_DIR: ctx.stateDir } },
      ),
    );

    await server.waitForText("Token URL", 15000);
    const baseToken = extractTokenUrl(server.screenshot());
    const token = tokenWithSession(baseToken, ptySession.name);

    expect(new URL(baseToken).hash).toMatch(/\?psk=[A-Za-z0-9_-]{43}$/);
    // The explicit client override differs from the URL's generated key.
    const client = track(
      ctx,
      Session.spawn(
        "node",
        [CLI_ENTRY, "connect", token, "--psk-file", pskFile],
        { rows: 24, cols: 80, env: { PTY_SESSION_DIR: ctx.stateDir } },
      ),
    );

    // The initiator detects the mismatched PSK while authenticating WELCOME;
    // the responder cannot detect it until it receives encrypted app data.
    await client.waitForText("ciphertext cannot be decrypted", 15000);
  }, 60000);
});
