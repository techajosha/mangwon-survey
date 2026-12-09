# Mangwon building survey

A small phone web app for surveying buildings around Mangwon Station (Seoul) for a game's map generator: tap a
building footprint, take one or two photos, fill in a short form (floors, walls, ground floor, windows, balconies,
roof, signs), optionally let Claude pre-fill it from the photos, and export one JSON file keyed by OSM id.

**Open it:** https://techajosha.github.io/mangwon-survey/ (on iPhone: Share → Add to Home Screen).

- Photos and survey data stay on the phone (IndexedDB). The export holds parameters only, never photos.
- No API key is in this repository. The AI pre-fill asks for a Claude API key on the phone and keeps it there;
  photos go to the Claude API only when a pre-fill runs.
- Works offline once loaded (service worker); pre-fills wait for a connection.

## Credits

- Map data © OpenStreetMap contributors, available under the Open Database License (ODbL):
  https://www.openstreetmap.org/copyright
- Overture Maps Foundation, overturemaps.org (buildings theme, ODbL).
- Footprints OpenStreetMap lacks: Qian Shi, et al. A First High-quality Vector Data of Buildings in East Asian
  Countries Based on a Comprehensive Large-scale Mapping Framework. Zenodo, 2023, doi:10.5281/zenodo.8174931.
  Available under CC BY 4.0.
- Map tiles © OpenStreetMap contributors (tile.openstreetmap.org, viewed tiles only).
- Leaflet (BSD-2-Clause), the Anthropic TypeScript SDK (Apache-2.0) and zod (MIT): `vendor/LICENSE-*.txt`.
