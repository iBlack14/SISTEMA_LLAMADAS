# Auditoría estática de lógica y estructura

**Fecha:** 2026-12-03  
**Alcance:** lectura del backend, persistencia, autenticación, ciclo de vida, rutas, sockets y pruebas. No se modificó lógica de producción ni se validó el sistema contra la base de datos o el VPS.

## Resumen ejecutivo

La aplicación tiene una separación razonable por dominios y protege deliberadamente el estado operativo con un único proceso escritor. La principal inconsistencia comprobable está en el control de llamadas cuando falla la persistencia: el código conserva y reintenta escrituras fallidas, pero el método que debería bloquear nuevas llamadas siempre responde `false`.

Esto no demuestra pérdida de datos en todos los fallos: el comportamiento depende de la ruta y del momento de la caída. Sí contradice la política documentada y merece corregirse y probarse antes de confiar en el flujo de recuperación.

## Hallazgo confirmado

### P1 — No se bloquean nuevas llamadas después de un fallo de persistencia

- **Evidencia:** `backend/services/calls/call-history-gate.js:15-16` implementa `blocked(code)` como `return false`, aunque la misma clase guarda las sesiones fallidas en `this.failed` (`:70-73`).
- **Uso previsto:** `backend/sockets/call-events.js:97-100` comprueba `historyGate.blocked(code)` antes de aceptar una llamada manual. El dispatcher también consulta ese método (`backend/services/calls/dispatcher.js:339`).
- **Contrato documentado:** `docs/CALL_HISTORY.md:13-16` indica que, si falla una escritura, se bloquean nuevas llamadas y se reintenta cada 10 segundos.
- **Impacto:** tras un error de guardado, esos controles no detienen la siguiente marcación. Puede iniciarse otra llamada mientras el historial anterior sigue sin confirmación durable.
- **Prueba faltante:** `backend/__tests__/calls/call-history-gate.test.js` verifica que un guardado fallido pueda reintentarse, pero no que `blocked(code)` devuelva `true` entre el fallo y la recuperación.
- **Recomendación:** definir explícitamente cuándo debe considerarse bloqueada una sesión (por ejemplo, mientras su código esté en `failed` o tenga escrituras críticas pendientes), usar esa condición de forma consistente en marcación manual y automática y añadir pruebas para fallo, recuperación y sesiones independientes.

### P2 — El mismo evento Socket.IO se registra dos veces

- **Evidencia:** `backend/sockets/utility-events.js:57-66` y `:188-196` registran `phone:detector_status` y repiten la actualización del estado del detector.
- **Impacto observado:** la prueba de contratos `backend/__tests__/architecture/contracts.test.js:77-84` falla porque detecta dos registros de ese evento; también encuentra `phone:call_trace`, que no está en el catálogo de contratos anterior. Por la comprobación de estado repetido, el segundo handler puede salir sin volver a emitir estado, por lo que no se afirma aquí que cause dos actualizaciones visibles.
- **Recomendación:** consolidar ambos handlers en uno y decidir si `phone:call_trace` forma parte del contrato vigente; actualizar el catálogo y las pruebas si el evento nuevo es intencional.

## Riesgos operativos que conviene tener presentes

### Estado de operación en memoria y escritor único

Las sesiones y asignaciones de llamadas viven en memoria; el proceso recupera sesiones de MySQL y obtiene un bloqueo exclusivo (`backend/lifecycle/runtime-lifecycle.js:48-74`). Al reiniciar, libera asignaciones interrumpidas (`:91-101`). Es una decisión coherente para evitar que dos procesos asignen el mismo contacto, pero implica que escalar horizontalmente o arrancar una segunda instancia contra la misma base no es seguro sin cambiar el diseño.

### Fallos de MySQL durante una caída o reinicio

El historial se reintenta durante la vida del proceso, pero `docs/CALL_HISTORY.md:13-16` aclara que no hay una cola durable de recuperación en disco en el modo normal. Si el proceso termina antes de confirmar un cambio en MySQL, sólo está garantizado lo que ya se confirmó. Conviene que el procedimiento de operación cubra caída de base, reinicio y reconciliación, y que se pruebe en un entorno de ensayo.

### Arranque y migraciones

El arranque inicializa el esquema de historial y lee las marcas de migración (`backend/shared/persistence.js:380-403, 431-481`). Hay migraciones de datos separadas en `backend/scripts/` y `migrations/`; antes de ejecutarlas en producción se debe seguir el respaldo y el procedimiento descrito en la documentación de despliegue. No se evaluó aquí una base real ni el resultado de migraciones en EasyPanel.

## Estructura observadaa

- **Composición:** `backend/index.js` inicia `createRuntime`; `backend/create-runtime.js` ensambla servicios y registra rutas/sockets. El acceso a MySQL y el `listen()` quedan en `backend/lifecycle/runtime-lifecycle.js`.
- **Dominios:** rutas, sockets, sesión, campañas, llamadas, reportes, red, autenticación y persistencia tienen carpetas diferenciadas. `docs/architecture/README.md` describe sus responsabilidades y contratos.
- **Autorización:** el acceso operativo valida usuario, CSRF y permiso por sesión antes de exigir el token del dashboard (`backend/middleware/operational-access.js:9-21`). El orden de registro está señalado como deliberado en `backend/routes/index.js:20-26`.
- **Persistencia:** MySQL es la fuente principal en el modo de despliegue. La carga diferida evita leer detalles pesados de campañas e historial en cada arranque o consulta, según `backend/shared/persistence.js:456-519`.
- **Pruebas:** existen suites por dominios y contratos. La prueba de contratos de sockets comprueba el registro de eventos, pero por sí sola no verifica las transiciones de negocio ni fallos reales de red (`backend/__tests__/architecture/contracts.test.js:77-84`).

## Plan recomendado

1. Corregir y probar el bloqueo de marcación ante escrituras fallidas (hallazgo P1).
2. Añadir pruebas de fallo y recuperación que cubran llamada manual, campaña automática, múltiples equipos y fallo de MySQL durante el reintento.
3. Hacer una prueba de ensayo de reinicio del proceso y pérdida temporal de MySQL; comparar estado operativo, llamadas confirmadas e intentos del reporte.
4. Revisar los contratos de cada ruta sensible (sesiones, dispositivos, reportes, turnos) junto con sus pruebas de autorización y persistencia; no inferir cobertura de negocio a partir de pruebas de arquitectura.
5. Mantener el diseño de un solo escritor hasta que asignaciones, idempotencia y eventos tengan coordinación durable entre instancias.

## Validación pendiente

- La auditoría fue estática; no se inspeccionaron datos reales, configuración productiva ni logs del VPS.
- `npm test`: **141 aprobadas, 4 fallidas y 2 omitidas** (135 subtests principales; 147 contando subtests anidados). Fallaron:
  - `backend/__tests__/architecture/contracts.test.js`: el catálogo de eventos Socket.IO no coincide con los registrados y `phone:detector_status` aparece duplicado.
  - `backend/__tests__/architecture/frontend.test.js`: la prueba de cascada CSS esperaba 23 fragmentos y encontró 1.
  - `backend/__tests__/calls/recordings.test.js`: esperaba `200` al cargar una grabación válida y recibió `422`.
  - `backend/__tests__/network/reconnect.test.js`: esperaba `404` al reconectar el equipo 99 y recibió `200`.
- Estos fallos describen incompatibilidades observadas por la suite; hay que determinar si cada prueba está desactualizada o si revela regresiones antes de cambiar la lógica.
- No se hizo ninguna modificación funcional como parte de esta auditoría.
