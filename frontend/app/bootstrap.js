import { createDashboardApp } from "./dashboard.js?v=20261202-start-click-load";

// Única entrada del dashboard; los módulos no arrancan otras instancias.
createDashboardApp().start();
