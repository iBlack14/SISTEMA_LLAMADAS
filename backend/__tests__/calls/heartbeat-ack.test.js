import test from "node:test";
import assert from "node:assert/strict";
import { registerUtilityEvents } from "../../sockets/utility-events.js";

test("app heartbeat ACK is sent when the event includes a payload", () => {
  const handlers = new Map();
  const socket = {
    data: {},
    on: (event, handler) => handlers.set(event, handler)
  };

  registerUtilityEvents({ sessions: new Map() }, {}, socket);

  let response;
  handlers.get("app:heartbeat_ping")({ t: 123 }, value => { response = value; });

  assert.equal(response?.ok, true);
  assert.equal(typeof response?.t, "number");
});
