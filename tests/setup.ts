import fs from "fs";
import os from "os";
import path from "path";
import mongoose from "mongoose";
import { beforeAll, afterAll, beforeEach, vi } from "vitest";

/** Every test gets a stubbed global fetch so nothing reaches MTN. Payment tests script its responses. */
export const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

// Uploads made by tests go to a folder of their own, removed afterwards.
const uploads = fs.mkdtempSync(path.join(os.tmpdir(), "tikeventz-uploads-"));
process.env.UPLOAD_DIR = uploads;
const privateFiles = fs.mkdtempSync(path.join(os.tmpdir(), "tikeventz-private-"));
process.env.PRIVATE_DIR = privateFiles;
process.env.JWT_SECRET = "test-secret";
// Off by default on a server; the payment tests need it on.
process.env.ONLINE_PAYMENTS = "on";
process.env.TICKETS_WEB_URL = "http://web.test";
process.env.TICKETS_BCKEND_URL = "http://api.test";
process.env.MOMO_BASE_URL = "http://momo.test";
process.env.MOMO_SUBSCRIPTION_KEY = "test-sub-key";
process.env.MOMO_ENVIRONMENT = "sandbox";
process.env.MOMO_API_USER = "test-api-user";
process.env.MOMO_BASIC_AUTH = "dGVzdDp0ZXN0";

const TEST_DB =
  process.env.TICKETS_TEST_DB || "mongodb://localhost:27017/tickets_test";

beforeAll(async () => {
  await mongoose.connect(TEST_DB);
  // Unique and lookup indexes build asynchronously; wait so the first test cannot race them.
  await import("../models/users");
  await import("../models/events");
  await import("../models/tickets");
  await import("../models/payments");
  await import("../models/badges");
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
});

beforeEach(async () => {
  fetchMock.mockReset();
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
});

afterAll(async () => {
  await mongoose.connection.db!.dropDatabase();
  await mongoose.disconnect();
  fs.rmSync(uploads, { recursive: true, force: true });
  fs.rmSync(privateFiles, { recursive: true, force: true });
});
