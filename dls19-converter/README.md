# DLS 19 ball converter (static site)

GLB ball model → DLS 19 ball texture, plus an offset-safe OBB patcher.
This is a mirror of the `Kjsma` repo site, kept here with the
**dead-buttons fix** applied (2026-12-01):

- `app/viewer.js` no longer uses `#private` class methods/fields, which
  some phone browsers cannot parse — one parse failure killed every
  button on the page, silently.
- `app.js` builds the 3D viewer inside try/catch (a WebGL failure can no
  longer take the whole app down) and sets `window.__KJSMA_BOOTED` when
  startup completes.
- `index.html` has a dependency-free boot watchdog: if the app never
  boots, it shows the actual error + browser version in a banner instead
  of leaving dead buttons, and it wires the tabs as a fallback.

Everything runs client-side; a 300 MB OBB never leaves the device.

## Deploy on Cloudflare Pages

**Direct upload:** zip this folder's contents (`index.html` at the zip
root) → Workers & Pages → Create → Pages → Upload assets → Deploy.

**Git-connected (auto-deploy on merge):** create a Pages project from
this repository with:

- Root directory: `dls19-converter`
- Framework preset: None
- Build command: *(empty)*
- Build output directory: `/`

Or connect the `Kjsma` repo itself (same files at its root, output `/`).

Open the deployed `*.pages.dev` URL in Chrome, not an in-app browser —
the OBB file picker needs a real browser.
