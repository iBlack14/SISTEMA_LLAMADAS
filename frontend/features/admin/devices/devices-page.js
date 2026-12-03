import { apiFetch, requireLogin } from "../../auth/auth-session.js?v=20261119-users-ui3";
import { shortDeviceId } from "../../../shared/device-id.js";

const $ = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[character]));

let initialized = false;
let loading = false;
let snapshot = null;

function setMessage(message) {
  const element = $("devicesMessage");
  if (!element) return;
  element.textContent = message || "";
  element.hidden = !message;
}

function setError(message) {
  const element = $("devicesError");
  if (!element) return;
  element.textContent = message || "";
  element.hidden = !message;
}

function clearNotices() {
  setMessage("");
  setError("");
}

function stateTone(state) {
  return state === "En llamada" ? "active"
    : state === "Marcando" ? "dialing"
      : state === "Disponible" ? "ready"
        : state === "Desconectado" ? "offline" : "unknown";
}

function deviceRow(item) {
  const linked = Boolean(item.deviceId);
  const displayId = item.displayId || "";
  const equipmentNumber = String(item.number).padStart(2, "0");
  const label = item.name || "Sin nombre";
  return `<tr data-device-id="${esc(item.deviceId || "")}" data-equipment-number="${esc(item.number)}">
    <td><strong>Equipo ${equipmentNumber}</strong></td>
    <td>${esc(label)}</td>
    <td><code title="${esc(item.deviceId || "")}">${linked ? esc(shortDeviceId(item.deviceId)) : "—"}</code></td>
    <td>${linked ? `<form class="device-id-form">
      <input type="text" name="displayId" value="${esc(displayId)}" placeholder="Ej. 1" maxlength="6"
        pattern="[1-9][0-9]{0,5}" inputmode="numeric" autocomplete="off" spellcheck="false"
        aria-label="ID manual del equipo ${equipmentNumber}">
      <button class="button secondary" type="submit">Guardar</button>
      <small>Número del 1 al 999999 (ej. 1 o 2). Vacío = sin ID manual</small>
    </form>` : '<span class="muted">Sin vincular</span>'}</td>
    <td><span class="device-state" data-tone="${esc(stateTone(item.state))}">${esc(item.state || "Sin señal")}</span></td>
  </tr>`;
}

function render() {
  const allRows = Array.isArray(snapshot?.equipment) ? snapshot.equipment : [];
  const rows = allRows.filter(item => Boolean(item.deviceId));
  const count = $("devicesCount");
  if (count) count.textContent = `${rows.length} vinculado${rows.length === 1 ? "" : "s"}`;
  const loadingElement = $("devicesLoading");
  if (loadingElement) loadingElement.textContent = loading ? "Cargando dispositivos…" : "";
  const body = $("devicesRows");
  if (body) body.innerHTML = rows.map(deviceRow).join("");
  const empty = $("devicesEmpty");
  const hasError = Boolean($("devicesError")?.textContent);
  if (empty) empty.hidden = loading || rows.length > 0 || hasError;
}

async function load() {
  if (loading) return;
  loading = true;
  clearNotices();
  render();
  try {
    const response = await apiFetch("/api/network", { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok || data.unavailable) {
      throw new Error(data.error || "No se pudo cargar la lista de dispositivos.");
    }
    snapshot = data;
    setError("");
  } catch (error) {
    setError(error.message || "No se pudo cargar la lista de dispositivos.");
  } finally {
    loading = false;
    render();
  }
}

function focusDevice(deviceId) {
  requestAnimationFrame(() => {
    const row = [...($("devicesRows")?.querySelectorAll("tr[data-device-id]") || [])]
      .find(item => item.dataset.deviceId === deviceId);
    row?.querySelector('input[name="displayId"]')?.focus({ preventScroll: true });
  });
}

async function saveDeviceId(deviceId, displayId, button) {
  button.disabled = true;
  clearNotices();
  try {
    const response = await apiFetch(`/api/network/devices/${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ displayId })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || "No se pudo guardar el ID del dispositivo.");
    if (data.snapshot) snapshot = data.snapshot;
    setMessage(displayId ? `ID "${displayId}" guardado.` : "ID manual eliminado.");
    render();
    focusDevice(deviceId);
  } catch (error) {
    setError(error.message || "No se pudo guardar el ID del dispositivo.");
    render();
    focusDevice(deviceId);
  } finally {
    button.disabled = false;
  }
}

function bindEvents() {
  $("devicesRefresh")?.addEventListener("click", () => load());
  $("devicesBackBtn")?.addEventListener("click", () => window.navigatePanel?.("network"));
  $("devicesRows")?.addEventListener("submit", event => {
    const form = event.target.closest(".device-id-form");
    if (!form) return;
    event.preventDefault();
    const row = form.closest("tr[data-device-id]");
    const deviceId = row?.dataset.deviceId || "";
    if (!deviceId) return;
    const input = form.elements.displayId;
    const button = form.querySelector("button[type='submit']");
    void saveDeviceId(deviceId, String(input?.value || "").trim(), button);
  });
}

export async function initDevicesPage() {
  if (!initialized) {
    initialized = true;
    bindEvents();
  }
  await requireLogin();
  await load();
}
