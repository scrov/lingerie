-- The site moved from lingerie.scrov.app to lingeriechristine.ca. Only replaces the old default, not a value set by hand.
UPDATE settings
SET value = '"https://lingeriechristine.ca"', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'site_url' AND value IN ('"https://lingerie.scrov.app"', '"https://lingerie.scrov.app/"');
