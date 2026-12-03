import { createDashboardApp } from "./dashboard.js?v=20261203-worker-list-dispatch";

// Única entrada del dashboard; los módulos no arrancan otras instancias.
createDashboardApp().start();
