/**
 * Keep-alive endpoint tests (no database, no network beyond loopback).
 *
 * Locks in the header gate for cron-job.org: missing header → 401,
 * wrong/misconfigured secret → 403, valid `x-uptime-secret-key` → 200.
 */

import type { AddressInfo } from "net";
import type { Server } from "http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { warnIfCronSecretMissing } from "../config/env";

const SECRET = "test-cron-secret-key";
const savedSecret = process.env.CRON_SECRET_KEY;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  process.env.CRON_SECRET_KEY = SECRET;
  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  if (savedSecret === undefined) delete process.env.CRON_SECRET_KEY;
  else process.env.CRON_SECRET_KEY = savedSecret;
});

afterEach(() => {
  process.env.CRON_SECRET_KEY = SECRET;
});

describe("GET /api/health/keepalive", () => {
  it("returns 401 when the secret header is missing", async () => {
    const res = await fetch(`${baseUrl}/api/health/keepalive`);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("error");
  });

  it("returns 403 when the secret is wrong", async () => {
    const res = await fetch(`${baseUrl}/api/health/keepalive`, {
      headers: { "X-Uptime-Secret-Key": "wrong-secret" },
    });
    expect(res.status).toBe(403);
  });

  it("returns 403 (not 500) when the secret length differs", async () => {
    const res = await fetch(`${baseUrl}/api/health/keepalive`, {
      headers: { "X-Uptime-Secret-Key": "short" },
    });
    expect(res.status).toBe(403);
  });

  it("fails closed with 403 when CRON_SECRET_KEY is unset", async () => {
    delete process.env.CRON_SECRET_KEY;
    const res = await fetch(`${baseUrl}/api/health/keepalive`, {
      headers: { "X-Uptime-Secret-Key": SECRET },
    });
    expect(res.status).toBe(403);
  });

  it("fails closed with 403 when CRON_SECRET_KEY is blank", async () => {
    process.env.CRON_SECRET_KEY = "   ";
    const res = await fetch(`${baseUrl}/api/health/keepalive`, {
      headers: { "X-Uptime-Secret-Key": SECRET },
    });
    expect(res.status).toBe(403);
  });

  it("returns 200 and the lightweight payload for a valid secret", async () => {
    const res = await fetch(`${baseUrl}/api/health/keepalive`, {
      headers: { "X-Uptime-Secret-Key": SECRET },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; service: string; timestamp: string };
    expect(body.ok).toBe(true);
    expect(body.service).toBe("meronote-api");
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
  });

  it("logs structured keep-alive hits without the secret value", async () => {
    const spies = [
      vi.spyOn(console, "log").mockImplementation(() => undefined),
      vi.spyOn(console, "error").mockImplementation(() => undefined),
      vi.spyOn(console, "warn").mockImplementation(() => undefined),
    ];
    try {
      const res = await fetch(`${baseUrl}/api/health/keepalive`, {
        headers: { "X-Uptime-Secret-Key": SECRET },
      });
      expect(res.status).toBe(200);
      await res.json();
      await fetch(`${baseUrl}/api/health/keepalive`, {
        headers: { "X-Uptime-Secret-Key": "wrong-secret" },
      });
      await new Promise((resolve) => setImmediate(resolve));

      const logCalls = spies[0].mock.calls.map((call) => String(call[0]));
      const entry = logCalls
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((value) => value?.event === "keepalive");
      expect(entry).toBeDefined();
      expect(entry).toMatchObject({
        event: "keepalive",
        statusCode: 200,
        method: "GET",
        path: "/api/health/keepalive",
      });
      expect(typeof entry?.timestamp).toBe("string");
      expect(typeof entry?.durationMs).toBe("number");
      expect(Number(entry?.durationMs)).toBeGreaterThanOrEqual(0);

      const logged = spies.flatMap((spy) => spy.mock.calls.map((call) => call.join(" "))).join("\n");
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain("wrong-secret");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("is not blocked by CORS/CSRF/auth for server-to-server GETs", async () => {
    const res = await fetch(`${baseUrl}/api/health/keepalive`, {
      headers: {
        "X-Uptime-Secret-Key": SECRET,
        Origin: "https://preview-branch.vercel.app",
      },
    });
    expect(res.status).toBe(200);
  });

  it("keeps the public GET /api/health unchanged", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });
});

describe("warnIfCronSecretMissing", () => {
  it("warns in production when CRON_SECRET_KEY is missing or empty (non-fatal)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const saved = process.env.CRON_SECRET_KEY;
    try {
      delete process.env.CRON_SECRET_KEY;
      expect(() => warnIfCronSecretMissing("production")).not.toThrow();
      process.env.CRON_SECRET_KEY = "";
      expect(() => warnIfCronSecretMissing("production")).not.toThrow();
      process.env.CRON_SECRET_KEY = "   ";
      expect(() => warnIfCronSecretMissing("production")).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(3);
      const message = warn.mock.calls.flat().join(" ");
      expect(message).toContain("CRON_SECRET_KEY");
      expect(message).toContain("403");
    } finally {
      if (saved === undefined) delete process.env.CRON_SECRET_KEY;
      else process.env.CRON_SECRET_KEY = saved;
      warn.mockRestore();
    }
  });

  it("stays silent in development or when CRON_SECRET_KEY is set", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const saved = process.env.CRON_SECRET_KEY;
    try {
      delete process.env.CRON_SECRET_KEY;
      warnIfCronSecretMissing("development");
      warnIfCronSecretMissing("test");
      process.env.CRON_SECRET_KEY = SECRET;
      warnIfCronSecretMissing("production");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env.CRON_SECRET_KEY;
      else process.env.CRON_SECRET_KEY = saved;
      warn.mockRestore();
    }
  });
});
