import init from '@wasmedia/wghostscript/wasm';

// Both profile references must use the same ICC bytes: one converts the
// artwork, the other tells the RIP which printing condition it was made for.
const outputIntent = `[ /Trapped /False /DOCINFO pdfmark
[/_objdef {icc} /type /stream /OBJ pdfmark
[{icc} << /N 4 >> /PUT pdfmark
[{icc} (/press.icc) (r) file /PUT pdfmark
[/_objdef {intent} /type /dict /OBJ pdfmark
[{intent} << /Type /OutputIntent /S /GTS_PDFX /DestOutputProfile {icc}
 /OutputConditionIdentifier (FOGRA51) /OutputCondition (PSO Coated v3)
 /Info (PSO Coated v3) /RegistryName (http://www.color.org) >> /PUT pdfmark
[{Catalog} << /OutputIntents [ {intent} ] >> /PUT pdfmark`;

async function decompress(base64) {
  const compressed = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

self.onmessage = async ({ data }) => {
  try {
    let diagnostic = '';
    const gs = await init({
      wasmBinary: data.wasm,
      locateFile: name => name,
      print(line) {
        const page = /^Page (\d+)$/.exec(line);
        if (page) self.postMessage({ done: Number(page[1]) - 1 });
      },
      printErr(line) { diagnostic = (diagnostic + '\n' + line).slice(-1500); },
    });
    gs.FS.writeFile('/press.icc', await decompress(data.profile));
    gs.FS.writeFile('/input.pdf', data.pdf);
    gs.FS.writeFile('/intent.ps', new TextEncoder().encode(outputIntent));
    const status = gs.callMain(['-dBATCH', '-dNOPAUSE', '-dSAFER', '--permit-file-read=/press.icc',
      '-sDEVICE=pdfwrite', '-dPDFX=4', '-dPDFACompatibilityPolicy=2', '-sColorConversionStrategy=CMYK',
      '-sOutputICCProfile=/press.icc', '-dDownsampleColorImages=false', '-dDownsampleGrayImages=false',
      '-o', '/output.pdf', '/intent.ps', '/input.pdf']);
    if (status !== 0) throw new Error(diagnostic.trim() || `Ghostscript: ${status}`);
    const bytes = gs.FS.readFile('/output.pdf');
    self.postMessage({ bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
