import { registerHttpMiddleware } from "../middleware/http.js";
import { registerNetwork } from "./network.js";
import { registerPages } from "./pages.js";
import { registerSessionAccess } from "../middleware/operational-access.js";
import { registerDevices } from "./devices.js";
import { registerSessions } from "./sessions.js";
import { registerReports } from "./reports.js";
import { registerRecordings } from "./recordings.js";
import { registerCampaigns } from "./campaigns.js";
import { registerServerInfo } from "./server-info.js";
import { registerApk } from "./apk.js";
import { registerProxy } from "./proxy.js";
import { registerStatic } from "./static.js";
import { registerReservations } from "./reservations.js";
import { registerMessageTemplates } from "./message-templates.js";
import { registerMessageFilterOptions } from "./message-filter-options.js";
import { registerEmail } from "./email.js";
import { registerVoiceGreetings } from "./voice-greetings.js";
import { registerAiAgent } from "./ai-agent.js";

// El orden mantiene autenticación y autorización antes de las rutas protegidas.
export function registerRoutes(runtime, services) {
  registerHttpMiddleware(runtime, services);
  registerNetwork(runtime, services);
  registerPages(runtime, services);
  registerRecordings(runtime);
  registerVoiceGreetings(runtime);
  registerAiAgent(runtime, services);
  registerSessionAccess(runtime, services);
  const loadSessionData = loader => async (req, res, next) => {
    const code = String(req.params.code || "").toUpperCase().trim();
    const session = runtime.sessions.get(code);
    if (!session) return next();
    try { await loader(code, session); next(); }
    catch (error) {
      console.error("[PERSISTENCE] Carga diferida fallida:", error.code || error.message);
      return res.status(503).json({ ok: false, error: "No se pudo cargar la información de esta sesión." });
    }
  };
  runtime.app.use("/api/session/:code/campaign", loadSessionData(async (code, session) => {
    await runtime.persistence.loadCampaignData(code, session);
    await runtime.persistence.loadShiftData(code, session);
  }));
  runtime.app.use(["/api/session/:code/turn", "/api/session/:code/turns"],
    loadSessionData((code, session) => runtime.persistence.loadShiftData(code, session)));
  // Las vistas de reportes cargan solo lo que necesitan (rango de fechas y
  // cabeceras de turno) dentro de cada ruta: precargar aquí campañas, turnos y
  // todo el archivo histórico hacía que una consulta corta tardara minutos.
  runtime.app.use("/api/session/:code/session/finalize", loadSessionData(async (code, session) => {
    await runtime.persistence.loadCampaignData(code, session);
    await runtime.persistence.loadShiftData(code, session);
    await runtime.persistence.loadReportArchive(code, session);
  }));
  registerDevices(runtime, services);
  registerSessions(runtime, services);
  registerReports(runtime, services);
  registerReservations(runtime, services);
  registerMessageTemplates(runtime);
  registerMessageFilterOptions(runtime);
  registerEmail(runtime);
  registerCampaigns(runtime, services);
  registerServerInfo(runtime, services);
  registerApk(runtime, services);
  registerProxy(runtime, services);
  registerStatic(runtime, services);
}
