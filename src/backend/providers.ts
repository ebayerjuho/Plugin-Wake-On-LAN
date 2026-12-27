import { createPrivateKey, createSign } from "node:crypto";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { MEROSS_API_URLS } from "../shared/types.js";
import type { DeviceRow, DeviceStore } from "./devices.js";
import { PowerError } from "./power-error.js";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_SCOPE = "https://www.googleapis.com/auth/compute";
const OUTPUT_LIMIT = 4000;
const MEROSS_SCRIPT = String.raw`
import asyncio, json, os, sys
import logging
from meross_iot.http_api import MerossHttpClient
from meross_iot.manager import MerossManager
from meross_iot.model.credentials import MerossCloudCreds

logging.basicConfig(level=logging.ERROR)
logging.getLogger("meross_iot").setLevel(logging.CRITICAL)

async def main():
    saved = os.environ.get("MEROSS_CLOUD_CREDENTIALS")
    if saved:
        creds = MerossCloudCreds.from_json(saved)
        client = await MerossHttpClient.async_from_cloud_creds(creds)
    else:
        client = await MerossHttpClient.async_from_user_password(
            email=os.environ["MEROSS_EMAIL"],
            password=os.environ["MEROSS_PASSWORD"],
            api_base_url=os.environ["MEROSS_API_URL"],
        )
    manager = MerossManager(http_client=client)
    try:
        await manager.async_init()
        await manager.async_device_discovery()
        wanted = os.environ["MEROSS_DEVICE"].strip().casefold()
        devices = manager.find_devices()
        matches = [d for d in devices if wanted == str(getattr(d, "uuid", "")).casefold() or wanted == str(d.name).strip().casefold()]
        if len(matches) != 1:
            raise RuntimeError("Meross device must match exactly one online device")
        device = matches[0]
        channel = int(os.environ["MEROSS_CHANNEL"])
        await device.async_update()
        action = os.environ["MEROSS_ACTION"]
        if action == "state":
            state = device.is_on(channel=channel)
        else:
            method = device.async_turn_on if action == "on" else device.async_turn_off
            await method(channel=channel)
            state = action == "on"
        print(json.dumps({
            "state": state,
            "cloudCredentials": client.cloud_credentials.to_json(),
        }))
    finally:
        manager.close()

asyncio.run(main())
`;
const MEROSS_API_DEFAULT = MEROSS_API_URLS[0];

export function isMerossApiUrl(value: string): boolean {
  return MEROSS_API_URLS.includes(value as (typeof MEROSS_API_URLS)[number]);
}

interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

function encode(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function appendOutput(previous: string, chunk: string): string {
  return (previous + chunk).slice(-OUTPUT_LIMIT);
}

export function validateServiceAccount(input: string): boolean {
  try {
    const account = JSON.parse(input) as Partial<GoogleServiceAccount>;
    if (
      typeof account.client_email !== "string" ||
      !account.client_email.endsWith(".iam.gserviceaccount.com") ||
      typeof account.private_key !== "string" ||
      (account.token_uri !== undefined &&
        account.token_uri !== GOOGLE_TOKEN_URL)
    ) {
      return false;
    }
    createPrivateKey(account.private_key);
    return account.private_key.startsWith("-----BEGIN PRIVATE KEY-----");
  } catch {
    return false;
  }
}

export interface CloudProviders {
  action: (row: DeviceRow, action: "on" | "off") => Promise<void>;
  state: (row: DeviceRow) => Promise<boolean>;
}

export function createCloudProviders(
  ctx: PluginContext,
  store: DeviceStore,
): CloudProviders {
  async function credentials(row: DeviceRow): Promise<string> {
    const value = row.providerCredentialsSealed
      ? await ctx.secrets.unseal(row.providerCredentialsSealed)
      : null;
    if (!value) throw new PowerError("Cloud credentials are not configured");
    return value;
  }

  async function googleToken(row: DeviceRow): Promise<string> {
    let account: GoogleServiceAccount;
    try {
      account = JSON.parse(await credentials(row)) as GoogleServiceAccount;
    } catch {
      throw new PowerError("The Google service-account key is invalid");
    }
    if (!validateServiceAccount(JSON.stringify(account))) {
      throw new PowerError("The Google service-account key is invalid");
    }
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${encode(
      JSON.stringify({ alg: "RS256", typ: "JWT" }),
    )}.${encode(
      JSON.stringify({
        iss: account.client_email,
        scope: GOOGLE_SCOPE,
        aud: GOOGLE_TOKEN_URL,
        iat: now,
        exp: now + 3600,
      }),
    )}`;
    const signer = createSign("RSA-SHA256");
    signer.update(unsigned);
    const assertion = `${unsigned}.${signer.sign(account.private_key, "base64url")}`;
    const response = await ctx.fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
      timeoutMs: 15_000,
    });
    if (!response.ok) {
      throw new PowerError(`Google authentication failed (${response.status})`);
    }
    const result = (await response.json()) as { access_token?: string };
    if (!result.access_token)
      throw new PowerError("Google returned no access token");
    return result.access_token;
  }

  async function googleState(row: DeviceRow): Promise<boolean> {
    const token = await googleToken(row);
    const url = new URL(
      `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(row.providerProject)}/zones/${encodeURIComponent(row.providerZone)}/instances/${encodeURIComponent(row.providerInstance)}`,
    );
    const response = await ctx.fetch(url.toString(), {
      headers: { authorization: `Bearer ${token}` },
      timeoutMs: 15_000,
    });
    if (!response.ok) {
      throw new PowerError(`Google VM lookup failed (${response.status})`);
    }
    const instance = (await response.json()) as { status?: string };
    if (instance.status === "RUNNING") return true;
    if (
      ["TERMINATED", "SUSPENDED", "STOPPED"].includes(instance.status ?? "")
    ) {
      return false;
    }
    throw new PowerError(
      `Google VM is ${instance.status ?? "in an unknown state"}`,
    );
  }

  async function googleAction(row: DeviceRow, action: "on" | "off") {
    const token = await googleToken(row);
    const path = action === "on" ? "start" : "stop";
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(row.providerProject)}/zones/${encodeURIComponent(row.providerZone)}/instances/${encodeURIComponent(row.providerInstance)}/${path}`;
    const response = await ctx.fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      timeoutMs: 15_000,
    });
    if (!response.ok) {
      throw new PowerError(`Google VM ${path} failed (${response.status})`);
    }
  }

  async function meross(row: DeviceRow, action: "on" | "off" | "state") {
    const secrets = JSON.parse(await credentials(row)) as {
      email?: string;
      password?: string;
      cloudCredentials?: string;
    };
    if (!secrets.email || !secrets.password) {
      throw new PowerError("Meross email and password are required");
    }
    const child = await ctx.process.run("python3", ["-c", MEROSS_SCRIPT], {
      timeoutMs: 45_000,
      env: {
        MEROSS_EMAIL: secrets.email ?? "",
        MEROSS_PASSWORD: secrets.password ?? "",
        MEROSS_CLOUD_CREDENTIALS: secrets.cloudCredentials ?? "",
        MEROSS_DEVICE: row.providerDeviceId,
        MEROSS_CHANNEL: String(row.providerChannel),
        MEROSS_ACTION: action,
        MEROSS_API_URL: row.providerApiUrl || MEROSS_API_DEFAULT,
      },
    });
    let output = "";
    let error = "";
    child.onStdout((chunk) => (output = appendOutput(output, chunk)));
    child.onStderr((chunk) => (error = appendOutput(error, chunk)));
    const { code } = await child.exited;
    if (code !== 0) {
      throw new PowerError(error.trim() || "Meross command failed");
    }
    try {
      const result = JSON.parse(output.trim()) as {
        state?: boolean;
        cloudCredentials?: string;
      };
      if (typeof result.state !== "boolean") throw new Error("Invalid state");
      if (
        result.cloudCredentials &&
        secrets.cloudCredentials !== result.cloudCredentials
      ) {
        await store.save(row.hostId, {
          providerCredentialsSealed: await ctx.secrets.seal(
            JSON.stringify({
              ...secrets,
              cloudCredentials: result.cloudCredentials,
            }),
          ),
        });
      }
      return result.state;
    } catch {
      throw new PowerError("Meross returned an invalid response");
    }
  }

  return {
    async action(row, action) {
      if (row.provider === "gcp") return googleAction(row, action);
      if (row.provider === "meross") {
        await meross(row, action);
        return;
      }
      throw new PowerError("Unsupported cloud provider");
    },
    async state(row) {
      if (row.provider === "gcp") return googleState(row);
      if (row.provider === "meross") return meross(row, "state");
      return false;
    },
  };
}
