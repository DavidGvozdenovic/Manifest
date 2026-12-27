let runtime: Uint8Array | undefined;

export async function convertForPress(pdf: Uint8Array, onProgress: (done: number) => void): Promise<Uint8Array> {
  const resource = (id: string) => {
    const value = document.getElementById(id)?.textContent;
    if (!value) throw new Error(`Missing print export resource: ${id}`);
    return value;
  };
  if (!runtime) {
    const { url, integrity } = JSON.parse(resource('press-runtime'));
    try {
      const response = await fetch(url, { integrity, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'force-cache' });
      if (!response.ok) throw new Error(String(response.status));
      runtime = new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new Error('Could not load the CMYK PDF engine. Check your internet connection and try again.');
    }
  }
  const url = URL.createObjectURL(new Blob([resource('press-worker')], { type: 'text/javascript' }));
  let worker: Worker | undefined;
  try {
    worker = new Worker(url);
    const active = worker;
    return await new Promise<Uint8Array>((resolve, reject) => {
      active.onerror = event => reject(new Error(event.message || 'PDF/X worker failed'));
      active.onmessage = ({ data }) => {
        if (data.error) reject(new Error(data.error));
        else if (data.bytes) resolve(data.bytes);
        else onProgress(data.done);
      };
      active.postMessage({ pdf, wasm: runtime, profile: resource('press-profile') }, [pdf.buffer]);
    });
  } finally {
    worker?.terminate();
    URL.revokeObjectURL(url);
  }
}
