-- Preserve the original asset's actual filename and MIME type for correct delivery.
ALTER TABLE photos ADD COLUMN original_file_name TEXT;
ALTER TABLE photos ADD COLUMN original_mime_type TEXT;
