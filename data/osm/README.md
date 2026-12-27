# OpenStreetMap data for NIRIKSHA

`udupi.json` holds rivers, bridges and named places in Udupi district, used by NIRIKSHA to compare where
two reports are (see `docs/NIRIKSHA-ACCURACY.md`, Phase 2).

- Source: the public Overpass API, downloaded once with `node scripts/osm-import.mjs`. The request
  contained only the bounding box and the tags; the download date and OSM data date are in the file.
- Loaded into the database by `supabase/migrations/20270112000200_niriksha_osm_udupi.sql`, generated
  with `node scripts/osm-migration.mjs <file>`. Newer data needs a new forward migration.
- Licence: © OpenStreetMap contributors, available under the
  [Open Database License (ODbL) 1.0](https://www.openstreetmap.org/copyright). If you redistribute this
  data or a database built from it, keep this attribution and the ODbL terms.
