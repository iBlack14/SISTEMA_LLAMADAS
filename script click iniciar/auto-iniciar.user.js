// ==UserScript==
// @name         Auto-Iniciar equipos detenidos
// @namespace    local.voipvc.auto-iniciar
// @version      1.0.0
// @description  Espera 3 segundos y pulsa Iniciar si un equipo se detiene solo.
// @match        https://llamadas1-llamadas.tvxk4m.easypanel.host/llamadas*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==
/*
 * Automatización local para la página Llamadas.
 * Pegar en la consola del navegador después de abrir el panel.
 * No modifica archivos de la aplicación ni llama APIs directamente:
 * solo hace clic en el botón visible "Iniciar" si se cumplen las reglas.
 */
(() => {
  const GLOBAL_KEY = "__voipAutoIniciar";
  const MANUAL_PAUSE_PREFIX = "voip-auto-iniciar:manual-pause:";
  const CHECK_INTERVAL_MS = 500;
  const WAIT_BEFORE_START_MS = 3000;

  // Evita que pegar el script dos veces deje dos vigilantes activos.
  window[GLOBAL_KEY]?.stop?.();

  const workers = new Map();
  let stopped = false;
  let automaticClickWorkerId = "";

  const manualPauseKey = workerId => `${MANUAL_PAUSE_PREFIX}${workerId}`;
  const isManuallyPaused = workerId => {
    try {
      return Boolean(localStorage.getItem(manualPauseKey(workerId)));
    } catch {
      return false;
    }
  };
  const setManuallyPaused = (workerId, paused) => {
    if (!workerId) return;
    try {
      if (paused) localStorage.setItem(manualPauseKey(workerId), String(Date.now()));
      else localStorage.removeItem(manualPauseKey(workerId));
    } catch {
      // La automatización continúa en esta pestaña aunque el almacenamiento no esté disponible.
    }
  };

  // Un Detener manual siempre gana, incluso si ya estaba corriendo el contador.
  const onDocumentClick = event => {
    const stopButton = event.target.closest?.("button[data-stop-pairing-slot]");
    if (stopButton && !stopButton.disabled) {
      setManuallyPaused(String(stopButton.dataset.workerId || ""), true);
      return;
    }

    const startButton = event.target.closest?.("button[data-independent-pairing-slot]");
    if (startButton && !startButton.disabled
        && String(startButton.dataset.workerId || "") !== automaticClickWorkerId) {
      // Un Iniciar manual levanta la pausa manual y permite vigilar de nuevo.
      const workerId = String(startButton.dataset.workerId || "");
      setManuallyPaused(workerId, false);
      const state = workers.get(workerId);
      if (state) {
        state.stopSince = null;
        state.attempted = true;
      }
    }
  };

  const onStorage = event => {
    if (event.key?.startsWith(MANUAL_PAUSE_PREFIX)) {
      const workerId = event.key.slice(MANUAL_PAUSE_PREFIX.length);
      const state = workers.get(workerId);
      if (state && event.newValue) state.stopSince = null;
    }
  };

  const checkCards = () => {
    if (stopped) return;
    const callsPanel = document.querySelector("#callsContent");
    if (!callsPanel || callsPanel.hidden || !callsPanel.getClientRects().length) return;
    const now = Date.now();
    const cards = document.querySelectorAll(".call-equipment-card[data-slot-id]");
    const seen = new Set();

    for (const card of cards) {
      const workerId = String(card.querySelector("[data-worker-id]")?.dataset.workerId || "");
      if (!workerId) continue;
      seen.add(workerId);

      const status = String(card.querySelector(".call-equipment-current > div > strong")?.textContent || "")
        .trim()
        .toLowerCase();
      const stoppedNow = status === "detenido";
      let state = workers.get(workerId);

      if (!state) {
        // Si la página ya estaba detenida al iniciar el script, no asumimos que
        // fue accidental: esperamos a ver primero otro estado.
        state = { sawRunningState: !stoppedNow, stopSince: null, attempted: false };
        workers.set(workerId, state);
      }

      if (!stoppedNow) {
        state.sawRunningState = true;
        state.stopSince = null;
        state.attempted = false;
        continue;
      }

      if (!state.sawRunningState || isManuallyPaused(workerId)) {
        state.stopSince = null;
        continue;
      }

      if (state.stopSince === null) state.stopSince = now;
      if (state.attempted || now - state.stopSince < WAIT_BEFORE_START_MS) continue;

      const connection = String(card.querySelector(".call-connection")?.textContent || "")
        .trim()
        .toLowerCase();
      const busy = ["marcando", "sonando", "en llamada"].includes(status);
      const startButton = card.querySelector("button[data-independent-pairing-slot]");
      if (connection !== "conectado" || busy || !startButton || startButton.disabled) continue;

      // Solo un clic por detención. Espera a que el estado cambie antes de volver
      // a considerar un futuro intento.
      state.attempted = true;
      automaticClickWorkerId = workerId;
      console.info(`[Auto-Iniciar] Equipo ${workerId}: detenido 3 s; pulsando Iniciar.`);
      startButton.click();
      automaticClickWorkerId = "";
    }

    for (const workerId of workers.keys()) {
      if (!seen.has(workerId)) workers.delete(workerId);
    }
  };

  document.addEventListener("click", onDocumentClick, true);
  window.addEventListener("storage", onStorage);
  const interval = window.setInterval(checkCards, CHECK_INTERVAL_MS);
  checkCards();

  window[GLOBAL_KEY] = {
    stop() {
      stopped = true;
      window.clearInterval(interval);
      document.removeEventListener("click", onDocumentClick, true);
      window.removeEventListener("storage", onStorage);
      delete window[GLOBAL_KEY];
      console.info("[Auto-Iniciar] Vigilancia detenida.");
    }
  };

  console.info("[Auto-Iniciar] Vigilando equipos. Para detener el script: __voipAutoIniciar.stop()");
})();
