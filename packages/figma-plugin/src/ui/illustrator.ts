import type { IRDocument } from '@f2a/schema';
import builder from '../../../ai-panel/jsx/builder.jsx';
import bleed from '../../../ai-panel/jsx/bleed.jsx';
import { zipStore } from './zip';

export function illustratorPackage(doc: IRDocument, assets: { ref: string; bytes: Uint8Array }[]) {
  const encode = (s: string) => new TextEncoder().encode(s);
  // ExtendScript predates JSON.parse. Embed only JSON-serialized source data.
  const data = JSON.stringify(doc).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const script = `#target illustrator
(function () {
  var folder = new File($.fileName).parent;
  var destination = File.saveDialog("Save Illustrator document", "*.ai");
  if (!destination) return;
  if (!/\\.ai$/i.test(destination.name)) {
    destination = new File(destination.fsName + ".ai");
    if (destination.exists && !confirm("Replace " + destination.name + "?")) return;
  }
  try {
    $.evalFile(new File(folder.fsName + "/lib/builder.jsx"));
    var data = ${data};
    var result = F2A.buildDocument(data, folder.fsName + "/assets");
    var options = new IllustratorSaveOptions();
    options.pdfCompatible = true;
    options.embedLinkedFiles = true;
    app.activeDocument.saveAs(destination, options);
    var notes = data.warnings.concat(result.warnings);
    if (notes.length) alert(notes.slice(0, 12).join("\\n"));
  } catch (e) { alert("Manifest: " + e.message); }
})();`;
  return zipStore([
    { name: 'Create Illustrator document.jsx', data: encode('\uFEFF' + script) },
    { name: 'lib/builder.jsx', data: encode(builder) },
    { name: 'lib/bleed.jsx', data: encode(bleed) },
    ...assets.map(asset => ({ name: 'assets/' + asset.ref, data: asset.bytes })),
  ]);
}
