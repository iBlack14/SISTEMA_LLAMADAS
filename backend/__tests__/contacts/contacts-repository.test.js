import {test} from "node:test";
import assert from "node:assert/strict";
import * as Contacts from "../../../frontend/features/contacts/contacts-repository.js";

test("preference objects with the same keys in a different order are not rewritten", async () => {
  globalThis.window = {dispatchEvent() {}};
  let patchCount = 0;
  await Contacts.connectDatabase("stable-preferences-test", async method => {
    if (method === "GET") {
      return {
        revision: 10,
        lists: ["FERRETERIAS"],
        activeList: "FERRETERIAS",
        preferences: {pairingListAssignments: {slotA: "FERRETERIAS", slotB: "AGUAS"}},
        totals: {},
        calledCounts: {},
        reminders: []
      };
    }
    patchCount++;
    return {revision: 11};
  });

  Contacts.setPreference("pairingListAssignments", {
    slotB: "AGUAS",
    slotA: "FERRETERIAS"
  });
  await new Promise(resolve => setTimeout(resolve, 350));

  assert.equal(patchCount, 0);
});
