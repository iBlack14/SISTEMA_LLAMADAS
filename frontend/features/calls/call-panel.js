import { apiFetch, requireLogin } from "../auth/auth-session.js";
import { shortDeviceId } from "../../shared/device-id.js";

const API_BASE = "/api/voice-greetings";

let initialized = false;
let state = { peruHour: 0, profiles: [], devices: [] };

const MODE_LABELS = {
  auto: "Automático (Hora Perú)",
  morning: "Forzar Mañana",
  afternoon: "Forzar Tarde",
  night: "Forzar Noche"
};

const SLOT_LABELS = {
  morning: "Mañana",
  afternoon: "Tarde",
  night: "Noche"
};

const SLOT_ICONS = {
  morning: "☀",
  afternoon: "◑",
  night: "☾"
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function json(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(data.error || "No se pudo completar la operación.");
  return data;
}

function setNotice(text, kind = "info") {
  const box = document.getElementById("cpNotice");
  if (!box) return;
  box.textContent = text;
  box.className = `cp-notice${kind === "error" ? " is-error" : kind === "success" ? " is-success" : " is-info"}`;
  box.hidden = !text;
}

function ensureContainer() {
  const contentRoot = document.getElementById("callPanelContent");
  if (!contentRoot) return null;
  let section = document.getElementById("callPanelSection");
  if (section) return section;

  section = document.createElement("section");
  section.id = "callPanelSection";
  section.className = "cp-card";
  section.setAttribute("aria-label", "Configuración de voces y saludos");
  section.innerHTML = `
    <p id="cpNotice" class="cp-notice" role="status" hidden></p>

    <div class="cp-create-card">
      <div class="cp-section-copy">
        <h3 id="cpProfilesTitle">Perfiles de voz</h3>
        <p>Crea un perfil para cada voz y define sus saludos de mañana, tarde y noche.</p>
      </div>
      <form id="cpCreateForm" class="cp-create-row">
        <label class="cp-sr-only" for="cpNewName">Nombre del nuevo perfil</label>
        <input type="text" id="cpNewName" placeholder="Ej. Voz 2 - Mujer" maxlength="100" required
          autocomplete="off" />
        <button type="submit" class="cp-btn-primary">+ Crear perfil</button>
      </form>
    </div>

    <div id="cpProfilesList" class="cp-profiles" aria-labelledby="cpProfilesTitle"></div>

    <section class="cp-devices-panel" aria-labelledby="cpDevicesTitle">
      <div class="cp-section-head">
        <div>
          <h3 id="cpDevicesTitle" class="cp-section-title">Asignación por celular</h3>
          <p class="cp-section-sub">Elige qué perfil de voz usará cada celular conectado. El celular debe tener la APK 1.17 o superior para aplicar saludos personalizados.</p>
        </div>
        <span id="cpDevicesCount" class="cp-count">Sin celulares</span>
      </div>
      <div class="cp-table-wrap">
        <table class="cp-devices-table">
          <thead>
            <tr>
              <th scope="col">Celular</th>
              <th scope="col">Estado</th>
              <th scope="col">Perfil de voz asignado</th>
            </tr>
          </thead>
          <tbody id="cpDevicesBody"></tbody>
        </table>
      </div>
    </section>
  `;
  contentRoot.replaceChildren(section);
  return section;
}

function renderTrack(profile, slot) {
  const track = profile.tracks?.[slot] || {};
  const audioUrl = `${API_BASE}/profiles/${encodeURIComponent(profile.id)}/audio/${slot}?v=${encodeURIComponent(track.sha256 || "0")}`;
  return `
    <div class="cp-track" data-profile-id="${escapeHtml(profile.id)}" data-slot="${slot}">
      <div class="cp-track-head">
        <span class="cp-slot-name"><span class="cp-slot-icon" aria-hidden="true">${SLOT_ICONS[slot]}</span>${SLOT_LABELS[slot]}</span>
        <span class="cp-badge ${track.hasCustom ? "cp-badge-custom" : "cp-badge-integrated"}">${track.hasCustom ? "Personalizado" : "Integrado APK"}</span>
      </div>
      <div class="cp-track-meta">${track.hasCustom ? escapeHtml(track.filename || "Audio personalizado") : "Audio base incluido en la APK"}</div>
      ${track.hasCustom ? `<audio controls preload="none" src="${audioUrl}"></audio>` : ""}
      <div class="cp-track-actions">
        <label class="cp-upload-btn">
          Subir MP3
          <input type="file" accept="audio/*,.mp3,.wav,.m4a,.ogg,.aac" class="cp-upload-input"
            data-profile-id="${escapeHtml(profile.id)}" data-slot="${slot}" hidden />
        </label>
        ${track.hasCustom ? `<button type="button" class="cp-btn-secondary cp-clear-audio"
          data-profile-id="${escapeHtml(profile.id)}" data-slot="${slot}">Usar integrado</button>` : ""}
      </div>
    </div>
  `;
}

function renderProfile(profile) {
  const modeOptions = Object.entries(MODE_LABELS)
    .map(([value, label]) => `<option value="${value}"${profile.mode === value ? " selected" : ""}>${label}</option>`)
    .join("");
  const initial = escapeHtml((profile.name || "V").trim().charAt(0).toLocaleUpperCase("es") || "V");
  const badge = profile.isDefault ? '<span class="cp-badge cp-badge-default">Por defecto</span>' : "";
  const actions = profile.isDefault
    ? ""
    : `
      <button type="button" class="cp-btn-secondary cp-make-default" data-profile-id="${escapeHtml(profile.id)}">Hacer por defecto</button>
      <button type="button" class="cp-btn-danger cp-delete-profile" data-profile-id="${escapeHtml(profile.id)}" data-profile-name="${escapeHtml(profile.name)}">Eliminar</button>
    `;

  return `
    <article class="cp-profile" data-profile-id="${escapeHtml(profile.id)}">
      <header class="cp-profile-top">
        <div class="cp-profile-identity">
          <span class="cp-avatar" aria-hidden="true">${initial}</span>
          <span class="cp-profile-name">
            <strong>${escapeHtml(profile.name)}</strong>
            <span>Perfil de voz</span>
          </span>
          <span class="cp-profile-badges">${badge}</span>
        </div>
        <div class="cp-profile-actions">${actions}</div>
      </header>

      <div class="cp-profile-fields">
        <label class="cp-field">Nombre
          <input type="text" class="cp-input-name" value="${escapeHtml(profile.name)}" maxlength="100" />
        </label>
        <label class="cp-field">Modo
          <select class="cp-input-mode">${modeOptions}</select>
        </label>
        <label class="cp-field">Tarde desde (hora Perú)
          <input type="number" class="cp-input-after" min="0" max="22" value="${Number(profile.afternoonHour)}" />
        </label>
        <label class="cp-field">Noche desde (hora Perú)
          <input type="number" class="cp-input-night" min="1" max="23" value="${Number(profile.nightHour)}" />
        </label>
        <div class="cp-field-save">
          <button type="button" class="cp-btn-primary cp-save-profile" data-profile-id="${escapeHtml(profile.id)}">Guardar perfil</button>
        </div>
      </div>

      <div class="cp-tracks">
        ${["morning", "afternoon", "night"].map(slot => renderTrack(profile, slot)).join("")}
      </div>
    </article>
  `;
}

function updateDevicesCount() {
  const count = document.getElementById("cpDevicesCount");
  if (!count) return;
  const total = state.devices.length;
  if (!total) {
    count.textContent = "Sin celulares";
    return;
  }
  const online = state.devices.filter(device => device.connected).length;
  count.textContent = `${online} de ${total} conectados`;
}

function render() {
  const clock = document.getElementById("cpPeruClock");
  if (clock) {
    clock.textContent = `Hora Perú: ${String(state.peruHour).padStart(2, "0")}:00`;
  }

  const profilesEl = document.getElementById("cpProfilesList");
  if (profilesEl) {
    profilesEl.innerHTML = state.profiles.length
      ? state.profiles.map(renderProfile).join("")
      : `
        <div class="cp-empty">
          <strong>No hay perfiles de voz.</strong>
          <p>Crea el primer perfil para configurar los saludos por horario.</p>
        </div>
      `;
  }

  updateDevicesCount();
  const devicesBody = document.getElementById("cpDevicesBody");
  if (!devicesBody) return;

  if (!state.devices.length) {
    devicesBody.innerHTML = '<tr><td colspan="3" class="cp-devices-empty">No hay celulares registrados todavía.</td></tr>';
    return;
  }

  devicesBody.innerHTML = state.devices.map(device => {
    const name = device.deviceName || device.deviceId || "Celular";
    const shortId = shortDeviceId(device.deviceId) || device.deviceId || "";
    const position = device.position || device.displayId || "";
    const apkVersion = String(device.appVersion || "").trim();
    const apkLabel = apkVersion ? `APK ${apkVersion}` : "";
    const greetingStatus = device.greetingStatus && typeof device.greetingStatus === "object" ? device.greetingStatus : null;
    const supportsGreeting = device.greetingSupport === true;
    let syncLabel = "";
    let syncTone = "muted";
    if (!device.connected) {
      syncLabel = "Sin conexión";
    } else if (!supportsGreeting) {
      syncLabel = "APK sin soporte de voz personalizada. Actualiza la APK.";
      syncTone = "warning";
    } else if (greetingStatus?.ok === true) {
      syncLabel = "Voz personalizada aplicada en el celular.";
      syncTone = "ok";
    } else if (greetingStatus && greetingStatus.ok === false) {
      syncLabel = `No se pudo aplicar la voz: ${greetingStatus.detail || "error de descarga"}.`;
      syncTone = "warning";
    } else {
      syncLabel = "Esperando confirmación del celular…";
    }
    const options = state.profiles.map(profile =>
      `<option value="${escapeHtml(profile.id)}"${Number(device.profileId) === Number(profile.id) ? " selected" : ""}>${escapeHtml(profile.name)}</option>`
    ).join("");

    return `
      <tr>
        <td>
          <div class="cp-device">
            ${position ? `<span class="cp-device-pos">${escapeHtml(position)}</span>` : ""}
            <span class="cp-device-name">
              <strong>${escapeHtml(name)}</strong>
              <small>${escapeHtml(shortId)}${apkLabel ? ` · ${escapeHtml(apkLabel)}` : ""}</small>
            </span>
          </div>
        </td>
        <td>
          <span class="cp-badge ${device.connected ? "cp-badge-online" : "cp-badge-offline"}">${device.connected ? "Conectado" : "Desconectado"}</span>
        </td>
        <td>
          <select class="cp-device-select" data-device-id="${escapeHtml(device.deviceId)}"
            aria-label="Perfil de voz para ${escapeHtml(name)}">${options}</select>
          ${syncLabel ? `<span class="cp-device-sync cp-device-sync-${syncTone}">${escapeHtml(syncLabel)}</span>` : ""}
        </td>
      </tr>
    `;
  }).join("");
}

async function loadAll() {
  const data = await json(await apiFetch(API_BASE, { cache: "no-store" }));
  state = {
    peruHour: Number(data.peruHour ?? 0),
    profiles: Array.isArray(data.profiles) ? data.profiles : [],
    devices: Array.isArray(data.devices) ? data.devices : []
  };
  window.dispatchEvent(new CustomEvent("voice-greetings-updated", { detail: state }));
  render();
}

function bindHeaderActions() {
  const refreshButton = document.getElementById("cpRefreshBtn");
  if (!refreshButton || refreshButton.dataset.bound === "1") return;
  refreshButton.dataset.bound = "1";
  refreshButton.addEventListener("click", async () => {
    refreshButton.disabled = true;
    try {
      await loadAll();
      setNotice("Información actualizada.", "success");
    } catch (error) {
      setNotice(error.message || "No se pudo actualizar la información.", "error");
    } finally {
      refreshButton.disabled = false;
    }
  });
}

function bindEvents(section) {
  section.addEventListener("submit", async event => {
    if (event.target.id !== "cpCreateForm") return;
    event.preventDefault();
    const input = document.getElementById("cpNewName");
    const name = input?.value.trim() || "";
    if (!name) return;
    try {
      await json(await apiFetch(`${API_BASE}/profiles`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
      }));
      if (input) input.value = "";
      setNotice("Perfil creado. Ya puedes configurar sus saludos.", "success");
      await loadAll();
    } catch (error) {
      setNotice(error.message, "error");
    }
  });

  section.addEventListener("click", async event => {
    const saveButton = event.target.closest(".cp-save-profile");
    if (saveButton) {
      const card = saveButton.closest(".cp-profile");
      const id = saveButton.dataset.profileId;
      try {
        await json(await apiFetch(`${API_BASE}/profiles/${encodeURIComponent(id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: card.querySelector(".cp-input-name").value.trim(),
            mode: card.querySelector(".cp-input-mode").value,
            afternoonHour: Number(card.querySelector(".cp-input-after").value),
            nightHour: Number(card.querySelector(".cp-input-night").value)
          })
        }));
        setNotice("Perfil guardado y sincronizado con los celulares.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
      }
      return;
    }

    const defaultButton = event.target.closest(".cp-make-default");
    if (defaultButton) {
      try {
        await json(await apiFetch(`${API_BASE}/profiles/${encodeURIComponent(defaultButton.dataset.profileId)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ isDefault: true })
        }));
        setNotice("Perfil por defecto actualizado.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
      }
      return;
    }

    const deleteButton = event.target.closest(".cp-delete-profile");
    if (deleteButton) {
      const name = deleteButton.dataset.profileName || "este perfil";
      if (!window.confirm(`¿Eliminar el perfil "${name}"? Esta acción no se puede deshacer.`)) return;
      deleteButton.disabled = true;
      try {
        await json(await apiFetch(`${API_BASE}/profiles/${encodeURIComponent(deleteButton.dataset.profileId)}`, {
          method: "DELETE"
        }));
        setNotice("Perfil eliminado.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
        deleteButton.disabled = false;
      }
      return;
    }

    const clearButton = event.target.closest(".cp-clear-audio");
    if (clearButton) {
      const { profileId, slot } = clearButton.dataset;
      clearButton.disabled = true;
      try {
        await json(await apiFetch(`${API_BASE}/profiles/${encodeURIComponent(profileId)}/audio/${slot}`, {
          method: "DELETE"
        }));
        setNotice("Tramo restaurado al audio integrado de la APK.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
        clearButton.disabled = false;
      }
    }
  });

  section.addEventListener("change", async event => {
    const fileInput = event.target.closest(".cp-upload-input");
    if (fileInput) {
      const file = fileInput.files?.[0];
      if (!file) return;
      const { profileId, slot } = fileInput.dataset;
      const body = new FormData();
      body.append("audio", file);
      setNotice(`Subiendo ${file.name}...`, "info");
      try {
        await json(await apiFetch(`${API_BASE}/profiles/${encodeURIComponent(profileId)}/audio/${slot}`, {
          method: "POST",
          body
        }));
        setNotice("Audio subido y enviado a los celulares.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
      } finally {
        fileInput.value = "";
      }
      return;
    }

    const deviceSelect = event.target.closest(".cp-device-select");
    if (deviceSelect) {
      const deviceId = deviceSelect.dataset.deviceId;
      const profileId = Number(deviceSelect.value);
      deviceSelect.disabled = true;
      try {
        await json(await apiFetch(`${API_BASE}/assignments/${encodeURIComponent(deviceId)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ profileId })
        }));
        setNotice("Voz asignada y sincronizada al celular.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
        deviceSelect.disabled = false;
      }
    }
  });
}

export async function initCallPanel() {
  const section = ensureContainer();
  if (!section) return;
  await requireLogin();
  if (!initialized) {
    initialized = true;
    bindEvents(section);
    bindHeaderActions();
  }
  if (!document.getElementById("cpRefreshBtn")?.dataset.bound) bindHeaderActions();
  await loadAll().catch(error => setNotice(error.message || "No se pudo cargar la configuración de voces.", "error"));
}
