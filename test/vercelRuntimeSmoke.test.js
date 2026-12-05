import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import {
  getFirebaseAuth,
  getFirebaseMessaging,
  getFirebaseStatus,
  getFirestoreDb,
} from "../src/config/firebase.js";
import { createFirebaseCustomToken } from "../src/services/firebaseIdentity.service.js";
import handler from "../api/index.js";

test("Vercel Node runtime loads backend and serves health without touching the database", async () => {
  const readyStateDescriptor = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  Object.defineProperty(mongoose.connection, "readyState", {
    configurable: true,
    get: () => 1,
  });

  const server = http.createServer(handler);
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
    const health = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(health, { ok: true, mongoReady: true, readyState: 1 });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (readyStateDescriptor) {
      Object.defineProperty(mongoose.connection, "readyState", readyStateDescriptor);
    }
  }
});

test("Firebase Admin authentication module loads and reports disabled config without credentials", async () => {
  assert.equal(await getFirebaseAuth(), null);
  assert.equal(await getFirebaseMessaging(), null);
  assert.equal(await getFirestoreDb(), null);
  assert.equal(getFirebaseStatus().adminConfigured, false);
  assert.equal(getFirebaseStatus().initialized, false);

  const result = await createFirebaseCustomToken({
    _id: "runtime-smoke-user",
    role: "MASTER_ADMIN",
    isActive: true,
  });
  assert.equal(result.configured, false);
  assert.equal(result.firebaseToken, null);
});

test("Firebase Admin authentication SDK remains loadable on the pinned Node runtime", async () => {
  const { getAuth } = await import("firebase-admin/auth");
  assert.equal(typeof getAuth, "function");
});
