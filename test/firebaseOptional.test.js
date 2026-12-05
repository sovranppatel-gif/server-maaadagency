import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const probe = `
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import { User } from "./src/models/User.js";
import { signAccessToken } from "./src/utils/jwt.js";
import { getFirebaseAuth, getFirebaseMessaging, getFirebaseStatus, getFirestoreDb } from "./src/config/firebase.js";

const status = getFirebaseStatus();
const expectedCredentials = process.env.FIREBASE_EXPECT_CREDENTIALS === "true";
assert.equal(status.adminConfigured, expectedCredentials);
assert.equal(status.configured, expectedCredentials);
assert.equal(status.enabled, false);
assert.equal(status.fcmEnabled, false);
assert.equal(status.chatEnabled, false);
assert.equal(status.initialized, false);
assert.equal(await getFirebaseAuth(), null);
assert.equal(await getFirebaseMessaging(), null);
assert.equal(await getFirestoreDb(), null);
assert.equal(getFirebaseStatus().initialized, false);

const handler = (await import("./api/index.js")).default;
Object.defineProperty(mongoose.connection, "readyState", {
  configurable: true,
  get: () => 1,
});
const master = {
  _id: "firebase-optional-master",
  name: "Smoke Master",
  email: "master@firebase-optional.test",
  role: "MASTER_ADMIN",
  isActive: true,
  tokenVersion: 0,
  passwordHash: "smoke-test-hash",
  avatarColor: "blue",
  verifyPassword: async () => true,
  save: async function () { return this; },
};
const employee = {
  _id: "firebase-optional-employee",
  name: "Smoke Employee",
  email: "employee@firebase-optional.test",
  role: "EMPLOYEE",
  employee: { _id: "firebase-optional-profile", isActive: true },
  isActive: true,
  tokenVersion: 0,
  passwordHash: "smoke-test-hash",
  avatarColor: "green",
  verifyPassword: async () => true,
  save: async function () { return this; },
};
const accounts = new Map([[master.email, master], [employee.email, employee]]);
const queryFor = (value) => {
  const query = {
    select() { return query; },
    populate() { return query; },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
  return query;
};
User.findOne = ({ email }) => queryFor(accounts.get(email) || null);
User.findById = () => queryFor(master);
const server = http.createServer(handler);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const root = await fetch(baseUrl + "/");
  assert.equal(root.status, 200);
  assert.equal((await root.json()).success, true);

  const health = await fetch(baseUrl + "/api/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).mongoReady, true);

  for (const account of [master, employee]) {
    const login = await fetch(baseUrl + "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal": account.role === "EMPLOYEE" ? "employee" : "admin" },
      body: JSON.stringify({ email: account.email, password: "smoke-test-password" }),
    });
    assert.equal(login.status, 200);
    assert.equal((await login.json()).data.user.role, account.role);
  }

  const firebaseToken = await fetch(baseUrl + "/api/auth/firebase-token", {
    method: "POST",
    headers: { Authorization: "Bearer " + signAccessToken(master) },
  });
  assert.equal(firebaseToken.status, 503);
  assert.equal((await firebaseToken.json()).error.message, "Firebase authentication is unavailable");
} finally {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
`;

function runFirebaseDisabledProbe(flagOverrides = {}) {
  const env = { ...process.env };
  for (const name of [
    "FIREBASE_PROJECT_ID",
    "FIREBASE_CLIENT_EMAIL",
    "FIREBASE_PRIVATE_KEY",
    "FIREBASE_FCM_ENABLED",
    "FCM_NOTIFICATIONS_ENABLED",
    "FIREBASE_CHAT_ENABLED",
  ]) {
    delete env[name];
  }
  Object.assign(env, {
    NODE_ENV: "production",
    MONGO_URI: "mongodb://127.0.0.1:1/firebase_optional_smoke",
    JWT_ACCESS_SECRET: "production-smoke-access-secret-value-0123456789",
    JWT_REFRESH_SECRET: "production-smoke-refresh-secret-value-9876543210",
    ...flagOverrides,
  });

  const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    cwd: serverRoot,
    env,
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 2 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test("production Vercel handler starts with Firebase credentials and flags absent", () => {
  runFirebaseDisabledProbe();
});

test("production Vercel handler starts with Firebase credentials absent and all flags false", () => {
  runFirebaseDisabledProbe({
    FIREBASE_FCM_ENABLED: "false",
    FCM_NOTIFICATIONS_ENABLED: "false",
    FIREBASE_CHAT_ENABLED: "false",
  });
});

test("valid-looking Firebase credentials do not load the SDK while all features are disabled", () => {
  runFirebaseDisabledProbe({
    FIREBASE_EXPECT_CREDENTIALS: "true",
    FIREBASE_PROJECT_ID: "firebase-optional-test",
    FIREBASE_CLIENT_EMAIL: "unused@firebase-optional.test",
    FIREBASE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nZHVtbXkta2V5\\n-----END PRIVATE KEY-----",
    FIREBASE_FCM_ENABLED: "false",
    FCM_NOTIFICATIONS_ENABLED: "false",
    FIREBASE_CHAT_ENABLED: "false",
  });
});
