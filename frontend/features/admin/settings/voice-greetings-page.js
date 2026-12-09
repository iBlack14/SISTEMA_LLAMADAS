import { apiFetch, requireLogin } from "../../auth/auth-session.js";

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
  section.className = "settings-card vg-card";
  section.innerHTML = `
    <style>
      .vg-card { margin-top: 20px; }
      .vg-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 14px; }
      .vg-head h3 { margin: 0; font-size: 1.08rem; }
      .vg-sub { margin: 4px 0 0; font-size: 0.88rem; opacity: 0.8; }
      .vg-create-row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
      .vg-create-row input { flex: 1 1 220px; min-width: 180px; }
      .vg-profiles { display: grid; gap: 14px; margin-bottom: 20px; }
      .vg-profile { border: 1px solid rgba(128,128,128,0.22); border-radius: 10px; padding: 14px; background: rgba(128,128,128,0.04); }
      .vg-profile-top { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 10px; }
      .vg-profile-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 12px; }
      .vg-profile-fields label { display: flex; flex-direction: column; gap: 4px; font-size: 0.82rem; }
      .vg-tracks { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
      .vg-track { border: 1px dashed rgba(128,128,128,0.3); border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
      .vg-track-head { display: flex; justify-content: space-between; align-items: center; font-size: 0.86rem; font-weight: 600; }
      .vg-track-meta { font-size: 0.78rem; opacity: 0.78; word-break: break-all; }
      .vg-track-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
      .vg-track audio { width: 100%; height: 32px; }
      .vg-devices-table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
      .vg-devices-table th, .vg-devices-table td { text-align: left; padding: 8px 10px; border-bottom: 1px solid rgba(128,128,128,0.18); }
      .vg-badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; background: rgba(59,130,246,0.15); }
      .vg-badge.is-online { background: rgba(16,185,129,0.16); color: #059669; }
      .vg-badge.is-offline { background: rgba(148,163,184,0.2); opacity: 0.75; }
      .vg-btn-sm { padding: 5px 10px; font-size: 0.8rem; cursor: pointer; }
    </style>
    <div class="vg-head">
      <div>
        <h3>Voces y Saludos por Horario / Celular</h3>
        <p class="vg-sub" id="vgPeruClock">Hora Perú actual: --:00</p>
      </div>
      <button type="button" class="btn-secondary vg-btn-sm" id="vgRefreshBtn">Actualizar</button>
    </div>
    <div id="vgNotice" class="settings-notice" hidden></div>
    <form id="vgCreateForm" class="vg-create-row">
      <input type="text" id="vgNewName" placeholder="Nombre del nuevo perfil (ej. Voz 2 - Mujer)" maxlength="100" required />
      <button type="submit" class="btn-primary vg-btn-sm">Crear perfil de voz</button>
    </form>
    <div id="vgProfilesList" class="vg-profiles"></div>
    <h4 style="margin: 0 0 8px;">Asignación por celular</h4>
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
              <span class="vg-badge">${track.hasCustom ? "Personalizado" : "Integrado APK"}</span>
            </div>
            <div class="vg-track-meta">${track.hasCustom ? escapeHtml(track.filename) : "Audio base incluido en la APK"}</div>
            ${track.hasCustom ? `<audio controls preload="none" src="${audioUrl}"></audio>` : ""}
            <div class="vg-track-actions">
              <label class="btn-secondary vg-btn-sm" style="margin:0;">
                Subir MP3
                <input type="file" accept="audio/*,.mp3,.wav,.m4a,.ogg" class="vg-upload-input" data-profile-id="${p.id}" data-slot="${slot}" hidden />
              </label>
              ${track.hasCustom ? `<button type="button" class="btn-secondary vg-btn-sm vg-clear-audio" data-profile-id="${p.id}" data-slot="${slot}">Usar integrado</button>` : ""}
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
            <div style="display:flex;gap:6px;">
              ${!p.isDefault ? `<button type="button" class="btn-secondary vg-btn-sm vg-make-default" data-profile-id="${p.id}">Hacer por defecto</button>` : ""}
              ${!p.isDefault ? `<button type="button" class="btn-secondary vg-btn-sm vg-delete-profile" data-profile-id="${p.id}">Eliminar</button>` : ""}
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
            <div style="display:flex;align-items:flex-end;">
              <button type="button" class="btn-primary vg-btn-sm vg-save-profile" data-profile-id="${p.id}">Guardar perfil</button>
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
            <td>${escapeHtml(d.displayId || "—")}</td>
            <td><strong>${escapeHtml(d.deviceName || d.deviceId)}</strong><br><span style="font-size:0.75rem;opacity:0.65;">${escapeHtml(d.deviceId)}</span></td>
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
