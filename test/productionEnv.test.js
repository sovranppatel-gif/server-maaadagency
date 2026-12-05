import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

function loadProductionEnv(accessSecret, refreshSecret) {
  const env = { ...process.env, NODE_ENV: "production" };
  if (accessSecret === undefined) delete env.JWT_ACCESS_SECRET;
  else env.JWT_ACCESS_SECRET = accessSecret;
  if (refreshSecret === undefined) delete env.JWT_REFRESH_SECRET;
  else env.JWT_REFRESH_SECRET = refreshSecret;
  return spawnSync(process.execPath, ["--input-type=module", "-e", "import('./src/config/env.js')"], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
  });
}

test("production environment rejects missing, placeholder, weak, or reused JWT secrets", () => {
  assert.notEqual(loadProductionEnv(undefined, "r".repeat(32)).status, 0);
  assert.notEqual(loadProductionEnv("<unique-random-access-secret-at-least-32-characters>", "r".repeat(32)).status, 0);
  assert.notEqual(loadProductionEnv("a".repeat(31), "r".repeat(32)).status, 0);
  assert.notEqual(loadProductionEnv("s".repeat(32), "s".repeat(32)).status, 0);
});

test("production environment accepts distinct random JWT secrets of sufficient length", () => {
  assert.equal(loadProductionEnv("a".repeat(32), "b".repeat(32)).status, 0);
});
