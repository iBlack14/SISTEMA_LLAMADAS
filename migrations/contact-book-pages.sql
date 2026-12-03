-- Ejecutar manualmente en la base de la aplicación (MySQL).
-- Un índice más largo con el mismo prefijo ya cubre la consulta.
SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.statistics
  WHERE table_schema=DATABASE() AND table_name='vc_contact_book_contacts'
  GROUP BY index_name HAVING SUBSTRING_INDEX(GROUP_CONCAT(column_name ORDER BY seq_in_index),',',3)='session_code,position,contact_id'),
  'SELECT 1', 'CREATE INDEX vc_book_order ON vc_contact_book_contacts(session_code,position,contact_id)');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.statistics
  WHERE table_schema=DATABASE() AND table_name='vc_call_attempts'
  GROUP BY index_name HAVING SUBSTRING_INDEX(GROUP_CONCAT(column_name ORDER BY seq_in_index),',',2)='session_code,phone'),
  'SELECT 1', 'CREATE INDEX vc_attempt_session_phone ON vc_call_attempts(session_code,phone)');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.statistics
  WHERE table_schema=DATABASE() AND table_name='vc_call_attempts'
  GROUP BY index_name HAVING SUBSTRING_INDEX(GROUP_CONCAT(column_name ORDER BY seq_in_index),',',3)='session_code,started_at,attempt_id'),
  'SELECT 1', 'CREATE INDEX vc_attempt_order ON vc_call_attempts(session_code,started_at,attempt_id)');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
