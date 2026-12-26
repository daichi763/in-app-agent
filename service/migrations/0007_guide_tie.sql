-- The words of the Mimo button a guide is tied to (guides.related_action), so that the person who reviews the guide can see
-- whether both do the same job. Written by learning from the app's manifest.
ALTER TABLE guides ADD COLUMN related_label TEXT;
