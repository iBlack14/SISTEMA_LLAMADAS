import { normalizeBook, phoneKey } from "../campaigns/contact-book.js";

export function editBook(previous, input) {
  const book = structuredClone({...normalizeBook({contacts:[]}),...previous});
  const invalid = message => { throw Object.assign(new Error(message), {status:400}); };
  const {action, id, list, key} = input;
  if (action === "preference") {
    if (typeof key !== "string" || !key || Object.hasOwn(Object.prototype,key)) invalid("Preferencia inválida.");
    book.preferences[key] = input.value;
  } else if (action === "recordDial" || action === "recordDuration") {
    if (!book.contacts.some(c => c.id === id)) invalid("Contacto inexistente.");
    const map = action === "recordDial" ? book.calledCounts : book.callDurations;
    const increment = action === "recordDial" ? 1 : input.seconds;
    if (!Number.isSafeInteger(increment) || increment < 0) invalid("Duración inválida.");
    map[id] = Number(map[id] || 0) + increment;
  } else if (action === "dismiss") {
    if (!book.contacts.some(c => c.id === id)) invalid("Contacto inexistente.");
    book.dismissedReminderIds[id] = true;
  } else if (action === "selectList") {
    if (!book.lists.includes(list)) invalid("Lista inexistente.");
    book.activeList = list;
  } else if (action === "delete" || action === "deleteList") {
    if (action === "delete" && !book.contacts.some(c => c.id === id)) invalid("Contacto inexistente.");
    if (action === "deleteList") {
      if (list === "Principal" || !book.lists.includes(list)) invalid("Lista inválida.");
      book.lists = book.lists.filter(name => name !== list);
      if (book.activeList === list) book.activeList = "Principal";
    }
    book.contacts = book.contacts.filter(c => {
      if (action === "delete" ? c.id !== id : c.list !== list) return true;
      for (const map of [book.calledCounts, book.contactRowStatus, book.callDurations, book.dismissedReminderIds]) delete map[c.id];
      return false;
    });
  } else if (action === "add" || action === "edit") {
    const index = book.contacts.findIndex(c => c.id === id);
    if ((action === "edit") !== (index >= 0)) invalid("Identificador de contacto inválido.");
    const item = {...book.contacts[index], ...input.contact, id};
    if (action === "edit" && item.company === book.contacts[index].name && input.contact?.name) item.company = item.name;
    if (typeof id !== "string" || !id || id.length > 191 || !book.lists.includes(item.list)) invalid("Contacto inválido.");
    const [contact] = normalizeBook({contacts:[item]}).contacts;
    if (!contact || book.contacts.some(c => c.id !== id && c.list === item.list && phoneKey(c.phone) === contact.phone)) invalid("Teléfono inválido o duplicado.");
    if (action === "edit") book.contacts[index] = contact;
    else {
      if (book.contacts.length >= 100000) invalid("Base de contactos completa.");
      book.contacts.unshift(contact);
    }
  } else invalid("Operación inválida.");
  return book;
}
