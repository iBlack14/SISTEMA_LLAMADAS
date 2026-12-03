import test from "node:test";
import assert from "node:assert/strict";
import { mergeImportedContactBatches } from "../../services/contacts/import-contact-book.js";

test("imports only nine-digit callable phones and reports invalid numbers", () => {
  const { book, batches } = mergeImportedContactBatches(null, [{
    list: "Abogados",
    contacts: [
      { name: "Móvil", phone: "999888777" },
      { name: "Móvil con prefijo Perú", phone: "+51 999 888 776" },
      { name: "Fijo no llamable", phone: "01444555" },
      { name: "Longitud no válida", phone: "1234567890" }
    ]
  }]);

  assert.equal(batches[0].added, 2);
  assert.equal(batches[0].skippedInvalid, 2);
  assert.deepEqual(book.contacts.map(contact => contact.phone), ["999888777", "999888776"]);
});

test("an import containing only invalid phone lengths adds no contacts", () => {
  const { book, batches } = mergeImportedContactBatches(null, [{
    list: "Abogados",
    contacts: [{ name: "Fijo", phone: "01444555" }]
  }]);

  assert.equal(book.contacts.length, 0);
  assert.equal(batches[0].added, 0);
  assert.equal(batches[0].skippedInvalid, 1);
});
