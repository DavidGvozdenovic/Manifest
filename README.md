# Manifest

**Manifest by davidflow** — a local bridge from Figma frames to an editable, print-ready Illustrator document. Artwork stays on the machine: the plugin talks to a panel on `localhost:7531`.

Works on **Windows and macOS** with Figma desktop and Adobe Illustrator 2022+.

Serbian notes for the team: [docs/SOP.md](docs/SOP.md).

## What it does

- Selected frames become artboards, with bleed from a `Trimbox` slice or a manual mm value
- Editable text (per-character style, lists, outside strokes), placed on the same baseline as in Figma
- Text outlines taken from Figma itself: a font that Illustrator does not have never turns into a default font
- Photos (fill/fit/crop, embed), vectors, clips, fade masks
- CMYK / spot swatches with an Illustrator proof (ΔE2000)
- Linear and radial fills; inside / outside strokes (double-width + clip)
- Offline PDF export from the Review tab

## What it does not do yet

- Angular / diamond gradients (exported as a solid)
- Live Pathfinder booleans (geometry is flattened, still editable as paths)
- Drop shadow, blur, and other layer effects
- Gradients on editable text (choose **Text: Outlines** to keep them)
- Figma web is best-effort (Private Network Access)

## Install (designers)

For direct PDF export, install only the Figma plugin. For editable transfer, install the Illustrator panel on the same computer as Figma desktop.

### 1. Figma plugin

- **Community (after listing):** Plugins → search **Manifest**
- **Development / GitHub:** `Plugins → Development → Import plugin from manifest…` → `packages/figma-plugin/manifest.json` (run `npm run build` first)

Click **Next** and choose an output in **Review**.

- **Save PDF** exports one page per frame. RGB uses Figma's PDF colors. CMYK runs Ghostscript locally to create PDF/X-4 with the PSO Coated v3 (FOGRA51) output profile for coated paper. A direct child slice named `Trimbox` sets the trim boundary. Manual bleed and custom spot/ink overrides apply to the Illustrator builder.
- **Download ZIP** works without the panel. Extract the ZIP, run `Create Illustrator document.jsx` via **File → Scripts → Other Script**, and choose a destination for the native AI file. Text is editable by default; text in a font Illustrator does not have arrives as outlines. The document uses one layer and artboard per frame and the first frame's document bleed.
- With Illustrator open and the panel connected, **Send to Illustrator** builds the document directly. **Save .ai** uses the same transfer and opens a save dialog in Illustrator to create a native file with embedded images.

The print converter bundles [wghostscript](https://gitlab.com/wasmedia/wghostscript) (Ghostscript under the GNU AGPL) and the unmodified ECI profile described in `packages/figma-plugin/profiles/PSOcoated_v3_info.pdf`. These components have separate licenses from the project's MIT code.

### 2. Illustrator panel (for editable transfer)

1. Download `Manifest-x.y.z.zxp` from [GitHub Releases](../../releases) (or build it with `npm run pack:zxp`).
2. Install it with [Anastasiy’s Extension Manager](https://install.anastasiy.com/) or ZXPInstaller (Windows and Mac).
3. Restart Illustrator. To update, install the newer `.zxp` over the old one; the plugin tells you when the panel is too old. Manifest starts in the background. Optional: `Window → Extensions → Manifest` for the log and **Import .manifest**.

A signed `.zxp` does **not** need `PlayerDebugMode`. Unsigned builds are for developers only (`npm run install:cep`).

### 3. Use it

1. Leave Illustrator running (Manifest listens on `localhost:7531`).
2. In Figma, select frames → run **Manifest** → **Review**.
3. Review CMYK, then **Send to Illustrator**, or **Save PDF**.

## Install (developers)

```bash
npm install
npm run build
npm run install:cep   # symlink + PlayerDebugMode (CSXS 9–12)
npm run dev           # watch the Figma plugin
```

Restart Illustrator. Import `packages/figma-plugin/manifest.json` in Figma desktop.

Windows fixture test:

```powershell
powershell -File scripts/ai-test.ps1 fixtures/ir/page-01-lite.json
```

macOS fixture test:

```bash
bash scripts/ai-test.sh fixtures/ir/page-01-lite.json
```

Pack an Illustrator installer:

```bash
npm run pack:zxp
```

Signing and Community publish: [docs/publish.md](docs/publish.md). Listing copy: [docs/community-listing.md](docs/community-listing.md).

## Security

The panel binds to `127.0.0.1` / `::1` only. POST routes require a per-session token from `GET /ping`. Browser pages with a real `Origin` are rejected. Any local process can still call the server — do not treat this as a multi-user lock.

## License

[MIT](LICENSE) — Manifest by davidflow
