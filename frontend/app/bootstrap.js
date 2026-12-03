import { createDashboardApp } from "./dashboard.js?v=20261203-device-ids";

// Única entrada del dashboard; los módulos no arrancan otras instancias.
createDashboardApp().start();
