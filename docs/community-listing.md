# Manifest

**Manifest by [@davidflow.com](https://www.davidflow.com)**

Send selected Figma frames to Adobe Illustrator as editable, print-ready artboards. Everything stays on your computer.

## Requirements

- Figma desktop (Windows or Mac)
- Adobe Illustrator 2022 or later on the **same** machine
- The Manifest Illustrator extension (`Window → Extensions → Manifest`, or the background service that starts with Illustrator)

Download the Illustrator panel (`.zxp`) from the project’s GitHub Releases and install it with Anastasiy’s Extension Manager / ZXPInstaller.

## What you get

- Artboards from frames, with bleed from a slice named **Trimbox** or a manual mm value
- Live text with character styles, embedded photos, vectors, clips, and fade masks
- CMYK and spot swatches, with an on-screen proof from Illustrator’s color settings
- Text outlines come from Figma, so a missing font in Illustrator does not change the letters
- Linear and radial gradients; inside / outside strokes
- **Download ZIP** builds an editable AI document via the included Illustrator script. **Save PDF** exports directly from Figma.

## What you do not get (yet)

- Angular or diamond gradients
- Live Pathfinder boolean operations (shapes are flattened paths)
- Shadows, blurs, and other Figma effects

## Privacy

The plugin contacts `http://localhost:7531` on your machine to build the file in Illustrator. The byline opens `https://www.davidflow.com` in your browser. Artwork is not uploaded to any Manifest server.

## How to use

1. Start Illustrator (leave it running).
2. Select one or more frames in Figma.
3. Run **Manifest**.
4. Open **Review** to save a PDF, send to the connected Illustrator panel, or download the Illustrator project when the panel is offline.
