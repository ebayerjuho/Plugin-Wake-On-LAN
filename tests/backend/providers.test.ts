import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createFakeContext } from "@termix-ssh/plugin-sdk/testing";
import type { PluginProcessHandle } from "@termix-ssh/plugin-sdk/backend";
import {
  createCloudProviders,
  isMerossApiUrl,
  validateServiceAccount,
} from "../../src/backend/providers.js";
import { defaultRow, type DeviceStore } from "../../src/backend/devices.js";
import { MEROSS_API_URLS } from "../../src/shared/types.js";

describe("cloud provider configuration", () => {
  it("accepts valid Google service-account keys and rejects unsafe token URLs", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const account = {
      client_email: "power@project.iam.gserviceaccount.com",
      private_key: privateKey
        .export({ type: "pkcs8", format: "pem" })
        .toString(),
      token_uri: "https://oauth2.googleapis.com/token",
    };
    expect(validateServiceAccount(JSON.stringify(account))).toBe(true);
    expect(
      validateServiceAccount(
        JSON.stringify({ ...account, token_uri: "http://127.0.0.1/" }),
      ),
    ).toBe(false);
    expect(validateServiceAccount("{")).toBe(false);
  });

  it("only allows known Meross HTTPS region endpoints", () => {
    expect(isMerossApiUrl(MEROSS_API_URLS[0])).toBe(true);
    expect(isMerossApiUrl("https://127.0.0.1")).toBe(false);
    expect(isMerossApiUrl("http://iotx-eu.meross.com")).toBe(false);
  });

  it("keeps Meross credentials out of process arguments and seals refreshed tokens", async () => {
    const { ctx } = createFakeContext();
    const row = {
      ...defaultRow(5),
      provider: "meross",
      providerDeviceId: "Kitchen plug",
      providerCredentialsSealed: await ctx.secrets.seal(
        JSON.stringify({ email: "home@example.com", password: "not-an-arg" }),
      ),
    };
    const store = { save: vi.fn(async () => {}) } as unknown as DeviceStore;
    const output = JSON.stringify({
      state: true,
      cloudCredentials: "reusable-cloud-token",
    });
    const run = vi.spyOn(ctx.process, "run").mockResolvedValue({
      pid: 42,
      onStdout: (listener) => listener(output),
      onStderr: vi.fn(),
      exited: Promise.resolve({ code: 0, signal: null }),
      kill: vi.fn(),
    } as PluginProcessHandle);
    const providers = createCloudProviders(ctx, store);

    await providers.action(row, "on");

    const [program, args, options] = run.mock.calls[0]!;
    expect(program).toBe("python3");
    expect(args).not.toContain("not-an-arg");
    expect(options?.env).toMatchObject({
      MEROSS_EMAIL: "home@example.com",
      MEROSS_PASSWORD: "not-an-arg",
      MEROSS_DEVICE: "Kitchen plug",
    });
    expect(store.save).toHaveBeenCalledWith(
      5,
      expect.objectContaining({
        providerCredentialsSealed: expect.any(String),
      }),
    );
  });
});
