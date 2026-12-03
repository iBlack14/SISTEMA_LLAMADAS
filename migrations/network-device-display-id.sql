-- Identificador manual visible para los equipos del Núcleo de Red.
-- El device_id de Android sigue siendo la identidad interna y del historial.
ALTER TABLE admin_network_devices
  ADD COLUMN display_id VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  ADD UNIQUE KEY uq_admin_network_display_id (display_id);
