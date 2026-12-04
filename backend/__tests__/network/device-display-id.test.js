import assert from "node:assert/strict";
import { test } from "node:test";
import { NetworkMonitor } from "../../services/network/network-monitor.js";
import { shortDeviceId } from "../../../frontend/shared/device-id.js";

function fixture() {
  const workers = [
    { id: "phone-1", socketId: "socket-1", connected: true },
    { id: "phone-2", socketId: "socket-2", connected: true }
  ];
  const session = {
    pairingSlots: workers.map((worker, index) => ({
      id: `slot-${index + 1}`,
      deviceId: worker.id,
      deviceName: `Phone ${index + 1}`,
      linkedAt: "2026-12-03T00:00:00Z"
    })),
    phoneWorkers: workers
  };
  const sessions = new Map([["SESSION", session]]);
  const duplicates = new Set();
  const queries = [];
  const pool = {
    query: async (sql, parameters) => {
      queries.push({ sql, parameters });
      if (/SELECT device_id FROM admin_network_devices WHERE display_id/.test(sql)) {
        return [duplicates.has(parameters[0]) ? [{ device_id: "phone-2" }] : []];
      }
      return [[]];
    }
  };
  const monitor = new NetworkMonitor({
    pool,
    persistence: { getCallAttemptsForSessions: async () => new Map([["SESSION", []]]) },
    getSessions: () => sessions,
    isSocketConnected: socketId => workers.some(worker => worker.socketId === socketId && worker.connected),
    broadcast: () => {},
    now: () => Date.parse("2026-12-03T12:00:00Z")
  });
  monitor.registry = [
    { position: 1, device_id: "phone-1", session_code: "SESSION", name: "Phone 1", display_id: null, last_activity_at: null },
    { position: 2, device_id: "phone-2", session_code: "SESSION", name: "Phone 2", display_id: null, last_activity_at: null }
  ];
  return { monitor, duplicates, queries };
}

test("team assignments persist and appear in the network snapshot", async () => {
  const { monitor, queries } = fixture();
  const snapshot = await monitor.setDisplayId("phone-1", "1");
  assert.equal(snapshot.equipment[0].displayId, "1");
  assert.equal(snapshot.equipment[1].displayId, null);
  assert.equal(monitor.displayIdFor("phone-1"), "1");
  assert.ok(queries.some(entry => /UPDATE admin_network_devices SET display_id/.test(entry.sql)));
});

test("team names are unique and valid", async () => {
  const { monitor, duplicates } = fixture();
  duplicates.add("1");
  await assert.rejects(monitor.setDisplayId("phone-1", "1"), error => error.status === 409);
  duplicates.clear();
  duplicates.add("equipo 2");
  await assert.rejects(monitor.setDisplayId("phone-1", "equipo 2"), error => error.status === 400);
  duplicates.clear();
  await assert.rejects(monitor.setDisplayId("phone-1", "Equipo @1"), error => error.status === 400);
  await assert.rejects(monitor.setDisplayId("phone-1", "Equipo @1"), error => error.status === 400);
  assert.equal((await monitor.setDisplayId("phone-1", "42")).equipment[0].displayId, "42");
  duplicates.add("2");
  await assert.rejects(monitor.setDisplayId("phone-1", "2"), error => error.status === 409);
  duplicates.clear();
  assert.equal((await monitor.setDisplayId("phone-1", "2")).equipment[0].displayId, "2");
  await assert.rejects(monitor.setDisplayId("missing", "2"), error => error.status === 404);
});

test("clearing a manual device id keeps the Android identity", async () => {
  const { monitor } = fixture();
  await monitor.setDisplayId("phone-1", "1");
  const snapshot = await monitor.setDisplayId("phone-1", "");
  assert.equal(snapshot.equipment[0].displayId, null);
  assert.equal(snapshot.equipment[0].deviceId, "phone-1");
  assert.equal(monitor.displayIdFor("phone-1"), "");
});

test("admin Android ID display uses the same numeric short id as Network Core", () => {
  const deviceId = "android-device-identity";
  assert.equal(shortDeviceId(deviceId), "79958");
});
