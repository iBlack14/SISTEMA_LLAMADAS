import { socket, API_BASE } from '../../shared/realtime/socket.js';
import { refs, setStatus, setBadge, setAckBadge } from '../../shared/ui/dom.js';
import { apiFetch as fetch, currentUser, bindAccountControls } from '../auth/auth-session.js';
import * as Contacts from '../contacts/contacts-repository.js';
import { shortDeviceId } from '../../shared/device-id.js';

/**
 * createPairingController: conserva los contratos y reglas existentes.
 * Dependencias: dashboardActions.escHtml, dashboardActions.getPairingListAssignments, dashboardActions.renderAssignedListsPanel, dashboardState.campaignState, dashboardState.dashboardToken, dashboardState.latestSessionState, dashboardState.pairQrObjectUrls, dashboardState.pairingSlotsSnapshot, dashboardState.sessionCode.
 * Se construye una vez por dashboard.
 */
export function createPairingController(dashboardState, dashboardActions) {
if (!dashboardState.pairQrCache) {
  dashboardState.pairQrCache = new Map();
}

function pairingQrCacheKey(slot) {
  return `${slot.id}:${slot.token || ""}`;
}

/** Los eventos de estado pueden traer el slot sin token: conservamos el último conocido. */
function preserveSlotToken(slot) {
  if (slot.token) return slot;
  const known = (dashboardState.pairingSlotsSnapshot || []).find((item) => item.id === slot.id);
  return known?.token ? { ...slot, token: known.token } : slot;
}

let _pairingRafPending = false;
let _pendingSlotsToRender = null;

function renderPairingSlotsUi(slots) {
  if (!refs.pairingSlotsEl) return;
  _pendingSlotsToRender = slots;
  if (_pairingRafPending || typeof requestAnimationFrame !== "function") {
    if (typeof requestAnimationFrame !== "function") _renderPairingSlotsUiSync(slots);
    return;
  }
  _pairingRafPending = true;
  requestAnimationFrame(() => {
    _pairingRafPending = false;
    if (_pendingSlotsToRender) _renderPairingSlotsUiSync(_pendingSlotsToRender);
  });
}

function _renderPairingSlotsUiSync(slots) {
  if (!refs.pairingSlotsEl) return;
  const focus = document.activeElement;
  const focusedListSlot = refs.pairingSlotsEl.contains(focus) ? focus?.dataset.slotListSelect : null;
  const focusedVoiceSlot = refs.pairingSlotsEl.contains(focus) ? focus?.dataset.slotVoiceSelect : null;
  if (!dashboardState.voiceGreetingsLoaded) void loadVoiceGreetings();
  const openMenus = new Set([...refs.pairingSlotsEl.querySelectorAll('.call-equipment-more[open]')].map(el => el.closest('[data-slot-id]').dataset.slotId));
  refs.pairingSlotsEl.innerHTML = slots.map((slot, index) => renderSingleSlot(slot, index, dashboardState, dashboardActions)).join("")
    || '<div class="campaign-list-empty">Pulsa «Vincular equipo» para crear un QR.</div>';
  dashboardState.pairingSlotsSnapshot = slots;
  for (const card of refs.pairingSlotsEl.querySelectorAll('[data-slot-id]')) {
    if (openMenus.has(card.dataset.slotId)) card.querySelector('.call-equipment-more')?.setAttribute('open', '');
  }
  if (focusedListSlot) {
    [...refs.pairingSlotsEl.querySelectorAll('[data-slot-list-select]')]
      .find(select => select.dataset.slotListSelect === focusedListSlot && !select.disabled)?.focus({ preventScroll: true });
  } else if (focusedVoiceSlot) {
    [...refs.pairingSlotsEl.querySelectorAll('[data-slot-voice-select]')]
      .find(select => select.dataset.slotVoiceSelect === focusedVoiceSlot && !select.disabled)?.focus({ preventScroll: true });
  }
  dashboardActions.renderAssignedListsPanel();
}

const pairingLoads = new Map();

async function updatePairingSlotsFromState(slots) {
  if (!Array.isArray(slots)) return;

  // Sin esto, cada evento de estado cambiaba la clave de cache (id:token -> id:)
  // y volvia a pedir el mismo QR. Si el token si rota, se usa el nuevo normalmente.
  slots = slots.map(preserveSlotToken);

  // Limpiar URLs cacheadas de slots eliminados
  const activeSlotIds = new Set(slots.map(pairingQrCacheKey));
  for (const [cachedSlotId, url] of dashboardState.pairQrCache.entries()) {
    if (!activeSlotIds.has(cachedSlotId)) {
      URL.revokeObjectURL(url);
      dashboardState.pairQrCache.delete(cachedSlotId);
    }
  }

  // Solo consultar QR para slots NO vinculados y que NO estén cacheados
  const unassignedToFetch = slots.filter((slot) => !slot.deviceId && !dashboardState.pairQrCache.has(pairingQrCacheKey(slot)));
  if (unassignedToFetch.length > 0) {
    // Renderizar primero con "Cargando..." y luego de nuevo cuando lleguen los QR
    renderPairingSlotsGranular(slots);
    const results = await fetchQrBatch(dashboardState.sessionCode, unassignedToFetch);
    const hadStaleIds = results.some((r) => r === "not_found");
    if (hadStaleIds) {
      // Los IDs del estado local son stale — recargar datos frescos del servidor
      await loadPairingData(dashboardState.sessionCode);
      return;
    }
    // Re-renderizar con los QR ya disponibles en cache sin perder el snapshot:
    // dejarlo vacío hacia que el diff granular insertara las tarjetas de nuevo.
    renderPairingSlotsGranular(slots);
    return;
  }

  renderPairingSlotsGranular(slots);
}

function renderPairingSlotsOnly() {
  if (Array.isArray(dashboardState.pairingSlotsSnapshot) && dashboardState.pairingSlotsSnapshot.length) {
    renderPairingSlotsUi(dashboardState.pairingSlotsSnapshot);
  }
}

function renderPairingSlotsGranular(newSlots) {
  renderPairingSlotsUi(newSlots);
}

function renderSingleSlot(slot, index, state, actions) {
  const esc = actions.escHtml;
  const worker = (state.latestSessionState?.phoneWorkers || []).find(w => String(w.id) === String(slot.deviceId));
  const assigned = Boolean(slot.deviceId);
  const connected = Boolean(worker?.connected);
  const busy = connected && ["dialing", "ringing", "in_call"].includes(worker?.callState);
  const answered = worker?.callState === "in_call";
  const paused = worker?.paused || state.campaignState?.pausedWorkerIds?.includes(slot.deviceId);
  const assignment = actions.getPairingListAssignments().find(item => item.slot.id === slot.id);
  const list = assignment?.listName || "";
  const localOptions = Contacts.lists.filter(name => Contacts.totals[name] > 0);
  const adminLists = (Array.isArray(state.adminCallableLists) ? state.adminCallableLists : [])
    .filter(item => item.sessionCode !== state.sessionCode);
  const optionEntries = localOptions.map(name => ({ value: name, label: name }));
  for (const item of adminLists) {
    optionEntries.push({
      value: item.key,
      label: `${item.listName} · ${item.username} (${item.pending})`
    });
  }
  if (list && !optionEntries.some(opt => opt.value === list)) {
    optionEntries.push({ value: list, label: list.startsWith("__user__:") ? list.split(":").slice(2).join(":") : list });
  }
  const active = (state.campaignState?.contacts || []).find(c => c.assignedWorkerId === slot.deviceId && ["dialing", "ringing", "in_call"].includes(c.status));
  const remoteMatch = list.startsWith("__user__:") ? adminLists.find(item => item.key === list) : null;
  const pending = remoteMatch
    ? Number(remoteMatch.pending || 0)
    : Contacts.pendingByList === null ? 0 : Number(Contacts.pendingByList[list] || 0);
  const label = !assigned ? "Sin vincular" : !connected ? "Desconectado" : busy ? (answered ? "En llamada" : "Marcando") : paused ? "Detenido" : !list ? "Sin lista" : pending === null ? "Consultando pendientes" : pending ? "Disponible" : "Sin contactos pendientes";
  const tone = !connected ? "offline" : busy ? (answered ? "active" : "dialing") : "ready";
  const voicemailDetected = connected && (active?.technicalResult === "buzon_de_voz" || (!busy && worker?.detectedVoicemail));
  const detectorTone = !connected ? "offline" : voicemailDetected ? "detected" : worker?.detectorState || "unknown";
  const detectorLabel = !connected ? "Sin conexión" : voicemailDetected ? "Buzón de voz detectado"
    : ({ ready: "Detector listo", disabled: "Detector desactivado", preparing: "Preparando detector" })[worker?.detectorState] || "Sin información del detector";
  const qr = state.pairQrCache?.get(pairingQrCacheKey(slot));
  const workerId = esc(slot.deviceId || "");
  const slotId = esc(slot.id);
  const voiceData = state.voiceGreetings || { profiles: [], devices: [] };
  const voiceProfiles = Array.isArray(voiceData.profiles) ? voiceData.profiles : [];
  const voiceDevice = voiceData.devices?.find(d => String(d.deviceId) === String(slot.deviceId));
  const defaultProfile = voiceProfiles.find(p => p.isDefault) || voiceProfiles[0];
  const selectedProfileId = voiceDevice?.profileId ?? defaultProfile?.id ?? "";
  const voiceOptions = voiceProfiles.length
    ? voiceProfiles.map(profile => `<option value="${esc(profile.id)}" ${Number(selectedProfileId) === Number(profile.id) ? "selected" : ""}>${esc(profile.name)}</option>`).join("")
    : `<option value="">Cargando…</option>`;
  return `<article class="pairing-slot-card call-equipment-card ${assigned ? "is-assigned" : ""}" data-slot-id="${slotId}" data-tone="${tone}">
    <div class="call-equipment-heading"><strong>Equipo ${index + 1}${assigned ? ` <small>· ID ${esc(slot.displayId || shortDeviceId(slot.deviceId))}</small>` : ""}</strong><span class="call-connection">${connected ? "Conectado" : assigned ? "Desconectado" : "QR"}</span></div>
    ${assigned ? `<label class="call-equipment-list">Lista<select data-slot-list-select="${slotId}" data-worker-id="${workerId}" data-current-list="${esc(list)}" aria-label="Lista del equipo ${index + 1}" ${busy ? "disabled" : ""}><option value="">Sin lista</option>${optionEntries.map(opt => `<option value="${esc(opt.value)}" ${opt.value === list ? "selected" : ""}>${esc(opt.label)}</option>`).join("")}</select></label>
    <label class="call-equipment-list call-equipment-voice">Perfil de voz<select data-slot-voice-select="${slotId}" data-worker-id="${workerId}" aria-label="Perfil de voz del equipo ${index + 1}" ${voiceProfiles.length ? "" : "disabled"}>${voiceOptions}</select></label>
    <div class="call-equipment-current"><div><strong>${label}</strong><span>${busy ? esc(active?.name || worker.companyName || "Contacto") : list ? (pending > 0 ? `${pending.toLocaleString("es-PE")} contactos sin llamar` : "Sin contactos pendientes") : "Selecciona una lista"}</span><small>${busy ? esc(active?.phone || worker.phoneNumber || "") : esc(slot.deviceName || worker?.name || "")}</small></div>${busy ? `<strong class="call-equipment-duration" data-started-at="${esc(worker.answeredAt || active?.startedAt || "")}">${actions.formatSeconds(worker.answeredAt ? Math.max(0, Math.floor((Date.now() - Date.parse(worker.answeredAt)) / 1000)) : Number(worker.durationSeconds || 0))}</strong>` : ""}</div>
    <div class="call-equipment-actions"><button data-independent-pairing-slot="${slotId}" data-worker-id="${workerId}" ${!connected || !list || busy ? "disabled" : ""}>Iniciar</button><button class="secondary" data-stop-pairing-slot="${slotId}" data-worker-id="${workerId}" ${!connected || paused ? "disabled" : ""}>Detener</button><button class="secondary" data-hangup-pairing-slot="${slotId}" data-worker-id="${workerId}" ${busy ? "" : "disabled"}>Colgar</button></div>
    <div class="call-equipment-detector" data-detector="${esc(detectorTone)}" role="status"><span>Buzón de voz</span><strong>${esc(detectorLabel)}</strong></div>
    <details class="call-equipment-more"><summary>Opciones del equipo</summary><button class="secondary" data-skip-list-slot="${slotId}" data-worker-id="${workerId}" data-current-list="${esc(list)}" ${connected && list ? "" : "disabled"}>Saltar lista</button><button class="secondary" data-disconnect-pairing-slot="${slotId}" data-worker-id="${workerId}" data-worker-name="${esc(slot.deviceName || "Teléfono")}">Desvincular teléfono</button></details>`
    : `<div class="call-equipment-qr">${qr ? `<img src="${qr}" alt="QR para vincular el equipo ${index + 1}">` : "Cargando código QR…"}<p>Escanea este QR desde la APK.</p></div><button class="secondary" data-delete-pairing-slot="${slotId}" data-slot-label="Equipo ${index + 1}">Eliminar QR</button>`}
  </article>`;
}

async function loadPairingData(code) {
  if (pairingLoads.has(code)) return pairingLoads.get(code);
  const pending = loadPairingDataOnce(code).finally(() => pairingLoads.delete(code));
  pairingLoads.set(code, pending);
  return pending;
}

async function fetchQrForSlot(code, slot) {
  const qrResponse = await fetch(
    `${API_BASE}/api/pairing-qr/${code}.svg?slot=${encodeURIComponent(slot.id)}&v=${encodeURIComponent(slot.token || slot.id)}`,
    { headers: { "X-Dashboard-Token": dashboardState.dashboardToken } }
  );
  if (qrResponse.status === 404) return "not_found";
  if (!qrResponse.ok) return "error";
  const url = URL.createObjectURL(await qrResponse.blob());
  dashboardState.pairQrCache.set(pairingQrCacheKey(slot), url);
  dashboardState.pairQrObjectUrls.push(url);
  return "ok";
}

async function fetchQrBatch(code, slots) {
  const results = await Promise.all(
    slots.map(async (slot) => {
      try { return await fetchQrForSlot(code, slot); }
      catch { return "error"; }
    })
  );
  return results;
}

async function loadPairingDataOnce(code) {
  try {
    const res = await fetch(`${API_BASE}/api/pairing/${code}`, {
      headers: { "X-Dashboard-Token": dashboardState.dashboardToken }
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "No se pudo generar la vinculación.");
    const slots = Array.isArray(data.pairingSlots) ? data.pairingSlots : [];
    dashboardState.pairingSlotsSnapshot = slots;

    // Limpiar URLs cacheadas de slots eliminados
    const activeSlotIds = new Set(slots.map(pairingQrCacheKey));
    for (const [cachedSlotId, url] of dashboardState.pairQrCache.entries()) {
      if (!activeSlotIds.has(cachedSlotId)) {
        URL.revokeObjectURL(url);
        dashboardState.pairQrCache.delete(cachedSlotId);
      }
    }

    // Solo consultar QR para slots NO vinculados y que NO estén cacheados
    const unassignedToFetch = slots.filter((slot) => !slot.deviceId && !dashboardState.pairQrCache.has(pairingQrCacheKey(slot)));
    if (unassignedToFetch.length > 0) {
      const results = await fetchQrBatch(code, unassignedToFetch);
      const hadStaleIds = results.some((r) => r === "not_found");
      if (hadStaleIds) {
        // Los IDs del servidor cambiaron — recargar desde cero con los IDs frescos
        return loadPairingDataOnce(code);
      }
    }

    renderPairingSlotsGranular(slots);
  } catch (error) {
    if (refs.pairingSlotsEl) refs.pairingSlotsEl.innerHTML = `<div class="campaign-list-empty">${dashboardActions.escHtml(error.message || "No se pudieron cargar los códigos QR.")}</div>`;
  }
}

async function createPairingQr() {
  if (!dashboardState.sessionCode || !dashboardState.dashboardToken) return;
  if (refs.addPairingQrBtn) refs.addPairingQrBtn.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/api/session/${encodeURIComponent(dashboardState.sessionCode)}/pairing-slots`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Dashboard-Token": dashboardState.dashboardToken },
      body: "{}"
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || "No se pudo crear el QR.");
    await loadPairingData(dashboardState.sessionCode);
    setStatus("Nuevo código QR creado.", true);
  } catch (error) {
    setStatus(error.message || "No se pudo crear el QR.", true);
  } finally {
    if (refs.addPairingQrBtn) refs.addPairingQrBtn.disabled = false;
  }
}

async function deletePairingQr(slotId) {
  if (!dashboardState.sessionCode || !dashboardState.dashboardToken || !slotId) return;
  try {
    const res = await fetch(`${API_BASE}/api/session/${encodeURIComponent(dashboardState.sessionCode)}/pairing-slots/${encodeURIComponent(slotId)}`, {
      method: "DELETE",
      headers: { "X-Dashboard-Token": dashboardState.dashboardToken }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      // Si el slot no se encuentra (IDs desincronizados), refresca la lista
      // desde el servidor para corregir el estado stale del frontend.
      if (res.status === 404) {
        await loadPairingData(dashboardState.sessionCode);
        throw new Error("El código QR ya no existe en el servidor. La lista fue actualizada.");
      }
      throw new Error(data.error || "No se pudo eliminar el QR.");
    }
    await loadPairingData(dashboardState.sessionCode);
    setStatus("Código QR eliminado.", true);
  } catch (error) {
    setStatus(error.message || "No se pudo eliminar el QR.", true);
  }
}
let voiceLoadPromise = null;
async function loadVoiceGreetings(force = false) {
  if (!force && dashboardState.voiceGreetingsLoaded) return dashboardState.voiceGreetings;
  if (voiceLoadPromise && !force) return voiceLoadPromise;
  voiceLoadPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/api/voice-greetings`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        dashboardState.voiceGreetings = {
          profiles: Array.isArray(data.profiles) ? data.profiles : [],
          devices: Array.isArray(data.devices) ? data.devices : []
        };
        dashboardState.voiceGreetingsLoaded = true;
        renderPairingSlotsOnly();
      }
    } catch {
      // Ignorar error transitorio; se reintentará en la siguiente carga.
    } finally {
      voiceLoadPromise = null;
    }
    return dashboardState.voiceGreetings;
  })();
  return voiceLoadPromise;
}

async function assignWorkerVoiceProfile(deviceId, profileIdValue, selectEl) {
  const profileId = Number(profileIdValue);
  if (!deviceId || !Number.isInteger(profileId) || profileId <= 0) return;
  if (selectEl) selectEl.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/api/voice-greetings/assignments/${encodeURIComponent(deviceId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profileId })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || "No se pudo asignar el perfil de voz.");
    }
    const current = dashboardState.voiceGreetings || { profiles: [], devices: [] };
    const nextDevices = [...current.devices];
    const idx = nextDevices.findIndex(d => String(d.deviceId) === String(deviceId));
    if (idx >= 0) nextDevices[idx] = { ...nextDevices[idx], profileId };
    else nextDevices.push({ deviceId, profileId });
    dashboardState.voiceGreetings = { ...current, devices: nextDevices };
    dashboardState.voiceGreetingsLoaded = true;
    const profileName = current.profiles.find(p => Number(p.id) === profileId)?.name || "Perfil";
    setStatus(`Perfil de voz "${profileName}" asignado al equipo.`, true);
  } catch (error) {
    setStatus(error.message || "No se pudo asignar el perfil de voz.", false);
  } finally {
    if (selectEl) selectEl.disabled = false;
    renderPairingSlotsOnly();
  }
}

if (typeof window?.addEventListener === "function") {
  window.addEventListener("voice-greetings-updated", (event) => {
    const detail = event?.detail;
    if (detail && Array.isArray(detail.profiles)) {
      dashboardState.voiceGreetings = {
        profiles: detail.profiles,
        devices: Array.isArray(detail.devices) ? detail.devices : []
      };
      dashboardState.voiceGreetingsLoaded = true;
      renderPairingSlotsOnly();
    }
  });
}

return { loadPairingData, loadVoiceGreetings, assignWorkerVoiceProfile, createPairingQr, deletePairingQr, renderPairingSlotsOnly, updatePairingSlotsFromState, renderPairingSlotsGranular };
}
