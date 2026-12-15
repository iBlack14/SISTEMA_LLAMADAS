import { execFile } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";
import { Server } from "socket.io";
import { nanoid } from "nanoid";
import { logOperationalCall } from "../services/campaigns/operational-log.js";
import { runtimeIdentity, runtimeLockName, probeRuntime, waitForRuntime } from "../services/workspace/runtime-instance.js";
import { UserWorkspaces } from "../services/workspace/user-workspace.js";
import { splitReportByList } from "../services/reports/report-lists.js";
import { hydrateReportDetails } from "../services/reports/report-details.js";
import { selectPendingReportContacts } from "../services/reports/report-selection.js";
import { isAnsweredAttempt, isVoicemailAttempt, attemptResultLabel } from "../../shared/reports/report-metrics.js";
import { bindDeviceToPairingSlot, clearDeviceFromPairingSlots, dedupePairingSlotDevices } from "../services/calls/pairing-lifecycle.js";
import { assertIsolatedConfig, assertXamppConfig, assertEasypanelConfig } from "../services/auth/config.js";
import { AuthService } from "../services/auth/service.js";
import { installSocketAuth } from "../services/auth/sockets.js";
import { NetworkMonitor } from "../services/network/network-monitor.js";
import { SessionPersistence } from "../shared/persistence.js";
import { normalizeBook, withProgress, uncalledContacts, excludeCalledPending, excludeBlockedPending, annualPhoneBlocks } from "../services/campaigns/contact-book.js";
import { collectReportAttempts } from "../services/reports/report-attempts.js";
import { collectCallAttempts } from "../services/calls/call-history.js";
import { CallHistoryGate } from "../services/calls/call-history-gate.js";
import { normalizeMessageContacts, upsertMessageContact } from "../services/messaging/message-contacts.js";
import {
  ensureCampaign,
  getCampaignSnapshot,
  startCampaign,
  pauseCampaign,
  resumeCampaign,
  assignNextContact,
  assignSpecificContact,
  ensureCampaignContact,
  updateActiveCallState,
  markContactResult,
  skipActiveContact,
  holdActiveContact,
  resumeHeldContact,
  getActiveContact,
  getContactByWorker,
  getActiveAttemptId,
  setWorkerPaused,
  isWorkerPaused,
  resetCampaignForShift,
  resetCampaignOperation,
  switchWorkerList
} from "../services/campaigns/campaign-manager.js";
import {
  ensureShiftManagement,
  syncPendingContacts,
  finalizeCurrentTurn,
  finalizeCurrentSession,
  markPendingCampaignStarted,
  getShiftSnapshot
} from "../services/campaigns/shift-manager.js";

function phoneStatusSignature(payload = {}) {
  return JSON.stringify([
    payload.callState || "", payload.phoneNumber || "", payload.contactName || "", payload.companyName || "",
    payload.contactId || "", payload.callId || "", payload.commandId || "", Boolean(payload.micMuted),
    Boolean(payload.speakerOn), payload.lineLabel || "", payload.lastError || "", Boolean(payload.externalIncoming),
    Boolean(payload.terminalConfirmed), Boolean(payload.detectedVoicemail), payload.detectedAnnouncement || "",
    payload.callDirection || "", Boolean(payload.physicalObserved), Boolean(payload.noLiveCalls)
  ]);
}

// Extraído del servidor original; conserva validaciones y contratos públicos.
export function registerCallEvents(runtime, services, socket) {
  const { io, sessions, historyGate, persistence, network } = runtime;
  const { saveSoon, getConnectedPhoneWorkers, getPhoneWorkerBySocketId, getActivePhoneWorker, syncSessionPhoneState, emitCampaignState, annualBlock, blockedCallMessage, sendPersistedDial, dispatchCampaignCalls, getPeer, emitState, acknowledgeDialReceipt, acknowledgeDialDelivery } = services;
  socket.on("phone:call_trace", (payload = {}) => {
    if (socket.data.role !== "phone") return;
    const allowedStages = new Set([
      "apk_socket_received", "apk_received", "dial_started", "dial_rejected", "place_call_accepted",
      "place_call_failed", "dial_timeout", "fallback_call_accepted",
      "greeting_requested", "greeting_routed", "greeting_failed"
    ]);
    const stage = String(payload.stage || "");
    if (!allowedStages.has(stage)) return;
    const code = socket.data.code;
    const session = code && sessions.get(code);
    const worker = session && getPhoneWorkerBySocketId(session, socket.id);
    const command = String(payload.commandId || "").slice(-8);
    const call = String(payload.callId || "").slice(-8);
    const detail = /^[a-z0-9_.:-]{1,96}$/i.test(String(payload.detail || "")) ? String(payload.detail) : "";
    const mainQueueMs = Number(payload.mainQueueMs);
    const timing = Number.isFinite(mainQueueMs) && mainQueueMs >= 0 && mainQueueMs <= 600000 ? ` mainQueueMs=${Math.round(mainQueueMs)}` : "";
    console.info(`[CALL_TRACE] stage=${stage} session=${String(code || "").slice(-2)} worker=${String(worker?.id || "").slice(-8)} command=${command} call=${call}${detail ? ` detail=${detail}` : ""}${timing}`);
  });

  socket.on("call:action", ({ action, phoneNumber, companyName, contactName, imageUrl, commandId, contactId, workerId }) => {
    const code = socket.data.code;
    const role = socket.data.role;
    if (!code || role !== "dashboard") return;

    const session = sessions.get(code);
    if (!session) return;

  if (action === "dial") {
      if (historyGate.blocked(code)) {
        socket.emit("session:error", { error: "El historial tiene un guardado pendiente. Espera antes de llamar." });
        return;
      }
      if (services.isGloballyBlocked(phoneNumber)) {
        socket.emit("call:error", { message: "Número en la lista de bloqueos. Desbloquéalo antes de llamar." });
        return;
      }
      const block = annualBlock(phoneNumber);
      if (block) {
        socket.emit("call:error",{message:blockedCallMessage(block)});
        return;
      }
      session.lastNumber = phoneNumber || "";
      session.lastCompanyName = companyName || "";
      session.lastContactName = contactName || "";
      session.lastImageUrl = imageUrl || "";

      const worker = workerId
        ? getConnectedPhoneWorkers(session).find((item) => item.id === workerId)
        : getActivePhoneWorker(session);
      if (worker) {
        if (getContactByWorker(session, worker.id)) {
          socket.emit("session:error", { error: "El equipo tiene una llamada asignada. Espera a que termine." });
          return;
        }
        const tracked = ensureCampaignContact(session, {
          id: contactId || nanoid(), name: contactName || companyName || "",
          phone: phoneNumber, list: "Manual", targetWorkerId: worker.id
        });
        if (!tracked || !assignSpecificContact(session, worker, tracked.id)) return;
        contactId = tracked.id;
        worker.activeContactId = tracked.id;
        worker.callState = "dialing";
      }
      commandId = commandId || nanoid();
      console.info(`[CALL_TRACE] stage=dashboard_requested session=${String(code).slice(-2)} worker=${String(worker?.id || "none").slice(-8)} command=${String(commandId || "").slice(-8)} call=${String(worker ? getActiveAttemptId(session, worker.id) : "").slice(-8)} result=${worker ? "accepted" : "no_worker"}`);
      session.updatedAt = Date.now();
      saveSoon(code);

      if (worker) {
        console.log(`[MANUAL] Marcado directo a ${phoneNumber} vía worker ${worker.name}`);
        sendPersistedDial(code, worker.socketId, {
          action: "dial",
          phoneNumber: phoneNumber || "",
          companyName: companyName || "",
          contactName: contactName || "",
          imageUrl: imageUrl || "",
          contactId: contactId || "",
          callId: getActiveAttemptId(session, worker.id),
          commandId
        });
        saveSoon(code);
        emitState(code);
        services.refreshGlobalCallRestrictions(code);
      } else {
        console.log(`[MANUAL] Intento fallido para ${phoneNumber} (No hay worker activo)`);
        session.callState = "failed";
        saveSoon(code);
        emitState(code);
      }
    }

    if (action === "hangup") {
      const worker = workerId
        ? getConnectedPhoneWorkers(session).find((item) => item.id === workerId)
        : getActivePhoneWorker(session);
      if (worker) {
        io.to(worker.socketId).emit("call:action", {
          action: "hangup",
          from: "dashboard",
          contactId
        });
      }
      session.callState = "ended";
      saveSoon(code);
    }

    if (action === "mute" || action === "unmute" || action === "speaker_on" || action === "speaker_off" || action === "answer") {
      const worker = workerId
        ? getConnectedPhoneWorkers(session).find((item) => item.id === workerId)
        : getActivePhoneWorker(session);
      if (worker) {
        io.to(worker.socketId).emit("call:action", {
          action,
          commandId,
          contactId
        });
      }
    }

    session.updatedAt = Date.now();
    emitState(code);
    emitCampaignState(code);
  });

  socket.on("phone:status", (payload = {}) => {
    const code = socket.data.code;
    const role = socket.data.role;
    if (!code || role !== "phone") return;
    const statusReceivedAt = Date.now();
    // A heartbeat identical to the last durable status carries no state change.
    // ACK it before the per-session queue so another phone's slow commit cannot
    // make liveness packets accumulate. Pending transitions and terminal reports
    // have a different signature and always take the durable path below.
    if (payload.source === "heartbeat" && !payload.externalIncoming && !payload.lastError
        && !payload.detectedVoicemail && !payload.detectedAnnouncement
        && !["ended", "failed"].includes(String(payload.callState || ""))
        && !(payload.terminalConfirmed && payload.callState === "idle")) {
      const session = sessions.get(code);
      const worker = session && getPhoneWorkerBySocketId(session, socket.id);
      const statusSessionId = typeof payload.statusSessionId === "string" ? payload.statusSessionId.slice(0, 128) : "";
      const statusSequence = Number(payload.statusSequence);
      const sequenced = Boolean(statusSessionId && Number.isSafeInteger(statusSequence) && statusSequence > 0);
      const previous = socket.data.committedPhoneStatus;
      if (sequenced && previous?.sessionId === statusSessionId && statusSequence <= previous.sequence) {
        socket.emit("phone:status_ack", statusSequence === previous.sequence
          ? { ...previous.receipt, duplicate: true }
          : { persisted: false, accepted: false, terminal: false, reason: "stale_sequence",
            commandId: payload.commandId || "", contactId: payload.contactId || "", callId: payload.callId || "" });
        return;
      }
      if (session && worker && socket.data.persistedPhoneStatusSignature === phoneStatusSignature(payload)) {
        if (["dialing", "ringing", "in_call"].includes(payload.callState)) worker.lastStatusAt = Date.now();
        network.observe(code, worker, payload);
        const receipt = {
          persisted: true,
          accepted: Boolean(getContactByWorker(session, worker.id)),
          terminal: false,
          commandId: payload.commandId || "",
          contactId: payload.contactId || "",
          callId: payload.callId || ""
        };
        if (sequenced) socket.data.committedPhoneStatus = { sessionId: statusSessionId, sequence: statusSequence, receipt };
        socket.emit("phone:status_ack", receipt);
        return;
      }
    }
    const receiptSession = sessions.get(code);
    const receiptWorker = receiptSession && getPhoneWorkerBySocketId(receiptSession, socket.id);
    if (receiptSession && receiptWorker && runtime.io) {
      const liveState = String(payload.callState || "");
      const liveStates = new Set(["idle", "available", "dialing", "ringing", "in_call", "ended", "failed"]);
      const liveCallId = String(payload.callId || "");
      const liveContactId = String(payload.contactId || "");
      const liveAttemptId = getActiveAttemptId(receiptSession, receiptWorker.id);
      const liveContact = getContactByWorker(receiptSession, receiptWorker.id);
      const externalIncoming = Boolean(payload.externalIncoming);
      const staleAttempt = !externalIncoming && liveCallId && liveAttemptId && liveCallId !== liveAttemptId;
      const wrongContact = !externalIncoming && liveContactId && liveContact
        && liveContactId !== String(liveContact.id);
      const uncorrelatedTerminal = !externalIncoming && liveAttemptId
        && ["ended", "failed"].includes(liveState)
        && (!liveCallId || liveCallId !== liveAttemptId);
      const transientIdle = !externalIncoming && liveState === "idle" && !payload.terminalConfirmed
        && ["dialing", "ringing"].includes(String(liveContact?.status || ""));
      const liveSignature = JSON.stringify([liveState, liveCallId, liveContactId]);
      if (liveStates.has(liveState) && !staleAttempt && !wrongContact
          && !uncorrelatedTerminal && !transientIdle
          && socket.data.livePhoneStatusSignature !== liveSignature) {
        socket.data.livePhoneStatusSignature = liveSignature;
        runtime.io.to(code).emit("phone:live_status", {
          workerId: receiptWorker.id,
          callState: liveState,
          callId: liveCallId,
          attemptId: liveAttemptId || "",
          contactId: liveContactId,
          phoneNumber: String(payload.phoneNumber || "").slice(0, 32),
          contactName: String(payload.contactName || payload.companyName || "").slice(0, 120),
          statusSessionId: typeof payload.statusSessionId === "string" ? payload.statusSessionId.slice(0, 128) : "",
          statusSequence: Number(payload.statusSequence) || 0
        });
        void runtime.aiCallManager?.onPhoneStateChange(code, receiptWorker, liveState);
      }
    }
    const workerQueueKey = receiptWorker ? `${code}:${receiptWorker.id}` : code;
    historyGate.serialize(code, async () => {
    const statusStartedAt = Date.now();
    const { callState, phoneNumber, contactName, companyName, contactId, callId, commandId, micMuted, speakerOn, lineLabel, lastError, externalIncoming, terminalConfirmed, detectedVoicemail, detectedAnnouncement } = payload;
    const session = sessions.get(code);
    if (!session) return;
    const worker = getPhoneWorkerBySocketId(session, socket.id);
    if (!worker) return;
    if (!["idle", "available", "dialing", "ringing", "in_call", "ended", "failed"].includes(callState)) return;
    // Only affirmative live-call reports refresh the in-call watchdog. An idle
    // heartbeat means the handset is free, not that the previous call is alive.
    if (worker && ["dialing", "ringing", "in_call"].includes(callState)) worker.lastStatusAt = Date.now();
    if (commandId && worker) acknowledgeDialDelivery?.(code, worker.id, commandId, callId);

    // Only a repeated packet is a duplicate. The same physical state can carry
    // new speaker, voicemail or terminal-confirmation information.
    const statusSessionId = typeof payload.statusSessionId === "string" ? payload.statusSessionId.slice(0, 128) : "";
    const statusSequence = Number(payload.statusSequence);
    const sequenced = Boolean(statusSessionId && Number.isSafeInteger(statusSequence) && statusSequence > 0);
    const previous = socket.data.committedPhoneStatus;
    if (sequenced && previous?.sessionId === statusSessionId && statusSequence <= previous.sequence) {
      socket.emit("phone:status_ack", statusSequence === previous.sequence
        ? { ...previous.receipt, duplicate: true }
        : { persisted: false, accepted: false, terminal: false, reason: "stale_sequence", commandId: commandId || "", contactId: contactId || "", callId: callId || "" });
      return;
    }

    const isExternalIncoming = Boolean(externalIncoming);
    // Independent of commands/optimistic campaign state: only an Android event is evidence.
    const currentAttemptId = worker ? getActiveAttemptId(session, worker.id) : "";
    if (!isExternalIncoming && callId && currentAttemptId && callId !== currentAttemptId) {
      console.warn(`[PHONE_SYNC] stale-call session=${String(code).slice(-2)} worker=${String(worker.id).slice(-8)} state=${callState}`);
      // The phone has an active call the server doesn't recognise. Block dispatch
      // on this worker until Android reports a terminal state for that unknown call.
      if (["dialing", "ringing", "in_call"].includes(callState)) {
        const STALE_BLOCK_MS = Number(process.env.CALL_STALE_BLOCK_MS || 8000);
        if (!worker.blockDispatchUntil || Date.now() + STALE_BLOCK_MS > worker.blockDispatchUntil) {
          worker.blockDispatchUntil = Date.now() + STALE_BLOCK_MS;
          console.warn(`[PHONE_SYNC] stale-call activo: dispatch bloqueado ${STALE_BLOCK_MS}ms sesión=${String(code).slice(-2)} equipo=${String(worker.id).slice(-8)}`);
        }
      }
      socket.emit("phone:status_ack", { persisted: false, accepted: false, terminal: false, reason: "stale_call", commandId: commandId || "", contactId: contactId || "", callId });
      return;
    }
    const assignedContact = getContactByWorker(session, worker.id);
    const transientIdle = !isExternalIncoming && callState === "idle" && !terminalConfirmed
      && ["dialing", "ringing"].includes(assignedContact?.status);
    const effectiveState = transientIdle ? assignedContact.status : callState;
    const terminal = ["ended", "failed"].includes(String(callState || ""))
      || (terminalConfirmed && callState === "idle");

    if (!transientIdle && (isExternalIncoming || !callId || !currentAttemptId || callId === currentAttemptId)) network.observe(code, worker, payload);
    if (worker) {
      worker.callState = effectiveState || worker.callState || "idle";
      if (["idle", "available", "ended", "failed"].includes(effectiveState)) {
        worker.blockDispatchUntil = 0;
        if (!isExternalIncoming) resumeHeldContact(session, worker.id);
      }
      worker.speakerOn = Boolean(speakerOn);
      worker.connected = true;
      if (lineLabel) worker.lineLabel = String(lineLabel).trim();
      if (lastError) worker.lastError = String(lastError).trim();
      session.activePhoneSocketId = socket.id;
      worker.externalIncoming = isExternalIncoming;
      // Store voicemail/terminal info on worker for state:changed
      worker.detectedVoicemail = Boolean(detectedVoicemail);
      worker.detectedAnnouncement = detectedAnnouncement || "";
      worker.terminalConfirmed = Boolean(terminalConfirmed);
      services.observeWorkerStatus?.(worker);
      network.notifyChanged();
    }
    session.callState = effectiveState || session.callState;
    if (typeof phoneNumber === "string" && phoneNumber.trim()) {
      session.lastNumber = phoneNumber.trim();
    }
    if (typeof contactName === "string" && contactName.trim()) {
      session.lastContactName = contactName.trim();
    }
    if (typeof companyName === "string" && companyName.trim()) {
      session.lastCompanyName = companyName.trim();
    }
    session.micMuted = Boolean(micMuted);
    session.isSpeakerOn = Boolean(speakerOn);
    session.updatedAt = Date.now();
    // Mark session as dirty for targeted persistence
    runtime.persistence.markSessionDirty(code);
    let updatedContact = null;
    if (isExternalIncoming && worker) {
      if (["ringing", "dialing", "in_call"].includes(String(callState || ""))) {
        holdActiveContact(session, worker.id);
      } else if (["idle", "ended", "failed"].includes(String(callState || ""))) {
        resumeHeldContact(session, worker.id);
      }
    } else {
      const reconciledState = callState === "idle" && terminalConfirmed ? "ended" : callState;
      // An unrelated/late Telecom event must not finish the assigned attempt.
      if (contactId && callId) {
        updatedContact = updateActiveCallState(session, reconciledState, worker || {}, { lastError, contactId, callId, detectedVoicemail: detectedVoicemail === true, detectedAnnouncement });
      }
    }
    if (worker && updatedContact) {
      worker.activeContactId = ["dialing", "ringing", "in_call"].includes(updatedContact.status) ? updatedContact.id : null;
      worker.lastCompanyName = updatedContact.name || worker.lastCompanyName || "";
      worker.lastNumber = updatedContact.phone || worker.lastNumber || "";
    }
    syncSessionPhoneState(session);

    const campaign = ensureCampaign(session);
    const alreadyFinalized = terminal && contactId && callId
      && (persistence.hasFinishedAttempt(code, callId, contactId) || campaign.contacts.some((contact) => contact.id === contactId
        && contact.attemptHistory.some((attempt) => attempt.id === callId && attempt.endedAt)));
    if (terminal || !["in_call", "dialing", "ringing"].includes(callState)) {
      console.info("[PHONE_STATUS] persisting-session-snapshot", {
        session: String(code).slice(-2),
        callState: callState || "unknown",
        command: String(commandId || "").slice(-8),
        call: String(callId || "").slice(-8),
        terminal: Boolean(terminal),
        accepted: Boolean(updatedContact || alreadyFinalized),
        campaignContacts: campaign.contacts?.length || 0
      });
    }
    // Publish Android's observed state immediately only for active/live states.
    // Terminal states wait for the durable commit below to avoid a double-emit.
    if (!terminal) emitState(code);
    console.info(`[PHONE_SYNC] observed session=${String(code).slice(-2)} worker=${String(worker.id).slice(-8)} state=${effectiveState} reported=${callState} sequence=${sequenced ? statusSequence : "legacy"} queueMs=${statusStartedAt - statusReceivedAt}`);
    if (statusStartedAt - statusReceivedAt > 1000) console.warn("[PHONE_SYNC] queue-metrics", historyGate.metrics?.());
    // No successful receipt or next call until the transaction/outbox is durable.
    await historyGate.commit(code, [callId, contactId, callState, terminal].join("|"), () => {
    if (terminal) emitState(code);
    emitCampaignState(code);
    const receipt = {
      persisted: true,
      accepted: Boolean(updatedContact || alreadyFinalized),
      terminal: Boolean(terminal && (updatedContact || alreadyFinalized)),
      commandId: commandId || "",
      contactId: contactId || "",
      callId: callId || ""
    };
    if (sequenced) socket.data.committedPhoneStatus = { sessionId: statusSessionId, sequence: statusSequence, receipt };
    socket.data.persistedPhoneStatusSignature = phoneStatusSignature(payload);
    socket.emit("phone:status_ack", receipt);
    if (statusStartedAt - statusReceivedAt > 1000 || Date.now() - statusStartedAt > 1000) {
      console.warn(`[PHONE_SYNC] delayed session=${String(code).slice(-2)} worker=${String(worker.id).slice(-8)} state=${callState} queueMs=${statusStartedAt - statusReceivedAt} persistMs=${Date.now() - statusStartedAt}`);
    }
    console.info("[PHONE_STATUS] committed", {
      session: String(code).slice(-2),
      workerId: worker?.id,
      callState: callState || "unknown",
      source: payload.source || "unknown",
      command: String(commandId || "").slice(-8),
      call: String(callId || "").slice(-8),
      accepted: Boolean(updatedContact || alreadyFinalized),
      terminal: Boolean(terminal),
      terminalConfirmed: Boolean(terminalConfirmed),
      lastError: String(lastError || "").slice(0, 120),
      queueMs: statusStartedAt - statusReceivedAt,
      persistMs: Date.now() - statusStartedAt
    });
    if (callState) {
      const finalizedContact = alreadyFinalized && contactId
        ? campaign.contacts.find((contact) => contact.id === String(contactId))
        : null;
      if (updatedContact || finalizedContact || (!contactId && !callId && ["idle", "available"].includes(callState))) {
        logOperationalCall({
          campaign,
          worker,
          contact: updatedContact || finalizedContact,
          state: callState,
          event: "LLAMADA",
          sessionCode: code,
          username: session.ownerUsername
        });
      } else if (worker && callId && currentAttemptId && callId !== currentAttemptId) {
        const currentContact = campaign.contacts.find((contact) => contact.id === worker.activeContactId);
        console.warn(`[ESTADO_IGNORADO] Usuario: ${String(session.ownerUsername || "desconocido")} | Sesión: ${code} | ${String(worker.name || worker.deviceName || worker.id).replace(/[|\r\n]/g, " ")} | Llegó «${String(callState).replace(/[|\r\n]/g, " ")}» de otra llamada | Llamada actual: ${String(currentContact?.name || "sin contacto").replace(/[|\r\n]/g, " ")}`);
      }
    }
    const reconnectStatus = String(payload.source || "") === "reconnect";
    if (terminal && updatedContact && campaign.status === "running" && !reconnectStatus) {
      // Use setImmediate (next I/O tick) for the same-worker dispatch to avoid holding
      // the historyGate serialize queue while MySQL is committing for other workers.
      // The 0ms timeout still defers to after this promise resolves, but signals Node
      // it can process other socket messages (other workers' phone:status) in between.
      setImmediate(() => dispatchCampaignCalls(code, worker?.id || ""));
    }
    });
    }, workerQueueKey).catch(error => {
      socket.emit("phone:status_ack", {
        accepted: false, terminal: false, persisted: false,
        commandId: payload.commandId || "", contactId: payload.contactId || "", callId: payload.callId || ""
      });
      console.error("[PHONE_STATUS] persistence-failed", {
        session: String(code).slice(-2),
        callState: payload.callState || "unknown",
        command: String(payload.commandId || "").slice(-8),
        call: String(payload.callId || "").slice(-8),
        elapsedMs: Date.now() - statusReceivedAt,
        error: error.code || error.message || "STORAGE_UNAVAILABLE"
      });
      emitState(code);
    });
  });

  socket.on("phone:command_received", ({ commandId, action }) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== "phone" || action !== "dial") return;
    const session = sessions.get(code);
    const worker = session && getPhoneWorkerBySocketId(session, socket.id);
    const assignment = worker && session.campaign?.assignments?.[worker.id];
    if (!assignment?.attemptId || String(commandId || "") !== `campaign-${assignment.attemptId}`) return;
    const firstReceipt = acknowledgeDialReceipt?.(code, worker.id, commandId, assignment.attemptId);
    if (firstReceipt) console.info(`[CALL_DELIVERY] APK recibió orden sesión=${String(code).slice(-2)} equipo=${String(worker.id).slice(-8)} intento=${String(assignment.attemptId).slice(-8)}`);
  });

  socket.on("phone:command_ack", ({ commandId, action, ok, message }) => {
    const code = socket.data.code;
    const role = socket.data.role;
    if (!code || role !== "phone") return;

    const session = sessions.get(code);
    if (!session) return;

    const worker = getPhoneWorkerBySocketId(session, socket.id);
    if (action === "dial" && worker) {
      const assignment = session.campaign?.assignments?.[worker.id];
      if (assignment?.attemptId && String(commandId || "") === `campaign-${assignment.attemptId}`) {
        const firstConfirmation = acknowledgeDialDelivery?.(code, worker.id, commandId, assignment.attemptId, Boolean(ok));
        if (firstConfirmation) {
          const contact = session.campaign?.contacts?.find(item => item.id === assignment.contactId);
          const deliveryLog = `[CALL_DELIVERY] Android ${ok ? "confirmó" : "rechazó"} la orden sesión=${String(code).slice(-2)} equipo=${String(worker.id).slice(-8)} contacto=${String(contact?.name || "sin nombre").slice(0, 40)} intento=${String(assignment.attemptId).slice(-8)}${ok ? "" : ` motivo=${String(message || "sin detalle").replace(/[|\r\n]/g, " ").slice(0, 100)}`}`;
          (ok ? console.info : console.error)(deliveryLog);

          // FIX: Si Android rechaza porque el teléfono ya tiene una llamada activa,
          // liberar la asignación de inmediato sin consumir intento (holdActiveContact)
          // en vez de esperar al watchdog (hasta 30 s).
          // El worker queda bloqueado para dispatch durante SETTLE_MS para que
          // Android pueda reportar el estado real de esa llamada desconocida.
          const lowerMsg = String(message || "").toLowerCase();
          if (!ok && (lowerMsg.includes("call_already_active") || lowerMsg.includes("ya está atendiendo otra llamada"))) {
            const SETTLE_MS = Number(process.env.CALL_ALREADY_ACTIVE_SETTLE_MS || 6000);
            console.warn(`[CALL_DELIVERY] call_already_active detectado: liberando asignación y esperando ${SETTLE_MS}ms antes de reasignar equipo=${String(worker.id).slice(-8)}`);
            holdActiveContact(session, worker.id);
            worker.activeContactId = null;
            worker.callState = "in_call"; // Android tiene una llamada desconocida; marcar ocupado
            worker.blockDispatchUntil = Date.now() + SETTLE_MS;
            saveSoon(code);
            emitState(code);
            emitCampaignState(code);
          }
        }
      }
    }
    const contact = worker ? getContactByWorker(session, worker.id) : null;
    logOperationalCall({
      campaign: ensureCampaign(session),
      worker,
      contact,
      state: ok ? "accepted" : "rejected",
      event: "ORDEN",
      sessionCode: code,
      username: session.ownerUsername,
      detail: ok ? "" : `${action || "acción desconocida"}${message ? `: ${String(message).slice(0, 80)}` : ""}`
    });
    const activeAssignment = worker && session.campaign?.assignments?.[worker.id];
    console.info(`[CALL_TRACE] stage=apk_ack session=${String(code).slice(-2)} worker=${String(worker?.id || "").slice(-8)} action=${action || "unknown"} ok=${Boolean(ok)} command=${String(commandId || "").slice(-8)} call=${String(activeAssignment?.attemptId || "").slice(-8)}`);
    console.info(`[CALL_ACK] session=${String(code).slice(-2)} worker=${socket.data.workerId || "phone"} action=${action || "unknown"} ok=${Boolean(ok)} command=${String(commandId || "").slice(-8)}`);

    const peerId = getPeer(session, "phone");
    if (!peerId) return;

    io.to(peerId).emit("phone:command_ack", {
      commandId: commandId || "",
      action: action || "",
      ok: Boolean(ok),
      message: message || "",
      at: new Date().toISOString()
    });
  });

  // ── Audio relay (binary PCM frames, 16kHz mono PCM16) ───────────────────
  // Phone mic → dashboard speaker
  socket.on("audio:phone", (data) => {
    const { code, role } = socket.data;
    if (!code || role !== "phone") return;
    const session = sessions.get(code);
    if (!session) return;
    session.activePhoneSocketId = socket.id;
    const worker = getPhoneWorkerBySocketId(session, socket.id);
    syncSessionPhoneState(session);
    const liveWorkers = getConnectedPhoneWorkers(session).filter((item) => ["dialing", "ringing", "in_call"].includes(String(item.callState || "")));
    if (!worker || liveWorkers.length !== 1 || liveWorkers[0].id !== worker.id) return;
    const peerId = getPeer(session, "phone");  // gets dashboardSocketId
    if (peerId) io.to(peerId).emit("audio:phone", data);
    runtime.aiCallManager?.handlePhoneAudio(code, worker.id, data);
  });

  // Dashboard mic → phone speaker
  socket.on("audio:dashboard", (data) => {
    const { code, role } = socket.data;
    if (!code || role !== "dashboard") return;
    const session = sessions.get(code);
    if (!session) return;
    const liveWorkers = getConnectedPhoneWorkers(session).filter((item) => ["dialing", "ringing", "in_call"].includes(String(item.callState || "")));
    if (liveWorkers.length === 1) io.to(liveWorkers[0].socketId).emit("audio:dashboard", data);
  });


}
