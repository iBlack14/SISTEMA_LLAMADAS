import { refs } from '../../shared/ui/dom.js';
import * as Contacts from '../contacts/contacts-repository.js';

export function createAssignedLists(state, actions) {
  const esc = value => actions.escHtml(String(value ?? ""));
  let team = "all", category = "pending", page = 1, query = "";
  let request, key, data, timer;
  function bind(container) {
    container.innerHTML = `<section class="calls-contact-workspace" aria-label="Contactos de llamadas">
      <div class="calls-table-heading"><h3>Contactos</h3><span class="calls-table-total"></span></div>
      <div class="calls-team-tabs"></div><div class="calls-table-toolbar"><div class="calls-state-tabs"></div>
      <label>Buscar <input type="search" placeholder="Empresa, teléfono o lista…"></label></div>
      <div class="calls-table-scroll"><table><thead><tr><th>Empresa</th><th>Teléfono</th><th>Lista</th><th>Equipo</th><th>Estado</th><th>Acción</th></tr></thead><tbody></tbody></table></div>
      <div class="calls-table-pagination"><span role="status"></span><div><button data-step="-1">Anterior</button><button data-step="1">Siguiente</button></div></div></section>`;
    container.querySelector('input').oninput = e => {
      query = e.target.value; page = 1;
      request?.abort(); key = null; data = null;
      container.querySelector("tbody").textContent = "Cargando…";
      clearTimeout(timer);
      timer = setTimeout(() => { timer = null; renderAssignedListsPanel(); },300);
    };
    container.addEventListener("click", async e => {
      const btn = e.target.closest("button");
      if (!btn || btn.disabled) return;
      if (btn.dataset.call !== undefined) {
        const contact = data?.items[Number(btn.dataset.call)]?.contact;
        if (!contact) return;
        btn.disabled = true;
        try { await actions.callContactFromAssignedList(contact.id,contact.list,contact); }
        finally { key = null; renderAssignedListsPanel(); }
        return;
      }
      if (btn.dataset.team) { team = btn.dataset.team; page = 1; }
      if (btn.dataset.category) { category = btn.dataset.category; page = 1; }
      if (btn.dataset.step) page += Number(btn.dataset.step);
      renderAssignedListsPanel();
    });
  }
  async function renderAssignedListsPanel() {
    const container = refs.assignedListsPanelEl;
    if (!container || document.getElementById("callsContent")?.hidden || !Contacts.isDatabaseReady() || timer) return;
    if (!container.querySelector("section")) bind(container);
    container.style.display = "block";
    const slots = state.pairingSlotsSnapshot || [];
    const workers = state.latestSessionState?.phoneWorkers || [];
    // The table only needs a refresh when its classification/assignment changes.
    // campaign.updatedAt and worker.callState also change on frequent phone
    // heartbeats, causing needless operations requests that get canceled again.
    const signature = JSON.stringify([Contacts.generation,team,category,page,query,
      state.campaignState?.counts,workers.map(w => [w.id,w.activeContactId]),slots.map(s=>s.deviceId),
      state.latestSessionState?.blockedNumbers?.length]);
    if (signature === key) return;
    key = signature;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const body = container.querySelector("tbody");
    data = null;
    body.innerHTML = '<tr><td colspan="6">Cargando contactos…</td></tr>';
    try {
      const result = await Contacts.readOperations({team,category,q:query,offset:(page-1)*25},controller.signal);
      if (controller.signal.aborted) return;
      data = result;
      actions.renderPairingSlotsOnly?.();
      if (!data.items.length && page > 1) {
        page = Math.max(1,Math.ceil(data.total/25));
        return renderAssignedListsPanel();
      }
      const tab = (field,value,label,selected) => `<button data-${field}="${esc(value)}" aria-pressed="${selected}" class="${selected?"is-active":""}">${esc(label)}</button>`;
      container.querySelector(".calls-team-tabs").innerHTML = tab("team","all","Todos",team==="all") +
        slots.map((s,i)=>s.deviceId ? tab("team",s.deviceId,`Equipo ${i+1}`,s.deviceId===team) : "").join("") +
        tab("team","unassigned","Sin equipo",team==="unassigned");
      const labels = {pending:"Pendientes",active:"En curso",finished:"Finalizados"};
      container.querySelector(".calls-state-tabs").innerHTML = Object.entries(labels).map(([id,name]) =>
        tab("category",id,`${name} · ${data.counts[id]}`,category===id)).join("");
      container.querySelector(".calls-table-total").textContent = `${Object.values(data.counts).reduce((a,b)=>a+b,0)} contactos`;
      body.innerHTML = data.items.map(({contact,team:device,block,manualBlocked},index) => {
        const worker = workers.find(w => w.id===device);
        const i = slots.findIndex(s => s.deviceId===device);
        contact.doNotCall = Boolean(block?.permanent);
        contact.manualBlocked = manualBlocked;
        contact.callBlockedUntil = block?.nextAllowedAt;
        const busy = ["dialing","ringing","in_call"].includes(worker?.callState);
        const disabled = busy || !worker?.connected || manualBlocked || contact.doNotCall || category==="active";
        const label = contact.doNotCall ? "No volver a llamar" : manualBlocked ? "Bloqueado" : category==="active" ? "En curso" : category==="finished" ? "Finalizado" : "Pendiente";
        return `<tr><td>${esc(contact.name)}</td><td>${esc(contact.phone)}</td><td>${esc(contact.list)}</td><td>${i<0?"Sin equipo":`Equipo ${i+1}`}</td>
          <td><span class="calls-row-status" data-state="${category}">${label}</span></td><td><button data-call="${index}" ${disabled?"disabled":""}>${block?"Reintentar":"Llamar"}</button></td></tr>`;
      }).join("") || '<tr><td colspan="6">No hay resultados.</td></tr>';
      container.querySelector(".calls-table-pagination span").textContent = `${data.total} contactos · Página ${page}`;
      container.querySelector('[data-step="-1"]').disabled = page<=1;
      container.querySelector('[data-step="1"]').disabled = page*25>=data.total;
    } catch (error) {
      if (!controller.signal.aborted) { key=null; body.textContent = error.message; }
    }
  }
  return {renderAssignedListsPanel};
}
