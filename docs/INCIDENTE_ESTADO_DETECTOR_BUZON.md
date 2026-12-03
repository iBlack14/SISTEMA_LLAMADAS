# Incidente: estado engañoso del detector de buzón

**Fecha:** 2026-12-01  
**Alcance:** APK Android, Shizuku, detector Vosk y estado mostrado en dashboard.

## Resumen

El estado de conexión de Phone-VC significa que el puente puede comunicarse con el servidor y recibir órdenes de llamada. No significa que la detección de buzón esté preparada. En el estado actual, la APK puede mostrar **«Conectada y lista»** al tener enlazado el servicio de Shizuku aunque el modelo Vosk aún no se haya cargado. Esto puede hacer creer al usuario que la detección está funcionando cuando todavía está en preparación.

## Causa encontrada en el código

En `android-app/app/src/main/java/com/voipvc/bridge/MainActivity.kt`, `renderVoicemailStatus()` decide el texto con estas condiciones:

- Detector desactivado → «Detector de buzón desactivado. Puedes seguir llamando.»
- Enlace a Shizuku en curso → «Conectando con Shizuku…»
- Estado que empieza por «Escuchando» → se presenta ese estado.
- Servicio Shizuku enlazado → **«Conectada y lista. La prueba se realiza durante una llamada saliente.»**

La última condición solo comprueba `VoicemailDetector.isConnected`. No comprueba que `VoicemailDetector.dashboardState()` sea `ready`, ni que el modelo esté cargado. En cambio, `VoicemailDetector.dashboardState()` define `ready` únicamente cuando la detección está habilitada, Shizuku está autorizado, el servicio remoto está conectado y el modelo existe. Por eso el texto de la APK puede afirmar «lista» mientras la lógica real aún informa `preparing`.

## Estados que se deben mostrar

| Estado real | Condiciones | Texto recomendado |
|---|---|---|
| `disabled` | Detector apagado o Shizuku no iniciado/autorizado | «Detector desactivado: inicia Shizuku y autoriza Phone-VC» |
| `preparing` | Habilitado y autorizado, pero servicio/modelo aún no listo | «Preparando detector…» |
| `ready` | Habilitado, autorizado, servicio enlazado y modelo Vosk cargado | «Detector listo; analizará el audio durante llamadas salientes» |
| `error` (por añadir si aplica) | Fallo al enlazar Shizuku, cargar el modelo o iniciar Vosk | «Detector no disponible» con motivo resumido y acción de recuperación |
| `unknown` / sin reporte | El dashboard no ha recibido estado del dispositivo | «Sin información del detector»; nunca asumir `ready` por estar el teléfono conectado |

La conexión al servidor y la disponibilidad del detector deben aparecer como indicadores independientes. «APK conectada/lista para llamadas» no debe reutilizarse como estado de detección.

## Dashboard

El dashboard ya recibe `worker.detectorState` y mapea `ready`, `preparing` y `disabled` a etiquetas distintas en `frontend/features/devices/pairing-controller.js`. Cuando no hay estado reportado muestra «Sin información del detector». Debe conservarse esta separación y verificarse que el servidor solo marque `ready` con un reporte explícito de la APK, sin inferirlo a partir de `worker.connected`.

### La conexión del equipo no se actualiza hasta cambiar de página

Durante la prueba de venta1, el teléfono se conectó al servidor, pero la tarjeta del dashboard siguió mostrando el QR y no indicó «Conectado». El usuario tuvo que cambiar de página y volver para que la vista reflejara el equipo conectado.

Esto indica un problema separado del detector: el estado de conexión puede existir en el servidor mientras la vista abierta conserva una captura anterior de `pairingSlots`/`phoneWorkers` o no procesa/renderiza el evento `state:changed` en ese momento. Cambiar de página provoca una carga o renderizado nuevo, por eso puede ocultar el defecto sin resolver la actualización en tiempo real.

La corrección debe garantizar que, en la página de equipos ya abierta:

1. La conexión Socket.IO del dashboard esté unida a la misma sesión que el teléfono.
2. Cada `state:changed` actualice conjuntamente `phoneWorkers` y `pairingSlots` y dispare el render de la tarjeta afectada, sin necesitar navegación.
3. El estado «Conectado» se derive del worker conectado asociado al slot; el QR se muestre solo si el slot no está vinculado.
4. Un nuevo evento de conexión invalide cualquier carga asíncrona/QR anterior para evitar que una respuesta atrasada vuelva a pintar el slot como no vinculado.
5. Se agregue una prueba de integración/UI: dejar abierta la página de equipos, conectar el teléfono y verificar que la tarjeta cambie a «Conectado» y retire el QR sin recargar ni navegar.

Antes de atribuirlo definitivamente al render, hay que comparar el `session_code`, el `pairingSlotId` del worker y el `deviceId` del slot, y confirmar que el dashboard activo se suscribió a esa misma sesión. Si el teléfono entra con el token general en vez del token de un slot, el servidor puede aceptar su socket sin asociarlo a la tarjeta que muestra ese QR; en ese caso el problema es la vinculación, no solo la vista.

### La carga o actualización de listas también se percibió lenta

El usuario observó demora al subir listas/contactos mientras probaba venta1. En los logs de la sesión (`UA`) el libro pasó de **5 listas / 10.629 contactos** a **6 listas / 10.710 contactos**. El GET posterior del libro registró **517 ms**. En otras lecturas de esa sesión se observaron **635 ms**, **1.173 ms** y un pico de **6.931 ms**; además, alrededor de ese período hubo snapshots con `queueWaitMs` de aproximadamente **1,1–2,0 s**.

Estos datos confirman que algunas lecturas y esperas de persistencia estuvieron lentas, pero **no miden el tiempo total de la carga/importación desde el navegador**. La ruta de importación de `backend/routes/sessions.js` no registra duración ni conteos por solicitud. Por eso no se puede determinar con estos logs si la espera percibida ocurrió al subir/procesar el archivo, al persistir, al responder, o al refrescar la interfaz. Debe añadirse medición por etapa —recepción, parseo/merge, espera de cola, SQL/commit, respuesta HTTP y actualización de UI— y probar con la página abierta sin navegar.

## Evidencia observada en el teléfono de prueba

- La APK 1.9 estaba conectada a la sesión del servidor; eso confirma el puente de llamadas, no el detector.
- Shizuku llegó a tener su proceso servidor activo. Eso, por sí solo, tampoco confirma que Phone-VC esté autorizado, que su servicio de captura esté enlazado ni que Vosk haya cargado el modelo.
- En APK 1.9 también se observó un cierre nativo `SIGSEGV` en `buzon-vosk`, dentro de `libvosk.so`; el backtrace termina en `Recognizer.acceptWaveform` y reporta una desreferencia nula. El proceso volvió a iniciar y el detector volvió a escuchar y reconocer una locución, por lo que el fallo es intermitente, pero ya está confirmado en 1.9.
- Los logs recientes de 1.9 mostraron timeouts del heartbeat del puente y reconexión. Es un problema separado: no debe usarse como señal de estado del detector.

### Prueba integrada por ADB inalámbrico y VPS — 2026-12-01

En la captura de venta1 (10:51–10:55, hora de Lima) se confirmó este flujo:

- El backend persistió y despachó la orden; la APK la recibió, llamó a `TelecomManager.placeCall` y confirmó el ACK en el mismo segundo. La cola principal de Android fue de 0–43 ms en esos ejemplos: no se observó una demora de minutos entre la recepción y la marcación.
- El detector emitió «Escuchando audio remoto para detectar buzón…», luego reconoció «hola deja tu mensaje» como `buzon_de_voz`; el backend registró ese resultado para el mismo contacto. Esto confirma que Shizuku, la captura y Vosk funcionaron durante esta prueba.
- La llamada finalizó y se despachó la siguiente orden; si la orden ya estaba confirmada y el socket reconectó, la recuperación reutilizó el mismo `callId` y el envío repetido se omitió por ACK. No se observó una segunda llamada física para el mismo comando.
- Durante llamadas activas, la APK reportó tres timeouts consecutivos de 5 s y luego ejecutó `disconnect/connect`. El patrón se repitió con el teléfono conectado por Wi‑Fi. El servidor esperó 4 s tras cada reconexión y recuperó la asignación pendiente.
- En el teléfono de prueba, `PHONE_SYNC queueMs` llegó a aproximadamente **7,3 s** y la persistencia a aproximadamente **3,2 s** en un estado de llamada; siguen por encima del objetivo de 200 ms.

### Causa raíz confirmada de las reconexiones

En `BridgeService.kt`, la APK emite el heartbeat con **dos argumentos**: un objeto JSON con `t` y un callback `Ack`. En `backend/sockets/utility-events.js`, el listener recibe solo un parámetro (`(ack)`) y comprueba si ese primer parámetro es una función. En Socket.IO, ese primer parámetro es el objeto JSON; el callback está en el segundo argumento. Por lo tanto, el backend nunca ejecuta el ACK de la APK. Esta incompatibilidad explica los tres timeouts y la reconexión observados, también bajo Wi‑Fi.

La corrección es cambiar el listener para aceptar `(payload, ack)` y responder mediante el segundo argumento. El cambio ya está aplicado localmente y una prueba dirigida que envía el payload y comprueba el ACK pasó. **No se desplegó en el VPS.**

### Seguimiento adicional de backend, MySQL y APK — 2026-12-01 (11:13–11:18, hora de Lima)

- `adb devices` mostró solo el Xiaomi `25028RN03L` (worker `d3b0ba49`, sesión `UA`) disponible para inspección directa. Los otros workers de venta1 (`cf2992f5`, `e6fb1c18`) y venta2 (`7468514c` y otros vistos en reconexión) se compararon solo con logs backend.
- Venta1 y venta2 continuaron completando llamadas, pero ambas sesiones tuvieron estados `PHONE_SYNC` demorados y reconexiones. Una orden reintentada al volver un worker fue rechazada por Android con `call_already_active`; el servidor registró liberar la asignación y aplicar una espera de asentamiento.
- Las métricas de `PHONE_SYNC` subieron hasta aproximadamente **p95 6,9 s / p99 10,3 s**. Los snapshots MySQL registraron esperas de cola de hasta **4,3 s**, construcción de hasta **1,7 s**, y persistencia de estados/órdenes de aproximadamente **4,9 s**. El contenedor MySQL no emitió errores en su log; esto no descarta la cola de escritura observada desde la aplicación.
- El código usa una cola única `saveRunning`/`pendingSaveJobs` para ejecutar `saveNow()` y su transacción SQL, aunque las colas de estado de teléfono se serializan por worker. Por ello una persistencia costosa puede retrasar commits de sesiones distintas.
- A las 11:13:14, la APK 1.9 sufrió `SIGSEGV` por desreferencia nula en `libvosk.so`, durante `Recognizer.acceptWaveform` → `ProcessNonemitting` → `FindOrAddToken`. El hilo lector espera solo 300 ms al worker Vosk y luego cierra el reconocedor; esto es compatible con una carrera de cierre mientras JNI procesa audio, pero el backtrace no prueba por sí solo esa causalidad.
- Luego el proceso volvió con otro PID; la conexión se reanudó, el detector reconoció una locución de buzón y no se observó otro cierre durante la captura posterior. Los timeouts de heartbeat siguieron apareciendo porque la corrección local del servidor aún no está desplegada.

#### Cambios locales preparados durante el seguimiento

- `backend/sockets/utility-events.js` ahora recibe el evento heartbeat como `(payload, ack)`.
- Se añadió `backend/__tests__/calls/heartbeat-ack.test.js`; la prueba dirigida pasó.
- `VoicemailDetector.kt` asigna el cierre del reconocedor al hilo Vosk y evita cerrarlo desde el hilo lector mientras siga activo dentro del procesamiento nativo.
- El backend se desplegó al VPS en la imagen `llamadas1-heartbeat:20261201-hb1`; el servicio `llamadas1_llamadas` quedó en 1/1 y `/health` respondió 200. La imagen anterior se conservó localmente en el VPS como `llamadas1-rollback:20261201-hb1`.
- La APK release 1.10 se compiló con JDK 17, `versionCode` superior y el mismo SHA-256 de certificado que la APK 1.9 instalada. Se instaló con `adb install -r`, conservando datos. Tras iniciar, reportó el modelo español listo, Shizuku conectado y detector listo.
- Después del despliegue, la APK recibió pongs de heartbeat consecutivos (latencias aproximadas **0,38–1,5 s**) sin timeout ni reconexión durante la verificación inicial. El resultado no valida todavía el comportamiento del detector durante una llamada real prolongada.
- La primera ejecución de Gradle con Java `25.0.4` falló; al usar el JDK 17 ya instalado, `:app:compileDebugKotlin` y `:app:assembleRelease` finalizaron correctamente.
- Las pruebas dirigidas de heartbeat, sincronización, cola e idempotencia finalizaron con **22/22 aprobadas**, incluida la simulación concurrente de 30 dispositivos.

#### Corrección estructural pendiente para el rendimiento

La cola global de persistencia y el snapshot transaccional siguen serializando trabajo entre sesiones. La siguiente corrección debe reducir el trabajo dentro de esa cola: persistir cambios incrementales por sesión/registro, evitar serializar el snapshot completo ante cada cambio de estado y conservar orden durable para ACK terminales, idempotencia y reconciliación. No se debe quitar la persistencia durable antes del ACK ni el bloqueo temporal después de reconectar.

## Corrección propuesta

1. Cambiar `renderVoicemailStatus()` para elegir el mensaje por `dashboardState()` y `VoicemailDetector.status`; mostrar «listo» solo con estado `ready`.
2. Añadir un estado de error explícito al detector, para que un fallo de Shizuku/Vosk no quede etiquetado como «preparando» indefinidamente.
3. Enviar al servidor cambios de estado del detector cuando ocurran, no solamente al unirse/reconectarse el socket. Enviar también `unknown` al iniciar una nueva generación de conexión hasta recibir el estado real.
4. Mantener en el dashboard textos separados para «Conexión de llamadas» y «Detector de buzón»; un estado desconocido debe seguir siendo desconocido.
5. Agregar pruebas para las combinaciones: Shizuku conectado/modelo ausente, permiso denegado, modelo cargado, fallo nativo y ausencia de reporte.
6. Validar en teléfono que el estado pasa de `preparing` a `ready` solo tras cargar el modelo, y que un cierre de Vosk cambia a error y se refleja en el dashboard.
7. Verificar en tiempo real el vínculo sesión → worker → slot y la actualización visual de la página de equipos ya abierta, sin cambiar de página.
8. Medir una carga de listas de extremo a extremo y desglosar tiempos de parseo, merge, cola, persistencia, respuesta y render; no inferir el tiempo de importación solo a partir del GET posterior.
9. Validar en un entorno controlado que el ACK de `app:heartbeat_ping` evita tres timeouts consecutivos y reconexiones; el cambio está aplicado localmente con prueba unitaria, pero aún no está desplegado.

## Alcance y estado del despliegue

Este archivo registra el diagnóstico y el estado de corrección. El backend y la APK 1.10 recibieron los cambios indicados arriba. La cola global de persistencia sigue pendiente de rediseño; no se modificó la base de datos ni se cambiaron Shizuku, firewall, usuarios o SSH.
