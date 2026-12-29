/**
 * Registration route surface tests (isolated in-memory MongoDB).
 *
 * Locks the Phase 2 contract that the legacy immediate-registration endpoint
 * no longer exists: POST /api/auth/register must never create a User,
 * pending record, or session. The OTP endpoints remain mounted.
 */

import type { Server } from "node:http";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { PendingRegistration } from "../../models/pendingRegistration.model";
import { User } from "../../models/user.model";

let mongo: MongoMemoryServer;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await User.ensureIndexes();
  await PendingRegistration.ensureIndexes();

  server = createApp().listen(0);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP port.");
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60000);

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await User.deleteMany({});
  await PendingRegistration.deleteMany({});
});

describe("registration routes", () => {
  it("does not expose the legacy immediate-registration endpoint", async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Manual",
        email: "legacy@example.com",
        password: "Correct-horse-8@",
        confirmPassword: "Correct-horse-8@",
      }),
    });

    expect(res.status).toBe(404);
    expect(await User.countDocuments({})).toBe(0);
    expect(await PendingRegistration.countDocuments({})).toBe(0);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("keeps the OTP-gated initiate endpoint mounted and validating", async () => {
    const res = await fetch(`${baseUrl}/api/auth/register/initiate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "", email: "not-an-email", password: "x", confirmPassword: "y" }),
    });

    expect(res.status).toBe(400);
    expect(await User.countDocuments({})).toBe(0);
    expect(await PendingRegistration.countDocuments({})).toBe(0);
  });
});
