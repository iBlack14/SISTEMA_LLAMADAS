import assert from "node:assert/strict";
import { test } from "node:test";
import { createRuntimeLifecycle } from "../../lifecycle/runtime-lifecycle.js";
import { SessionPersistence } from "../../shared/persistence.js";

function createStartup(failures) {
  let connectionAttempts = 0;
  const reachedLock = new Error("Arranque llegó al bloqueo exclusivo");
  const persistence = new SessionPersistence(undefined, {
    env: { DB_HOST: "mysql", DB_USER: "test", DB_NAME: "test" },
    poolFactory: () => ({
      async query(sql) {
        if (sql === "SELECT 1") {
          const code = failures[connectionAttempts++];
          if (code) throw Object.assign(new Error(code), { code });
        }
        return [[]];
      },
      async getConnection() { throw reachedLock; }
    })
  });
  const { bootstrap } = createRuntimeLifecycle({ instancePort: 0, persistence }, {});
  return { bootstrap, reachedLock, connectionAttempts: () => connectionAttempts };
}

test("el arranque continúa cuando se recupera el DNS de MySQL", async () => {
  const startup = createStartup(["ENOTFOUND"]);
  await assert.rejects(startup.bootstrap(), error => error === startup.reachedLock);
  assert.equal(startup.connectionAttempts(), 2);
});

test("el arranque informa credenciales rechazadas sin reintentar", async () => {
  const startup = createStartup(["ER_ACCESS_DENIED_ERROR"]);
  await assert.rejects(startup.bootstrap(), /ER_ACCESS_DENIED_ERROR/);
  assert.equal(startup.connectionAttempts(), 1);
});
