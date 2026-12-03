import { socket, API_BASE } from '../shared/realtime/socket.js';
import { refs, setStatus, setBadge, setAckBadge } from '../shared/ui/dom.js';
import * as Contacts from '../features/contacts/contacts-repository.js';
import * as WhatsApp from '../features/messaging/whatsapp.js';
import { openQuoteModal } from '../features/reservations/reservations-controller.js';
import { playSystemSound } from '../shared/ui/sounds.js';

/**
 * bindDashboardEvents: conserva los contratos y reglas existentes.
 * Dependencias: dashboardActions.applyState, dashboardActions.dialManual, dashboardActions.fetchCampaignState, dashboardActions.loadPairingData, dashboardActions.renderBlockedNumbers, dashboardActions.renderCampaignPanel, dashboardActions.renderContacts, dashboardActions.renderMessageContacts, dashboardActions.renderReminderFloat, dashboardActions.renderShiftManagement, dashboardActions.renderTabs, dashboardActions.renderWorkersPanel, dashboardActions.requestAutomaticSession, dashboardActions.requestConfirmation, dashboardActions.saveSessionCode, dashboardActions.setBlockedNumbersFeedback, dashboardActions.startCampaignRun, dashboardActions.syncCampaignResultsToContacts, dashboardActions.syncTurnPendingContacts, dashboardActions.updateSessionUi, dashboardState.DASHBOARD_SESSION_KEY, dashboardState.DASHBOARD_TOKEN_PREFIX, dashboardState.autoSessionRequested, dashboardState.callCtx, dashboardState.campaignState, dashboardState.currentPhoneLinked, dashboardState.dashboardToken, dashboardState.latestSessionState, dashboardState.normalCampaignResumeRequested, dashboardState.pairingStateSignature, dashboardState.pendingCommandTimeouts, dashboardState.pendingRecoveryRunning, dashboardState.sessionCode.
 * Se construye una vez por dashboard.
 */
export function bindDashboardEvents(dashboardState, dashboardActions) {
let previousBlockedSignature = "";
let previousContactSignature = "";
let previousShiftSignature = "";
const previousWorkerCallStates = new Map();
const dirtyViews = new Set();
const isViewVisible = (id) => {
  const el = typeof document !== "undefined" ? document.getElementById(id) : null;
  return Boolean(el && !el.hidden);
};

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("panel:view", ({ detail: view }) => {
    if (!dirtyViews.has(view)) return;
    dirtyViews.delete(view);
    if (view === "calls") {
      dashboardActions.renderAssignedListsPanel?.();
      dashboardActions.renderShiftManagement?.();
      dashboardActions.renderPairingSlotsOnly?.();
    } else if (view === "contacts") {
      dashboardActions.renderTabs?.();
      dashboardActions.renderContacts?.();
    } else if (view === "blocked") {
      dashboardActions.renderBlockedNumbers?.();
    }
  });
}

window.addEventListener("contact-book:loaded", () => {
  WhatsApp.loadWhatsAppPresetMessages();
  if (isViewVisible("contactsContent")) {
    dashboardActions.renderTabs();
    dashboardActions.renderContacts();
  } else {
    dirtyViews.add("contacts");
  }
  dashboardActions.renderCampaignPanel();
  if (isViewVisible("callsContent")) {
    if (dashboardActions.renderPairingSlotsOnly) dashboardActions.renderPairingSlotsOnly();
    if (dashboardActions.renderAssignedListsPanel) dashboardActions.renderAssignedListsPanel();
  } else {
    dirtyViews.add("calls");
  }
});

window.addEventListener("contact-book:error", event => {
  setStatus(event.detail + " No cierres esta página; recarga para recuperar la base confirmada.", true);
});

window.AppDialogs = {
  confirm: (message, title = "Confirmar acción") => dashboardActions.requestConfirmation({ title, message }),
  alert: (message, title = "Aviso") => dashboardActions.requestConfirmation({ title, message, confirmLabel: "Entendido", showCancel: false })
};

window.dismissReminder = (id) => {
    Contacts.dismissReminder(id);
};

socket.on("quote:open_modal", data => openQuoteModal(data));

socket.on("contact-book:changed", async (payload) => {
  if (payload?.revision && typeof Contacts.getRevision === "function" && payload.revision <= Contacts.getRevision()) {
    return;
  }
  if (Contacts && typeof Contacts.refreshDatabase === "function") {
    await Contacts.refreshDatabase().catch(() => {});
  }
});

socket.on("call:error", ({message}) => setStatus(message || "No se permite llamar a este número.", true));

// Estado visual de llamada: llega antes de la cola de persistencia para que
// las tarjetas no esperen a que termine el guardado del historial.
socket.on("phone:live_status", payload => {
  const workerId = String(payload?.workerId || "");
  const callState = String(payload?.callState || "");
  const worker = (dashboardState.latestSessionState?.phoneWorkers || [])
    .find(item => String(item.id) === workerId);
  if (!worker || !["idle", "available", "dialing", "ringing", "in_call", "ended", "failed"].includes(callState)) return;

  const assignment = dashboardState.campaignState?.assignments?.[workerId];
  if (payload.attemptId && assignment?.attemptId && String(payload.attemptId) !== String(assignment.attemptId)) return;
  const sequence = Number(payload.statusSequence) || 0;
  const priorSequence = Number(worker.liveStatusSequence) || 0;
  if (payload.statusSessionId && worker.liveStatusSessionId === payload.statusSessionId
      && sequence && sequence < priorSequence) return;

  dashboardState.latestSessionState = {
    ...dashboardState.latestSessionState,
    phoneWorkers: dashboardState.latestSessionState.phoneWorkers.map(item => {
      if (String(item.id) !== workerId) return item;
      return {
        ...item,
        callState,
        activeContactId: ["dialing", "ringing", "in_call"].includes(callState)
          ? (String(payload.contactId || item.activeContactId || ""))
          : null,
        companyName: payload.contactName || item.companyName,
        phoneNumber: payload.phoneNumber || item.phoneNumber,
        liveStatusSessionId: payload.statusSessionId || item.liveStatusSessionId,
        liveStatusSequence: sequence || item.liveStatusSequence
      };
    })
  };
  dashboardActions.renderPairingSlotsOnly?.();
  dashboardActions.renderCampaignPanel();
});

socket.on("state:changed", st => {
  for (const worker of st.phoneWorkers || []) {
    const wid = String(worker.id || "");
    const nextState = String(worker.callState || "idle");
    const prevState = previousWorkerCallStates.get(wid);
    previousWorkerCallStates.set(wid, nextState);
    if (prevState && prevState !== nextState && (nextState === "in_call" || nextState === "ringing")) {
      playSystemSound("call");
    }
  }
  dashboardActions.updateSessionUi(st);
  dashboardActions.applyState(st.callState, st.lastNumber, st);
  const blockedSignature = JSON.stringify(st.blockedNumbers || []);
  if (blockedSignature !== previousBlockedSignature) {
    previousBlockedSignature = blockedSignature;
    if (isViewVisible("blockedNumbersView")) dashboardActions.renderBlockedNumbers();
    else dirtyViews.add("blocked");
  }
  const contactSignature = JSON.stringify([
    Object.keys(st.callRestrictions || {}).length,
    st.callState || "idle",
    st.lastNumber || "",
    (st.phoneWorkers || []).map((worker) => [worker.id, worker.callState || "idle", worker.activeContactId || ""])
  ]);
  if (contactSignature !== previousContactSignature) {
    previousContactSignature = contactSignature;
    if (isViewVisible("contactsContent")) dashboardActions.renderContacts();
    else dirtyViews.add("contacts");
    if (isViewVisible("callsContent")) dashboardActions.renderAssignedListsPanel();
    else dirtyViews.add("calls");
  }
  const shiftSignature = JSON.stringify([
    st.shiftManagement?.current?.id || "",
    st.shiftManagement?.current?.status || "",
    st.shiftManagement?.pendingContacts?.length || 0,
    st.shiftManagement?.currentReport?.length || 0,
    st.shiftManagement?.history?.length || 0
  ]);
  if (shiftSignature !== previousShiftSignature) {
    previousShiftSignature = shiftSignature;
    if (isViewVisible("callsContent")) dashboardActions.renderShiftManagement();
    else dirtyViews.add("calls");
  }
  const nextDeviceSignature = JSON.stringify((st.phoneWorkers || []).map((worker) => [
    worker.id,
    Boolean(worker.connected)
  ]));
  const nextCallSignature = JSON.stringify((st.phoneWorkers || []).map((worker) => [
    worker.id,
    worker.callState || "idle",
    worker.companyName || "",
    worker.phoneNumber || "",
    Boolean(worker.speakerOn),
    worker.detectorState || "unknown",
    Boolean(worker.detectedVoicemail),
    worker.detectedAnnouncement || "",
    Boolean(worker.paused)
  ]));

  if (nextDeviceSignature !== dashboardState.pairingDeviceSignature) {
    dashboardState.pairingDeviceSignature = nextDeviceSignature;
    dashboardState.pairingStateSignature = nextCallSignature;
    // pairing data already in st.phoneWorkers and st.pairingSlots from state:changed
    if (dashboardActions.updatePairingSlotsFromState && st.pairingSlots) {
      dashboardActions.updatePairingSlotsFromState(st.pairingSlots);
    } else if (dashboardActions.renderPairingSlotsOnly) {
      dashboardActions.renderPairingSlotsOnly();
    }
  } else if (nextCallSignature !== dashboardState.pairingStateSignature) {
    dashboardState.pairingStateSignature = nextCallSignature;
    if (dashboardActions.renderPairingSlotsOnly) {
      dashboardActions.renderPairingSlotsOnly();
    }
  }
});

socket.on("messages:contacts", ({ contacts }) => dashboardActions.renderMessageContacts(contacts));

socket.on("blocked-numbers:ack", ({ action, phone }) => {
  const message = action === "add" ? `Número ${phone} agregado a la lista de bloqueos.` : `Número ${phone} quitado de la lista.`;
  setStatus(message, true);
  dashboardActions.setBlockedNumbersFeedback(message);
});

socket.on("blocked-numbers:error", ({ message }) => {
  const text = message || "No se pudo actualizar la lista de bloqueos.";
  setStatus(text, true);
  dashboardActions.setBlockedNumbersFeedback(text, true);
});

// Batching de renders por socket campaign:state
// Si llegan múltiples eventos en ráfaga → solo se ejecuta el último al final del frame
let _campaignStatePending = false;
let _campaignStateLatest = null;
function _flushCampaignState() {
  if (!_campaignStatePending) return;
  _campaignStatePending = false;
  const st = _campaignStateLatest;
  _campaignStateLatest = null;
  if (String(st?.listName || "") === "Pendientes del turno" && String(st?.status || "") === "running") {
    dashboardState.pendingRecoveryRunning = true;
  }
  const pendingCampaignFinished = dashboardState.pendingRecoveryRunning
    && String(st?.listName || "") === "Pendientes del turno"
    && String(st?.status || "") === "completed";
  dashboardState.campaignState = st;
  dashboardActions.syncCampaignResultsToContacts();
  dashboardActions.syncTurnPendingContacts();
  // renderCampaignPanel ya usa RAF internamente → no necesita otro wrapper
  dashboardActions.renderCampaignPanel();
  if (isViewVisible("callsContent")) dashboardActions.renderPairingSlotsOnly();
  else dirtyViews.add("calls");
  if (isViewVisible("contactsContent")) dashboardActions.renderContacts();
  else dirtyViews.add("contacts");
  if (pendingCampaignFinished && !dashboardState.normalCampaignResumeRequested) {
    dashboardState.pendingRecoveryRunning = false;
    dashboardState.normalCampaignResumeRequested = true;
    setTimeout(async () => {
      try {
        await dashboardActions.startCampaignRun();
      } finally {
        dashboardState.normalCampaignResumeRequested = false;
      }
    }, 400);
  }
}
socket.on("campaign:state", st => {
  // Acumular el estado más reciente y diferir al siguiente frame
  _campaignStateLatest = st;
  if (!_campaignStatePending) {
    _campaignStatePending = true;
    requestAnimationFrame(_flushCampaignState);
  }
});

// setInterval optimizado: solo actualiza timers (texto), nunca re-renderiza
// el panel completo (eso lo hace el socket). renderWorkersPanel solo si hay
// llamada activa Y el panel de llamadas está visible.
const _callsSection = document.getElementById("callsContent");
setInterval(() => {
  const timers = (_callsSection && !_callsSection.hidden)
    ? _callsSection.querySelectorAll('.call-equipment-duration[data-started-at]')
    : [];
  const now = Date.now();
  for (const timer of timers) {
    const started = Date.parse(timer.dataset.startedAt);
    if (Number.isFinite(started)) {
      timer.textContent = dashboardActions.formatSeconds(Math.max(0, Math.floor((now - started) / 1000)));
    }
  }
  // Solo actualizar el texto de duración de los timers visibles sin reconstruir el DOM
  if (_callsSection && !_callsSection.hidden) {
    const workerTimers = _callsSection.querySelectorAll('.worker-duration[data-answered-at]');
    for (const timer of workerTimers) {
      const answered = Date.parse(timer.dataset.answeredAt);
      if (Number.isFinite(answered)) {
        timer.textContent = dashboardActions.formatSeconds(Math.max(0, Math.floor((now - answered) / 1000)));
      }
    }
  }
}, 1000);

socket.on("session:created", ({ code, dashboardToken: createdToken }) => {
  dashboardState.autoSessionRequested = false;
  dashboardState.sessionCode = code;
  dashboardState.dashboardToken = String(createdToken || "");
  refs.sessionCodeIn.value = code;
  dashboardActions.saveSessionCode(code, dashboardState.dashboardToken);
  dashboardActions.updateSessionUi({ connected: { dashboard: true, phone: false } });
  dashboardActions.connectContactBook?.()?.catch(error => setStatus(error.message || "No se pudo cargar la base de contactos.", true));
  dashboardActions.loadPairingData(code);
  dashboardActions.fetchCampaignState(code);
});

socket.on("session:joined", ({ code, role }) => {
  if (role === "dashboard") {
    dashboardState.sessionCode = code;
    refs.sessionCodeIn.value = code;
    dashboardActions.saveSessionCode(code);
    dashboardActions.updateSessionUi({ connected: { dashboard: true, phone: dashboardState.currentPhoneLinked } });
    dashboardActions.connectContactBook?.()?.catch(error => setStatus(error.message || "No se pudo cargar la base de contactos.", true));
    dashboardActions.loadPairingData(code);
    dashboardActions.fetchCampaignState(code);
  }
});

socket.on("session:error", ({ message, reason }) => {
  if (["AUTH_REQUIRED", "AUTH_ORIGIN", "AUTH_UNAVAILABLE", "FORBIDDEN", "SESSION_FORBIDDEN", "WORKSPACE_UNAVAILABLE"].includes(reason)) {
    dashboardState.autoSessionRequested = false;
    setStatus(message || "No se pudo validar el acceso.", true);
    if (reason === "AUTH_REQUIRED") window.location.replace("/login");
    return;
  }
  if (dashboardState.sessionCode && !dashboardState.autoSessionRequested) {
    if (reason === "dashboard_in_use") {
      localStorage.removeItem(dashboardState.DASHBOARD_SESSION_KEY);
      localStorage.removeItem(`${dashboardState.DASHBOARD_TOKEN_PREFIX}${dashboardState.sessionCode}`);
      setStatus(message || "Recuperando el espacio de tu cuenta...", true);
    }
    dashboardState.sessionCode = "";
    dashboardState.dashboardToken = "";
    dashboardActions.requestAutomaticSession();
    return;
  }
  dashboardState.autoSessionRequested = false;
  setStatus(message || "No se pudo cargar tu espacio de trabajo.", true);
});

socket.on("connect", () => {
  dashboardState.autoSessionRequested = false;
  dashboardActions.requestAutomaticSession();
});

socket.on("phone:command_ack", ({ commandId, action, ok, message }) => {
  const timeoutId = dashboardState.pendingCommandTimeouts.get(commandId);
  if (timeoutId) {
    clearTimeout(timeoutId);
    dashboardState.pendingCommandTimeouts.delete(commandId);
  }
  setAckBadge(
    refs.apkAckBadgeEl,
    ok ? "ok" : "error",
    ok ? `APK · ${action} ok` : `APK · ${action} error`
  );
  if (refs.callHintEl) {
    refs.callHintEl.textContent = message || (ok ? "Orden recibida por el celular." : "El celular rechazó la orden.");
  }
  if (!ok && action === "dial") {
    dashboardActions.applyState("failed", dashboardState.callCtx?.phone || "");
  }
});

window.dialFromHistory = (phone) => {
  refs.historyModalEl.style.display = "none";
  dashboardActions.dialManual(phone, "Historial");
};
}
