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

function deviceRow(item) {
  const linked = Boolean(item.deviceId);
  const displayId = String(item.number || "");
  const equipmentNumber = String(item.number).padStart(2, "0");
  const label = item.name || "Sin nombre";
  return `<tr data-device-id="${esc(item.deviceId || "")}" data-equipment-number="${esc(item.number)}">
    <td>${esc(label)}</td>
    <td><code title="${esc(item.deviceId || "")}">${linked ? esc(shortDeviceId(item.deviceId)) : "—"}</code></td>
    <td>${linked ? `<form class="device-team-form">
      <span class="device-team-label" ${item.displayId ? "" : "hidden"}>${esc(displayId)}</span>
      <input type="number" name="team" value="${esc(displayId)}" placeholder="N.º" min="1" max="999999"
        step="1" inputmode="numeric" aria-label="Número de equipo para el dispositivo ${equipmentNumber}" autocomplete="off">
      <button class="button secondary" type="submit" ${displayId ? "hidden" : ""}>Guardar</button>
    </form>` : '<span class="muted">Sin vincular</span>'}</td>
  </tr>`;
}

function render() {
  const allRows = Array.isArray(snapshot?.equipment) ? snapshot.equipment : [];
  const rows = allRows.filter(item => Boolean(item.deviceId))
    .sort((left, right) => teamOrder(left) - teamOrder(right) || Number(left.number) - Number(right.number));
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

function teamOrder(item) { return Number(item.number) || Number.MAX_SAFE_INTEGER; }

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
    const label = row?.querySelector(".device-team-label");
    const input = row?.querySelector('input[name="team"]');
    if (label && input) { input.hidden = !label.hidden; label.hidden = false; }
    if (input && !input.hidden) { input.focus({ preventScroll: true }); input.select(); }
  });
}

async function saveDeviceTeam(deviceId, displayId, button) {
  button.disabled = true;
  clearNotices();
  try {
    const current = snapshot?.equipment?.find(item => item.deviceId === deviceId);
    const response = await apiFetch(`/api/network/equipment/${current?.number}/position`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ number: Number(displayId), deviceId })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || "No se pudo guardar el equipo.");
    if (data.snapshot) snapshot = data.snapshot;
    setMessage(`Equipo ${displayId} guardado.`);
    render();
    focusDevice(deviceId);
  } catch (error) {
    setError(error.message || "No se pudo guardar el equipo.");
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
    const form = event.target.closest(".device-team-form");
    if (!form) return;
    event.preventDefault();
    const row = form.closest("tr[data-device-id]");
    const deviceId = row?.dataset.deviceId || "";
    if (!deviceId) return;
    const input = form.elements.team;
    const button = form.querySelector("button[type='submit']");
    const next = String(input?.value || "").trim();
    if (!/^\d{1,6}$/.test(next) || Number(next) < 1) { setError("Escribe un número de equipo entre 1 y 999999."); input?.focus(); return; }
    void saveDeviceTeam(deviceId, next, button);
  });
  $("devicesRows")?.addEventListener("input", event => {
    if (!event.target.matches('input[name="team"]')) return;
    const row = event.target.closest("tr[data-device-id]");
    const saved = String(snapshot?.equipment?.find(item => item.deviceId === row?.dataset.deviceId)?.number || "").trim();
    const button = event.target.form?.querySelector("button[type='submit']");
    if (button) button.hidden = String(event.target.value || "").trim() === saved;
    const label = row?.querySelector(".device-team-label");
    if (label) label.hidden = true;
  });
  $("devicesRows")?.addEventListener("focusin", event => {
    if (!event.target.matches('input[name="team"]')) return;
    const row = event.target.closest("tr");
    const label = row?.querySelector(".device-team-label");
    if (label) label.hidden = true;
    const button = event.target.form?.querySelector("button[type='submit']");
    if (button) button.hidden = String(event.target.value || "").trim() === String(snapshot?.equipment?.find(item => item.deviceId === row?.dataset.deviceId)?.number || "").trim();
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
