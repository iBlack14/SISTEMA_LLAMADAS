import { apiFetch, requireLogin } from "../../auth/auth-session.js";
import { shortDeviceId } from "../../../shared/device-id.js";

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
  const box = document.getElementById("vgNotice");
  if (!box) return;
  box.textContent = text;
  box.className = `settings-notice${text ? " is-visible" : ""}${kind === "error" ? " is-error" : kind === "success" ? " is-success" : ""}`;
  box.hidden = !text;
}

function ensureContainer() {
  const settingsRoot = document.querySelector("#settingsView .settings-shell") || document.getElementById("settingsView");
  if (!settingsRoot) return null;
  let section = document.getElementById("voiceGreetingsSection");
  if (section) return section;

  section = document.createElement("section");
  section.id = "voiceGreetingsSection";
  section.className = "vg-card";
  section.innerHTML = `
    <style>
      #voiceGreetingsSection.vg-card {
        margin-top: 22px;
        background: #ffffff;
        color: #24142d;
        border: 1px solid #e7d9ee;
        border-radius: 16px;
        padding: 22px;
        box-shadow: 0 10px 28px rgba(48, 16, 62, 0.08);
      }
      #voiceGreetingsSection * { box-sizing: border-box; }
      #voiceGreetingsSection .vg-head {
        display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
        gap: 12px; margin-bottom: 16px; padding-bottom: 12px; border-bottom: 1px solid #f0e6f5;
      }
      #voiceGreetingsSection .vg-head h3 { margin: 0; font-size: 1.15rem; font-weight: 700; color: #24142d; }
      #voiceGreetingsSection .vg-sub { margin: 4px 0 0; font-size: 0.86rem; color: #6a5377; }
      #voiceGreetingsSection .vg-create-row { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 18px; }
      #voiceGreetingsSection .vg-create-row input {
        flex: 1 1 240px; min-width: 180px;
      }
      #voiceGreetingsSection input[type="text"],
      #voiceGreetingsSection input[type="number"],
      #voiceGreetingsSection select {
        width: 100%;
        padding: 9px 12px;
        border-radius: 9px;
        border: 1px solid #d7c3e2 !important;
        background: #faf7fc !important;
        color: #24142d !important;
        -webkit-text-fill-color: #24142d !important;
        font-size: 0.9rem;
        outline: none;
        transition: border-color .15s, box-shadow .15s;
      }
      #voiceGreetingsSection select option {
        background: #ffffff !important;
        color: #24142d !important;
      }
      #voiceGreetingsSection input::placeholder {
        color: #7c6788 !important;
        -webkit-text-fill-color: #7c6788 !important;
        opacity: 1 !important;
      }
      #voiceGreetingsSection input:focus,
      #voiceGreetingsSection select:focus {
        border-color: #a21caf !important;
        background: #ffffff !important;
        box-shadow: 0 0 0 3px rgba(162, 28, 175, 0.14);
      }
      #voiceGreetingsSection .vg-btn-primary {
        background: #a21caf;
        color: #ffffff;
        border: 1px solid #86198f;
        border-radius: 9px;
        padding: 9px 16px;
        font-size: 0.85rem;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
        transition: background .15s;
      }
      #voiceGreetingsSection .vg-btn-primary:hover { background: #86198f; }
      #voiceGreetingsSection .vg-btn-secondary {
        display: inline-flex; align-items: center; justify-content: center;
        background: #f6effa;
        color: #4a1d61;
        border: 1px solid #d7c3e2;
        border-radius: 8px;
        padding: 7px 13px;
        font-size: 0.82rem;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
        transition: background .15s, border-color .15s;
      }
      #voiceGreetingsSection .vg-btn-secondary:hover { background: #eadcf3; border-color: #bfa0d1; }
      #voiceGreetingsSection .vg-btn-danger {
        background: #fef2f2;
        color: #b91c1c;
        border: 1px solid #fecaca;
        border-radius: 8px;
        padding: 7px 13px;
        font-size: 0.82rem;
        font-weight: 600;
        cursor: pointer;
      }
      #voiceGreetingsSection .vg-btn-danger:hover { background: #fee2e2; }
      #voiceGreetingsSection .vg-profiles { display: grid; gap: 16px; margin-bottom: 22px; }
      #voiceGreetingsSection .vg-profile {
        border: 1px solid #e6d8ee;
        border-radius: 12px;
        padding: 16px;
        background: #fcfbfe;
      }
      #voiceGreetingsSection .vg-profile-top {
        display: flex; flex-wrap: wrap; gap: 10px; align-items: center;
        justify-content: space-between; margin-bottom: 12px;
      }
      #voiceGreetingsSection .vg-profile-top strong { font-size: 1rem; color: #24142d; }
      #voiceGreetingsSection .vg-profile-fields {
        display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
        gap: 12px; margin-bottom: 14px; align-items: end;
      }
      #voiceGreetingsSection .vg-profile-fields label {
        display: flex; flex-direction: column; gap: 5px;
        font-size: 0.8rem; font-weight: 600; color: #5b4368;
      }
      #voiceGreetingsSection .vg-tracks { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
      #voiceGreetingsSection .vg-track {
        border: 1px solid #e5d7ed;
        border-radius: 10px;
        padding: 12px;
        background: #ffffff;
        display: flex; flex-direction: column; gap: 8px;
      }
      #voiceGreetingsSection .vg-track-head { display: flex; justify-content: space-between; align-items: center; font-size: 0.88rem; font-weight: 700; color: #24142d; }
      #voiceGreetingsSection .vg-track-meta { font-size: 0.79rem; color: #6a5377; word-break: break-all; }
      #voiceGreetingsSection .vg-track-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 2px; }
      #voiceGreetingsSection .vg-track audio { width: 100%; height: 34px; }
      #voiceGreetingsSection .vg-section-title { margin: 0 0 10px; font-size: 1rem; font-weight: 700; color: #24142d; }
      #voiceGreetingsSection .vg-devices-table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
      #voiceGreetingsSection .vg-devices-table th {
        text-align: left; padding: 10px 12px; background: #f6effa; color: #4a1d61;
        font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em;
        border-bottom: 1px solid #e5d7ed;
      }
      #voiceGreetingsSection .vg-devices-table td {
        text-align: left; padding: 10px 12px; border-bottom: 1px solid #f0e6f5;
        color: #24142d !important; background: #ffffff !important;
      }
      #voiceGreetingsSection .vg-devices-table td strong {
        color: #24142d !important;
      }
      #voiceGreetingsSection .vg-device-id {
        font-size: 0.75rem; color: #6a5377 !important;
      }
      #voiceGreetingsSection .vg-badge {
        display: inline-block; padding: 3px 9px; border-radius: 999px;
        font-size: 0.74rem; font-weight: 700;
        background: #f3e8ff; color: #6b21a8; border: 1px solid #e9d5ff;
      }
      #voiceGreetingsSection .vg-badge.is-online { background: #dcfce7; color: #166534; border-color: #bbf7d0; }
      #voiceGreetingsSection .vg-badge.is-offline { background: #f1f5f9; color: #475569; border-color: #e2e8f0; }
      #voiceGreetingsSection .vg-badge.is-custom { background: #dbeafe; color: #1e40af; border-color: #bfdbfe; }
    </style>
    <div class="vg-head">
      <div>
        <h3>Voces y Saludos por Horario / Celular</h3>
        <p class="vg-sub" id="vgPeruClock">Hora Perú actual: --:00</p>
      </div>
      <button type="button" class="vg-btn-secondary" id="vgRefreshBtn">Actualizar</button>
    </div>
    <div id="vgNotice" class="settings-notice" hidden></div>
    <form id="vgCreateForm" class="vg-create-row">
      <input type="text" id="vgNewName" placeholder="Nombre del nuevo perfil (ej. Voz 2 - Mujer)" maxlength="100" required />
      <button type="submit" class="vg-btn-primary">Crear perfil de voz</button>
    </form>
    <div id="vgProfilesList" class="vg-profiles"></div>
    <h4 class="vg-section-title">Asignación por celular</h4>
    <div style="overflow-x: auto;">
      <table class="vg-devices-table">
        <thead>
          <tr>
            <th>ID</th>
            <th>Celular</th>
            <th>Estado</th>
            <th>Perfil de Voz asignado</th>
          </tr>
        </thead>
        <tbody id="vgDevicesBody"></tbody>
      </table>
    </div>
  `;
  settingsRoot.appendChild(section);
  return section;
}

function render() {
  const clock = document.getElementById("vgPeruClock");
  if (clock) {
    clock.textContent = `Hora Perú actual: ${String(state.peruHour).padStart(2, "0")}:00 (America/Lima)`;
  }

  const profilesEl = document.getElementById("vgProfilesList");
  if (profilesEl) {
    profilesEl.innerHTML = state.profiles.map(p => {
      const modeOptions = Object.entries(MODE_LABELS)
        .map(([val, label]) => `<option value="${val}"${p.mode === val ? " selected" : ""}>${label}</option>`)
        .join("");

      const tracksHtml = ["morning", "afternoon", "night"].map(slot => {
        const track = p.tracks?.[slot] || {};
        const audioUrl = `/api/admin/voice-greetings/profiles/${p.id}/audio/${slot}?v=${encodeURIComponent(track.sha256 || "0")}`;
        return `
          <div class="vg-track" data-profile-id="${p.id}" data-slot="${slot}">
            <div class="vg-track-head">
              <span>${SLOT_LABELS[slot]}</span>
              <span class="vg-badge ${track.hasCustom ? "is-custom" : ""}">${track.hasCustom ? "Personalizado" : "Integrado APK"}</span>
            </div>
            <div class="vg-track-meta">${track.hasCustom ? escapeHtml(track.filename) : "Audio base incluido en la APK"}</div>
            ${track.hasCustom ? `<audio controls preload="none" src="${audioUrl}"></audio>` : ""}
            <div class="vg-track-actions">
              <label class="vg-btn-secondary" style="margin:0;">
                Subir MP3
                <input type="file" accept="audio/*,.mp3,.wav,.m4a,.ogg" class="vg-upload-input" data-profile-id="${p.id}" data-slot="${slot}" hidden />
              </label>
              ${track.hasCustom ? `<button type="button" class="vg-btn-secondary vg-clear-audio" data-profile-id="${p.id}" data-slot="${slot}">Usar integrado</button>` : ""}
            </div>
          </div>
        `;
      }).join("");

      return `
        <div class="vg-profile" data-profile-id="${p.id}">
          <div class="vg-profile-top">
            <div style="display:flex;align-items:center;gap:8px;">
              <strong>${escapeHtml(p.name)}</strong>
              ${p.isDefault ? '<span class="vg-badge is-online">Por defecto</span>' : ""}
            </div>
            <div style="display:flex;gap:8px;">
              ${!p.isDefault ? `<button type="button" class="vg-btn-secondary vg-make-default" data-profile-id="${p.id}">Hacer por defecto</button>` : ""}
              ${!p.isDefault ? `<button type="button" class="vg-btn-danger vg-delete-profile" data-profile-id="${p.id}">Eliminar</button>` : ""}
            </div>
          </div>
          <div class="vg-profile-fields">
            <label>Nombre
              <input type="text" class="vg-input-name" value="${escapeHtml(p.name)}" maxlength="100" />
            </label>
            <label>Modo
              <select class="vg-input-mode">${modeOptions}</select>
            </label>
            <label>Tarde desde (hora Perú)
              <input type="number" class="vg-input-after" min="0" max="22" value="${p.afternoonHour}" />
            </label>
            <label>Noche desde (hora Perú)
              <input type="number" class="vg-input-night" min="1" max="23" value="${p.nightHour}" />
            </label>
            <div>
              <button type="button" class="vg-btn-primary vg-save-profile" data-profile-id="${p.id}">Guardar perfil</button>
            </div>
          </div>
          <div class="vg-tracks">${tracksHtml}</div>
        </div>
      `;
    }).join("");
  }

  const devicesBody = document.getElementById("vgDevicesBody");
  if (devicesBody) {
    if (!state.devices.length) {
      devicesBody.innerHTML = '<tr><td colspan="4" style="opacity:0.7;">No hay celulares registrados todavía.</td></tr>';
    } else {
      devicesBody.innerHTML = state.devices.map(d => {
        const opts = state.profiles.map(p =>
          `<option value="${p.id}"${Number(d.profileId) === Number(p.id) ? " selected" : ""}>${escapeHtml(p.name)}</option>`
        ).join("");
        return `
          <tr>
            <td><strong>${escapeHtml(d.position || d.displayId || "—")}</strong></td>
            <td><strong>${escapeHtml(d.deviceName || d.deviceId)}</strong><br><span class="vg-device-id">${escapeHtml(shortDeviceId(d.deviceId) || d.deviceId)}</span></td>
            <td><span class="vg-badge ${d.connected ? "is-online" : "is-offline"}">${d.connected ? "Conectado" : "Desconectado"}</span></td>
            <td>
              <select class="vg-device-select" data-device-id="${escapeHtml(d.deviceId)}">${opts}</select>
            </td>
          </tr>
        `;
      }).join("");
    }
  }
}

async function loadAll() {
  const data = await json(await apiFetch("/api/admin/voice-greetings", { cache: "no-store" }));
  state = {
    peruHour: Number(data.peruHour ?? 0),
    profiles: Array.isArray(data.profiles) ? data.profiles : [],
    devices: Array.isArray(data.devices) ? data.devices : []
  };
  render();
}

function bindEvents(section) {
  section.addEventListener("submit", async event => {
    if (event.target.id !== "vgCreateForm") return;
    event.preventDefault();
    const input = document.getElementById("vgNewName");
    const name = input?.value.trim() || "";
    if (!name) return;
    try {
      await json(await apiFetch("/api/admin/voice-greetings/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
      }));
      if (input) input.value = "";
      setNotice("Perfil creado.", "success");
      await loadAll();
    } catch (error) {
      setNotice(error.message, "error");
    }
  });

  section.addEventListener("click", async event => {
    const refreshBtn = event.target.closest("#vgRefreshBtn");
    if (refreshBtn) {
      await loadAll().catch(err => setNotice(err.message, "error"));
      return;
    }

    const saveBtn = event.target.closest(".vg-save-profile");
    if (saveBtn) {
      const card = saveBtn.closest(".vg-profile");
      const id = saveBtn.dataset.profileId;
      try {
        await json(await apiFetch(`/api/admin/voice-greetings/profiles/${id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: card.querySelector(".vg-input-name").value.trim(),
            mode: card.querySelector(".vg-input-mode").value,
            afternoonHour: Number(card.querySelector(".vg-input-after").value),
            nightHour: Number(card.querySelector(".vg-input-night").value)
          })
        }));
        setNotice("Perfil guardado y sincronizado con los celulares.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
      }
      return;
    }

    const defaultBtn = event.target.closest(".vg-make-default");
    if (defaultBtn) {
      try {
        await json(await apiFetch(`/api/admin/voice-greetings/profiles/${defaultBtn.dataset.profileId}`, {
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

    const delBtn = event.target.closest(".vg-delete-profile");
    if (delBtn) {
      try {
        await json(await apiFetch(`/api/admin/voice-greetings/profiles/${delBtn.dataset.profileId}`, {
          method: "DELETE"
        }));
        setNotice("Perfil eliminado.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
      }
      return;
    }

    const clearBtn = event.target.closest(".vg-clear-audio");
    if (clearBtn) {
      const { profileId, slot } = clearBtn.dataset;
      try {
        await json(await apiFetch(`/api/admin/voice-greetings/profiles/${profileId}/audio/${slot}`, {
          method: "DELETE"
        }));
        setNotice("Tramo restaurado al audio integrado de la APK.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
      }
    }
  });

  section.addEventListener("change", async event => {
    const fileInput = event.target.closest(".vg-upload-input");
    if (fileInput) {
      const file = fileInput.files?.[0];
      if (!file) return;
      const { profileId, slot } = fileInput.dataset;
      const body = new FormData();
      body.append("audio", file);
      setNotice(`Subiendo ${file.name}...`, "info");
      try {
        await json(await apiFetch(`/api/admin/voice-greetings/profiles/${profileId}/audio/${slot}`, {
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

    const deviceSelect = event.target.closest(".vg-device-select");
    if (deviceSelect) {
      const deviceId = deviceSelect.dataset.deviceId;
      const profileId = Number(deviceSelect.value);
      try {
        await json(await apiFetch(`/api/admin/voice-greetings/assignments/${encodeURIComponent(deviceId)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ profileId })
        }));
        setNotice("Voz asignada y sincronizada al celular.", "success");
        await loadAll();
      } catch (error) {
        setNotice(error.message, "error");
      }
    }
  });
}

export async function initVoiceGreetingsPage() {
  const section = ensureContainer();
  if (!section) return;
  await requireLogin();
  if (!initialized) {
    initialized = true;
    bindEvents(section);
  }
  await loadAll().catch(error => setNotice(error.message || "No se pudo cargar la configuración de voces.", "error"));
}
