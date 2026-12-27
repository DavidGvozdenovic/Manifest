import { useEffect, useRef, useState } from 'react';
import type { BuildOptions, CMYK, IRDocument } from '@f2a/schema';
import { applyColors, autoCmyk, collectColors, type AutoColor, type AutoMethod, type ColorOverride, type ColorUse } from './colors';
import { fitAssetsToPpi, resizeLine } from './images';
import { ppiLabel, t, type Locale } from './i18n';
import { downloadBytes } from './zip';
import { detectPaper, formatMm, PAPERS, type PaperSize, recommendPpi, type PageMeasure, type Ppi } from '../paper';
import mark from './mark.png';
import { assemblePdf, type FramePdf } from './pdf';
import { convertForPress } from './press';
import { illustratorPackage } from './illustrator';
import { Versions } from './Versions';
import type { BookNotice, BookState } from '../book-plan';

import { MIN_PANEL, RELEASES, SITE } from '../links';

const SERVER = 'http://localhost:7531';

interface Asset {
  ref: string;
  bytes: Uint8Array;
}

interface BuildResult {
  ok: boolean;
  cancelled?: boolean;
  saved?: string;
  created?: number;
  warnings?: string[];
  error?: string;
}

interface Proof {
  proof: string;
  de: number;
}

interface ConvertResult {
  ok: boolean;
  rgb: AutoColor[];
  proof: Proof[];
  error?: string;
}

interface Settings {
  options: BuildOptions;
  unit: 'mm' | 'in';
  customPapers: PaperSize[];
  bleedValue: number;
  neutralsToK: boolean;
  autoMethod: AutoMethod;
  locale: Locale;
  /** Keyed by Figma hex, shared across files. */
  overrides: Record<string, ColorOverride>;
}

const phases = {
  frames: ['Preparing frames', 'Priprema frejmova'],
  pages: ['Exporting PDF pages', 'Izvoz PDF stranica'],
  merge: ['Assembling PDF pages', 'Spajanje PDF stranica'],
  finish: ['Writing PDF', 'Upisivanje PDF-a'],
  press: ['Converting to CMYK', 'Konverzija u CMYK'],
  colors: ['Preparing colors', 'Priprema boja'],
  images: ['Preparing images', 'Priprema slika'],
  upload: ['Sending images', 'Slanje slika'],
  version: ['Copying pages', 'Kopiranje strana'],
  build: ['Building Illustrator document', 'Izrada dokumenta u Illustratoru'],
} as const;
interface Progress { phase: keyof typeof phases; done?: number; total?: number }
type PluginMessage =
  | ({ type: 'progress' } & Progress)
  | { type: 'pdf'; name: string; pages: FramePdf[]; press: boolean }
  | { type: 'selection'; count: number; names: string[]; pages: PageMeasure[] }
  | { type: 'settings'; settings: Partial<Settings> | null }
  | { type: 'payload'; doc: IRDocument; assets: Asset[] }
  | { type: 'book'; book: BookState | null; notice: BookNotice | null }
  | { type: 'error'; message: string };

const DEFAULTS: Settings = {
  options: { colorMode: 'CMYK', trimboxFromSlice: true, bleedMm: null, paperFormat: 'auto', ppi: 300, embedImages: true },
  unit: 'mm',
  customPapers: [],
  bleedValue: 3,
  neutralsToK: true,
  autoMethod: 'closest',
  locale: 'en',
  overrides: {},
};

const PPI_CHOICES: Ppi[] = [72, 150, 300];
const INKS = ['C', 'M', 'Y', 'K'];
/** CIEDE2000 above this is a clearly visible difference between screen and print. */
const VISIBLE_DE = 5;

const proofKey = (c: CMYK, hex: string) => `${c.join(',')}|${hex}`;
const post = (pluginMessage: unknown) => parent.postMessage({ pluginMessage }, '*');
const openSite = (event: { preventDefault(): void; currentTarget: HTMLAnchorElement }) => {
  event.preventDefault();
  post({ type: 'open-site', url: event.currentTarget.href.replace(/\/$/, '') });
};

/** Panels before 0.1.2 do not report a version. */
function isOutdated(version = '0') {
  const have = version.split('.').map(Number);
  const need = MIN_PANEL.split('.').map(Number);
  const i = need.findIndex((n, k) => n !== (have[k] || 0));
  return i >= 0 && (have[i] || 0) < need[i];
}

let sessionToken = '';

async function api<T>(route: string, body: unknown): Promise<T> {
  const res = await fetch(`${SERVER}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Manifest-Token': sessionToken },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: T & { ok?: boolean; error?: string };
  try {
    data = JSON.parse(text) as T & { ok?: boolean; error?: string };
  } catch {
    throw new Error(res.ok ? 'invalid JSON' : `HTTP ${res.status}`);
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export function App() {
  const [newPaper, setNewPaper] = useState('A4');
  const [draft, setDraft] = useState({ w: 85, h: 55, name: '' });
  const [landscape, setLandscape] = useState(false);
  const [online, setOnline] = useState(false);
  const [outdated, setOutdated] = useState(false);
  const [selection, setSelection] = useState<{ count: number; names: string[]; pages: PageMeasure[] }>({ count: 0, names: [], pages: [] });
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [book, setBook] = useState<{ book: BookState | null; notice: BookNotice | null }>({ book: null, notice: null });
  const [progress, setProgress] = useState<Progress>({ phase: 'frames' });
  const [log, setLog] = useState<string[]>([]);
  const [pending, setPending] = useState<{ doc: IRDocument; assets: Asset[] } | null>(null);
  const [colors, setColors] = useState<ColorUse[]>([]);
  const [autos, setAutos] = useState<Record<string, AutoColor>>({});
  const [proofs, setProofs] = useState<Record<string, Proof>>({});
  const logRef = useRef<HTMLDivElement>(null);
  const settingsRef = useRef(settings);
  const onlineRef = useRef(online);
  const afterExportRef = useRef<(doc: IRDocument, assets: Asset[]) => Promise<void>>(async () => {});
  settingsRef.current = settings;
  onlineRef.current = online;

  const { options, overrides, neutralsToK, autoMethod, locale } = settings;
  const tr = (key: Parameters<typeof t>[1]) => t(locale, key);

  const page = selection.pages[0];
  const catalog = [...PAPERS, ...settings.customPapers];
  const paperById = (id: string) => catalog.find(p => p.id === id);
  const detected = page ? (page.paper ?? detectPaper(page.wMm, page.hMm, settings.customPapers)?.id ?? null) : null;
  const paperName = (id: string) => paperById(id)?.name ?? id;
  const trimPageId = options.trimboxFromSlice && page?.fromTrim ? page.id : null;
  useEffect(() => {
    if (trimPageId) setSettings(s => s.options.bleedMm === null ? s : {
      ...s, options: { ...s.options, bleedMm: null },
    });
  }, [trimPageId]);
  const activePaper = options.paperFormat === 'auto' ? paperById(detected ?? '') : paperById(options.paperFormat);
  const measureW = activePaper?.w ?? page?.wMm ?? 210;
  const measureH = activePaper?.h ?? page?.hMm ?? 297;
  const rec = recommendPpi(measureW, measureH);
  const mixed = new Set(selection.pages.map((p) => p.paper ?? detectPaper(p.wMm, p.hMm, settings.customPapers)?.name ?? 'custom'));
  const formatHint = !page
    ? tr('selectFrame')
    : options.paperFormat === 'auto'
      ? detected
        ? `${tr('detected')}: ${paperName(detected)} · ${formatMm(page.wMm, page.hMm)}${page.fromTrim ? ' (Trimbox)' : ''}${mixed.size > 1 ? ` · ${tr('mixed')} (${[...mixed].join(', ')})` : ''}`
        : `${tr('notIso')} · ${formatMm(page.wMm, page.hMm)}${page.fromTrim ? ' (Trimbox)' : ''} ${tr('pickOrCustom')}`
      : options.paperFormat === 'custom'
        ? `${tr('custom')} · ${formatMm(page.wMm, page.hMm)}`
        : activePaper
          ? detected && detected !== activePaper.id
            ? `${tr('manualPaper')} ${paperName(activePaper.id)}, ${tr('inFigma')} ${detected} ${formatMm(page.wMm, page.hMm)} ${tr('artboardStays')}`
            : `${tr('manualPaper')} ${paperName(activePaper.id)} · ${formatMm(activePaper.w, activePaper.h)}`
          : '';
  const append = (...lines: string[]) => setLog((l) => [...l, ...lines]);
  const update = (patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch }));
  const setOption = (patch: Partial<BuildOptions>) => setSettings((s) => ({ ...s, options: { ...s.options, ...patch } }));

  function effective(hex: string) {
    const o = overrides[hex] ?? {};
    const auto = autos[hex];
    return {
      cmyk: o.cmyk ?? (auto ? autoCmyk(auto, neutralsToK, autoMethod) : ([0, 0, 0, 0] as CMYK)),
      /** Illustrator calculates the values, so they are unknown until it connects. */
      known: !!(o.cmyk || auto),
      spot: o.spot ?? false,
      name: o.name?.trim() || undefined,
      manual: !!o.cmyk,
    };
  }

  function setOverride(hex: string, patch: ColorOverride | null) {
    setSettings((s) => {
      const next = { ...s.overrides };
      if (patch === null) delete next[hex];
      else next[hex] = { ...next[hex], ...patch };
      return { ...s, overrides: next };
    });
  }

  useEffect(() => {
    let misses = 0;
    const ping = async () => {
      try {
        const res = await fetch(`${SERVER}/ping`);
        const data = (await res.json()) as { ok?: boolean; token?: string; version?: string };
        if (!res.ok || !data.ok) throw new Error('panel not ready');
        if (data.token) sessionToken = data.token;
        misses = 0;
        setOutdated(isOutdated(data.version));
        setOnline(true);
      } catch {
        // One missed answer is not a disconnect; it would make the buttons flicker.
        if (++misses > 1) setOnline(false);
      }
    };
    ping();
    const id = setInterval(ping, 2000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    window.onmessage = async (e: MessageEvent<{ pluginMessage?: PluginMessage }>) => {
      const msg = e.data.pluginMessage;
      if (!msg) return;
      if (msg.type === 'selection') setSelection(msg);
      else if (msg.type === 'settings') {
        const s = msg.settings ?? {};
        // Removed option; the 0.1.2 panel would still follow a saved choice and swap fonts.
        if (s.options) delete (s.options as { missingFont?: unknown }).missingFont;
        setSettings({ ...DEFAULTS, ...s, options: { ...DEFAULTS.options, ...s.options, trimboxFromSlice: true }, locale: s.locale === 'sr' ? 'sr' : s.locale === 'en' ? 'en' : DEFAULTS.locale });
        setLoaded(true);
      } else if (msg.type === 'book') {
        setBook(msg);
        setBusy(false);
      } else if (msg.type === 'progress') {
        setProgress(msg);
      } else if (msg.type === 'error') {
        append(`${t(settingsRef.current.locale, 'error')}: ${msg.message}`);
        setBusy(false);
      } else if (msg.type === 'payload') {
        setProgress({ phase: 'colors' });
        await afterExportRef.current(msg.doc, msg.assets);
        setBusy(false);
      } else if (msg.type === 'pdf') {
        const lang = settingsRef.current.locale;
        try {
          const filename = (msg.name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'export') +
            (msg.press ? ' - FOGRA51.pdf' : '.pdf');
          setProgress({ phase: 'merge', done: 0, total: msg.pages.length });
          const bytes = await assemblePdf(msg.pages, done => setProgress(done === msg.pages.length
            ? { phase: 'finish' } : { phase: 'merge', done, total: msg.pages.length }));
          let result = bytes;
          if (msg.press) {
            const report = (done: number) => setProgress({ phase: 'press', done, total: msg.pages.length });
            report(0);
            result = await convertForPress(bytes, report);
          }
          downloadBytes(filename, result, 'application/pdf');
          append(`${t(lang, 'saved')} ${filename}`);
        } catch (e) {
          append(`${t(lang, 'saveFailed')}: ${e instanceof Error ? e.message : String(e)}`);
        } finally { setBusy(false); }
      }
    };
    post({ type: 'ready' });
  }, []);

  useEffect(() => {
    if (!loaded) return;
    const id = setTimeout(() => post({ type: 'save-settings', settings }), 400);
    return () => clearTimeout(id);
  }, [settings, loaded]);

  useEffect(() => {
    logRef.current?.scrollTo(0, logRef.current.scrollHeight);
  }, [log]);

  useEffect(() => {
    if (options.paperFormat !== 'auto' || !page) return;
    const next = recommendPpi(page.wMm, page.hMm).ppi;
    if (next !== options.ppi) setOption({ ppi: next });
  }, [page?.wMm, page?.hMm, options.paperFormat]);

  useEffect(() => {
    if (!pending || !online) return;
    const missing = colors.filter((c) => effective(c.hex).known).map((c) => ({ cmyk: effective(c.hex).cmyk, hex: c.hex })).filter((r) => !(proofKey(r.cmyk, r.hex) in proofs));
    if (!missing.length) return;
    const id = setTimeout(async () => {
      try {
        const res = await api<ConvertResult>('/convert', { proof: missing });
        setProofs((p) => {
          const next = { ...p };
          missing.forEach((r, i) => {
            if (res.proof?.[i]) next[proofKey(r.cmyk, r.hex)] = res.proof[i];
          });
          return next;
        });
      } catch (e) {
        append(`${tr('proofError')}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }, 250);
    return () => clearTimeout(id);
  }, [pending, colors, overrides, neutralsToK, autoMethod, autos, proofs, online]);

  // Illustrator was opened while the review was already on screen: calculate the inks now.
  useEffect(() => {
    if (!online || busy || pending?.doc.options.colorMode !== 'CMYK' || Object.keys(autos).length) return;
    setProgress({ phase: 'colors' });
    setBusy(true);
    prepareColors(pending.doc, pending.assets).finally(() => setBusy(false));
  }, [online]);

  async function afterExport(doc: IRDocument, assets: Asset[]) {
    setPending({ doc, assets });
    setColors(collectColors(doc));
    setAutos({});
    setProofs({});
    if (doc.options.colorMode === 'CMYK') await prepareColors(doc, assets);
    else append(`${doc.artboards.length} artboard(s).`);
  }
  afterExportRef.current = afterExport;

  async function prepareColors(doc: IRDocument, assets: Asset[]) {
    const used = collectColors(doc);
    setColors(used);
    setPending({ doc, assets });
    if (!onlineRef.current) {
      append(`${used.length} ${tr('colorsReady')}`);
      return;
    }
    try {
      const res = await api<ConvertResult>('/convert', { rgb: used.map((c) => c.hex) });
      setAutos(Object.fromEntries((res.rgb ?? []).map((a) => [a.hex, a])));
      append(`${used.length} ${tr('colorsReady')}`);
    } catch (e) {
      append(`${tr('convertError')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function send(doc: IRDocument, assets: Asset[], saveAi: boolean) {
    if (!onlineRef.current) {
      append(tr('sendNeedsPanel'));
      return;
    }
    try {
      assets = assets.map((a) => ({ ...a }));
      const notes = await fitAssetsToPpi(doc, assets, doc.options.ppi ?? 300);
      for (const [i, asset] of assets.entries()) {
        setProgress({ phase: 'upload', done: i, total: assets.length });
        const note = notes.find((n) => n.ref === asset.ref);
        append(`${tr('image')} ${i + 1}/${assets.length}: ${note ? resizeLine(note) : `${(asset.bytes.length / 1e6).toFixed(1)} MB`}`);
        const res = await fetch(`${SERVER}/asset/${asset.ref}`, {
          method: 'POST',
          headers: { 'X-Manifest-Token': sessionToken },
          body: new Blob([asset.bytes as Uint8Array<ArrayBuffer>]),
        });
        if (!res.ok) throw new Error(`upload ${asset.ref}: ${res.status}`);
      }
      append(tr('building'));
      setProgress({ phase: 'build' });
      if (saveAi) append(locale === 'sr' ? 'Izaberi gde da sačuvaš .ai fajl u Illustratoru.' : 'Choose where to save the .ai file in Illustrator.');
      const result = await api<BuildResult>('/build', saveAi ? { ...doc, output: 'save-ai' } : doc);
      if (result.cancelled) {
        append(locale === 'sr' ? 'Čuvanje je otkazano.' : 'Save cancelled.');
        return;
      }
      if (result.saved) append(result.saved);
      else if (saveAi) append(locale === 'sr'
        ? 'Dokument je otvoren u Illustratoru. Ova verzija panela zahteva File → Save As za čuvanje .ai fajla.'
        : 'The document is open in Illustrator. With this panel version, choose File → Save As to save the .ai file.');
      const warnings = [...doc.warnings, ...(result.warnings ?? [])];
      append(`${tr('done')}: ${result.created} ${tr('objects')}`, ...warnings.map((w) => `⚠ ${w}`));
    } catch (e) {
      append(`${tr('error')}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function exportSelection() {
    setProgress({ phase: 'frames', done: 0, total: selection.count });
    setBusy(true);
    setLog([`${tr('exporting')} ${selection.count} ${tr('frames')}`]);
    post({ type: 'export', options: settingsRef.current.options });
  }

  async function deliver(target: 'illustrator' | 'ai' | 'zip') {
    if (!pending) return;
    setProgress({ phase: 'images' });
    setBusy(true);
    try {
      const doc = pending.doc.options.colorMode === 'CMYK' ? applyColors(pending.doc, exportColor) : pending.doc;
      if (target !== 'zip') {
        await send(doc, pending.assets, target === 'ai');
      } else {
        const base = (doc.source.fileName || 'Manifest').replace(/[\\/:*?"<>|]+/g, '-');
        downloadBytes(base + ' - Illustrator.zip', illustratorPackage(doc, pending.assets));
        append(locale === 'sr' ? 'Raspakuj ZIP. U Illustratoru izaberi File → Scripts → Other Script i pokreni Create Illustrator document.jsx.' :
          'Extract the ZIP. In Illustrator choose File → Scripts → Other Script and run Create Illustrator document.jsx.');
      }
    } catch (e) {
      append(`${tr('error')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally { setBusy(false); }
  }

  // Keep the original RGB paint when conversion is unavailable. Illustrator
  // will convert it with its ICC profile on import; never substitute black.
  function exportColor(hex: string) {
    const value = effective(hex);
    return { ...value, cmyk: overrides[hex]?.cmyk || autos[hex] ? value.cmyk : undefined,
      spot: overrides[hex]?.spot };
  }

  function setInk(hex: string, index: number, raw: string) {
    const cmyk = [...effective(hex).cmyk] as CMYK;
    const v = Number(raw);
    cmyk[index] = Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v * 10) / 10)) : 0;
    setOverride(hex, { cmyk });
  }

  const status = (
    <>
    <header className="brand">
      <img className="brand-mark" src={mark} alt="" />
      <div className="brand-title"><strong>Manifest</strong><span> | Figma to Illustrator</span></div>
      <a className="extension-link" href={RELEASES} target="_blank" rel="noreferrer" onClick={openSite}>
        {locale === 'sr' ? 'Preuzmi ekstenziju' : 'Get extension'} ↗
      </a>
    </header>
    <div className="top">
      <div className={`status ${online ? 'on' : 'off'}`}>{online ? tr('online') : tr('offline')}</div>
      <label className="lang">
        <span className="muted">{tr('lang')}</span>
        <select value={locale} onChange={(e) => update({ locale: e.target.value as Locale })}>
          <option value="en">EN</option>
          <option value="sr">SR</option>
        </select>
      </label>
    </div>
    {online && outdated && (
      <div className="notice" role="status">
        <strong>{tr('updateTitle')} {MIN_PANEL}</strong>
        <span>{tr('updateText')}</span>
        <a href={RELEASES} target="_blank" rel="noreferrer" onClick={openSite}>{tr('updateLink')} ↗</a>
      </div>
    )}
    <div className="ppi step-switch" role="radiogroup" aria-label={locale === 'sr' ? 'Korak izvoza' : 'Export step'} data-selected={pending ? 1 : 0}>
      <label className="ppi-option">
        <input type="radio" name="export-step" checked={!pending} disabled={busy} onChange={() => setPending(null)} />
        <span>{locale === 'sr' ? 'Priprema' : 'Prepare'}</span>
      </label>
      <label className="ppi-option">
        <input type="radio" name="export-step" checked={!!pending} disabled={busy || !loaded || (!pending && !selection.count)} onChange={exportSelection} />
        <span>{busy && !pending ? tr('preparing') : locale === 'sr' ? 'Pregled' : 'Review'}</span>
      </label>
    </div>
    </>
  );
  const credit = (
    <div className="credit muted">
      Manifest{' '}
      <a href={SITE} target="_blank" rel="noreferrer" onClick={openSite}>
        by @davidflow.com
      </a>
    </div>
  );
  const logView = (
    <div className={`log ${log.length ? '' : 'empty'}`} ref={logRef} role="log" aria-live="polite">
      {log.map((l, i) => (
        <div key={i}>{l}</div>
      ))}
    </div>
  );
  const sr = locale === 'sr';
  const progressBar = busy && (
    <label className="export-progress">
      <span>{phases[progress.phase][sr ? 1 : 0]} {progress.total ? `(${progress.done}/${progress.total})` : '…'}</span>
      <progress value={progress.done} max={progress.total || 1} />
    </label>
  );
  if (pending) {
    const showColors = pending.doc.options.colorMode === 'CMYK' && colors.length > 0;
    return (
      <div className="app">
        {status}
        {showColors && (
          <>
            <label>
              {tr('autoCmyk')}
              <select value={autoMethod} onChange={(e) => update({ autoMethod: e.target.value as AutoMethod })}>
                <option value="closest">{tr('closest')}</option>
                <option value="icc">{tr('icc')}</option>
              </select>
            </label>
            <div className="row">
              <label className="check">
                <input type="checkbox" checked={neutralsToK} onChange={(e) => update({ neutralsToK: e.target.checked })} />
                {tr('neutralsToK')}
              </label>
              <button
                className="secondary"
                onClick={() => {
                  const next = { ...overrides };
                  colors.forEach((c) => delete next[c.hex]);
                  update({ overrides: next });
                }}
              >
                {tr('allAuto')}
              </button>
            </div>
            {!online && !Object.keys(autos).length && <div className="hint">{tr('inksLater')}</div>}
            <div className="colors">
              {colors.map((c) => {
                const eff = effective(c.hex);
                const proof = proofs[proofKey(eff.cmyk, c.hex)];
                const [cyan, magenta, yellow, black] = eff.cmyk;
                const blackOnly = (eff.manual || !!autos[c.hex]) && !eff.spot && black > 0 && cyan === 0 && magenta === 0 && yellow === 0;
                const shade = Math.round(255 * (1 - black / 100));
                const inkLabel = `${tr('blackInkOnly')} · K ${black}%`;
                return (
                  <div className="color" key={c.hex}>
                    <div className="swatches" title={blackOnly ? inkLabel : tr('figmaToProof')}>
                      <span className="chip" style={{ background: c.hex }} />
                      <span className="arrow">→</span>
                      <span className="chip" style={{ background: blackOnly ? `rgb(${shade}, ${shade}, ${shade})` : proof?.proof ?? 'transparent' }} />
                    </div>
                    <div className="info">
                      <div className="hex">
                        {c.hex} <span className="muted">×{c.count}</span>{' '}
                        {proof && !blackOnly && (
                          <span
                            className={proof.de > VISIBLE_DE ? 'warn' : 'muted'}
                            title={proof.de > VISIBLE_DE ? tr('outOfGamut') : tr('deltaHint')}
                          >
                            {proof.de > VISIBLE_DE ? '⚠ ' : ''}ΔE {proof.de.toFixed(1)}
                          </span>
                        )}
                      </div>
                      {blackOnly && (
                        <small className="muted">{inkLabel}</small>
                      )}
                      <input
                        className="name"
                        placeholder={c.names[0] ?? c.hex}
                        value={overrides[c.hex]?.name ?? ''}
                        onChange={(e) => setOverride(c.hex, { name: e.target.value })}
                      />
                    </div>
                    <div className="inks">
                      {eff.cmyk.map((v, i) => (
                        <label key={i} className={`ink ${eff.manual ? 'manual' : ''}`}>
                          <span>{INKS[i]}</span>
                          <input type="number" min={0} max={100} step={1} value={eff.known ? v : ''} placeholder="–" onChange={(e) => setInk(c.hex, i, e.target.value)} />
                        </label>
                      ))}
                    </div>
                    <div className="tools">
                      <label className="check" title={tr('spotTitle')}>
                        <input type="checkbox" checked={eff.spot} onChange={(e) => setOverride(c.hex, { spot: e.target.checked })} />
                        {tr('spot')}
                      </label>
                      <button className="icon" disabled={!overrides[c.hex]} title={tr('resetAuto')} onClick={() => setOverride(c.hex, null)}>
                        ↺
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
        <section className="export-group">
          <strong>Illustrator</strong>
          {!online && (
            <div className="notice" id="needs-illustrator">
              <span>{tr('connectHint')}</span>
              <a href={RELEASES} target="_blank" rel="noreferrer" onClick={openSite}>{tr('getPanel')} ↗</a>
            </div>
          )}
          <button disabled={busy || !online} aria-describedby={online ? undefined : 'needs-illustrator'} onClick={() => deliver('illustrator')}>
            {tr('sendAi')}
          </button>
          <button className="secondary" disabled={busy || !online} aria-describedby={online ? undefined : 'needs-illustrator'} onClick={() => deliver('ai')}>
            {tr('saveAi')}
          </button>
        </section>
        <section className="export-group">
          <strong>{tr('withoutAi')}</strong>
          <div className="row">
            <button className="secondary grow" disabled={busy} onClick={() => {
              setProgress({ phase: 'pages', done: 0, total: pending.doc.artboards.length });
              setBusy(true);
              setLog([sr ? 'Izvoz PDF-a…' : 'Exporting PDF…']);
              post({ type: 'export-pdf', press: pending.doc.options.colorMode === 'CMYK' });
            }}>{tr('savePdf')}</button>
            <button className="secondary grow" disabled={busy} title={tr('zipTitle')} onClick={() => deliver('zip')}>{tr('saveZip')}</button>
          </div>
          <div className="hint">{pending.doc.options.colorMode === 'CMYK'
            ? (sr ? 'PDF/X-4 · PSO Coated v3 (FOGRA51), premazni papir. PDF konvertuje boje iz Figme. Ručne CMYK i spot vrednosti šalju se u Illustrator.' : 'PDF/X-4 · PSO Coated v3 (FOGRA51), coated stock. PDF converts Figma colors. Manual CMYK and spot values apply to Illustrator transfer.')
            : (sr ? 'PDF koristi RGB boje iz Figme.' : 'PDF uses Figma RGB colors.')}</div>
        </section>
        {progressBar}
        {logView}
        {credit}
      </div>
    );
  }

  const unit = settings.unit;
  const factor = unit === 'in' ? 25.4 : 1;
  const display = (mm: number) => Number((mm / factor).toFixed(unit === 'in' ? 4 : 2));
  const manualSize = newPaper === 'manual-size';
  const savedPaper = settings.customPapers.find(p => p.id === newPaper);
  const validSize = [draft.w, draft.h].every(v => Number.isFinite(v) && v > 0 && v * 72 / 25.4 >= 0.01 && (v + 2 * settings.bleedValue) * 72 / 25.4 <= 100000);
  const duplicate = settings.customPapers.some(p => p.name?.toLowerCase() === draft.name.trim().toLowerCase());
  const groups: [string, PaperSize[]][] = [
    ['ISO A', PAPERS.filter(p => /^A\d/.test(p.id))], ['ISO B', PAPERS.filter(p => /^B\d/.test(p.id))],
    ['ANSI', PAPERS.filter(p => p.id.startsWith('ANSI'))],
    [sr ? 'Ostali formati' : 'Miscellaneous', PAPERS.filter(p => p.group === 'misc')],
    [sr ? 'Moji formati' : 'Custom presets', settings.customPapers],
  ];
  const miscNames: Record<string,string> = { 'Business card': 'Vizitkarta', 'Business card 90': 'Vizitkarta 90', 'DL flyer': 'DL flajer', 'Square invitation': 'Kvadratna pozivnica' };
  const presets = groups.filter(([, papers]) => papers.length).map(([group, papers]) => (
    <optgroup key={group} label={group}>{papers.map(p =>
      <option key={p.id} value={p.id}>{p.name ?? (sr ? miscNames[p.id] : null) ?? p.id}{p.id === 'ANSI A' ? ' (Letter)' : p.id === 'ANSI B' ? ' (Tabloid)' : ''} · {display(p.w)} × {display(p.h)} {unit}</option>)}</optgroup>
  ));
  function savePreset() {
    if (!validSize || !draft.name.trim() || duplicate) return;
    const preset = { ...draft, name: draft.name.trim(), id: 'user-' + Date.now().toString(36) };
    const next = { ...settings, customPapers: [...settings.customPapers, preset] };
    setSettings(next);
    post({ type: 'save-settings', settings: next });
    setNewPaper(preset.id);
    setLandscape(preset.w > preset.h);
  }
  const unitPicker = <select aria-label={locale === 'sr' ? 'Jedinica' : 'Unit'} value={unit} onChange={e => update({ unit: e.target.value === 'in' ? 'in' : 'mm' })}><option>mm</option><option>in</option></select>;
  const manualBleed = options.bleedMm !== null;
  const sides = trimPageId ? page?.bleedMm?.map(mm => display(mm).toLocaleString(locale, { maximumFractionDigits: 4 })) : null;
  const asymmetric = sides?.some(side => side !== sides[0]);
  const bleedLabel = sides
    ? `${locale === 'sr' ? 'Iz Trimbox-a' : 'From Trimbox'} · ${asymmetric ? sides.join(' / ') : sides[0]} ${unit}`
    : page && !page.fromTrim ? (locale === 'sr' ? 'Bez Trimbox-a · 0' : 'No Trimbox · 0') + ' ' + unit : tr('bleedFromFigma');
  return (
    <div className="app">
      {status}

      <details className="print-create">
        <summary>{locale === 'sr' ? 'Novi frejm za štampu' : 'New print frame'}</summary>
        <div className="print-fields">
          <label>{tr('format')}<select value={newPaper} onChange={e => { const id = e.target.value; setNewPaper(id); const p = paperById(id); if (p) setLandscape(p.w > p.h); }}>{presets}<option value="manual-size">{sr ? 'Ručni unos…' : 'Custom size…'}</option></select></label>
          {manualSize && <>
            {(['w', 'h'] as const).map(axis => <label key={axis}>{axis === 'w' ? (sr ? 'Širina' : 'Width') : (sr ? 'Visina' : 'Height')} ({unit})
              <input key={unit} type="number" min={0} step="any" defaultValue={display(draft[axis])} onChange={e => setDraft(d => ({ ...d, [axis]: Number(e.target.value) * factor }))} /></label>)}
            <label>{sr ? 'Naziv preseta' : 'Preset name'}<input value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
            {duplicate && <span className="hint">{sr ? 'Ovaj naziv već postoji.' : 'This preset name is already in use.'}</span>}
            <button className="secondary" disabled={!loaded || !validSize || !draft.name.trim() || duplicate} onClick={savePreset}>{sr ? 'Sačuvaj preset' : 'Save preset'}</button>
          </>}
          {!manualSize && <label>{locale === 'sr' ? 'Orijentacija' : 'Orientation'}<select value={landscape ? 'h' : 'v'} onChange={e => setLandscape(e.target.value === 'h')}><option value="v">{locale === 'sr' ? 'Uspravno' : 'Portrait'}</option><option value="h">{locale === 'sr' ? 'Položeno' : 'Landscape'}</option></select></label>}
          <div className="row"><span>{tr('bleed')}</span><span className="row"><input aria-label="Bleed" className="mm" type="number" min={0} max={100 / factor} step="any" value={display(settings.bleedValue)} onChange={e => update({ bleedValue: Math.min(100, Math.max(0, Number(e.target.value) * factor)) })}/>{unitPicker}</span></div>
          <button disabled={!loaded || (manualSize && !validSize)} onClick={() => { setOption({ trimboxFromSlice: true, bleedMm: null, paperFormat: 'auto' }); post({ type: 'create-frame', paper: newPaper, landscape, size: manualSize ? { ...draft, name: draft.name.trim() || formatMm(draft.w, draft.h) } : savedPaper ? { name: savedPaper.name, w: landscape ? Math.max(savedPaper.w,savedPaper.h) : Math.min(savedPaper.w,savedPaper.h), h: landscape ? Math.min(savedPaper.w,savedPaper.h) : Math.max(savedPaper.w,savedPaper.h) } : undefined, bleed: settings.bleedValue }); }}>{locale === 'sr' ? 'Dodaj frejm' : 'Add frame'}</button>
        </div>
      </details>

      <Versions {...book} sr={sr} busy={busy} request={(message) => {
        if (message.type !== 'book-read') {
          setProgress({ phase: message.type === 'book-create' ? 'version' : 'frames' });
          setBusy(true);
        }
        post(message);
      }} />

      <div className="selection-card"><span className="eyebrow">{locale === 'sr' ? 'SELEKCIJA' : 'YOUR SELECTION'}</span><strong>{selection.count ? `${selection.count} ${locale === 'sr' ? 'frame-ova spremno' : 'frames ready'}` : locale === 'sr' ? 'Izaberi frame u Figmi' : 'Select a frame in Figma'}</strong><span title={selection.names.join(', ')}>{selection.names.join(' · ') || (locale === 'sr' ? 'Izaberi postojeći frejm ili dodaj novi iznad.' : 'Select an existing frame or add one above.')}</span></div>

      <strong>{sr ? 'Podešavanja izvoza' : 'Export settings'}</strong>
      <label>
        {tr('colorMode')}
        <select value={options.colorMode} onChange={(e) => setOption({ colorMode: e.target.value as BuildOptions['colorMode'] })}>
          <option value="CMYK">{tr('cmykPrint')}</option>
          <option value="RGB">{tr('rgb')}</option>
        </select>
      </label>
      <label>
        {tr('bleed')}
        <span className="row">
          <select value={manualBleed ? 'manual' : 'auto'} onChange={(e) => setOption({ bleedMm: e.target.value === 'manual' ? settings.bleedValue : null })}>
            <option value="auto">{bleedLabel}</option>
            <option value="manual">{tr('bleedManual')}</option>
          </select>
          {manualBleed && (
            <>
              <input
                className="mm"
                type="number"
                min={0}
                max={100 / factor}
                step="any"
                value={display(options.bleedMm ?? 0)}
                onChange={(e) => {
                  const mm = Math.min(100, Math.max(0, Number(e.target.value) * factor || 0));
                  setSettings((s) => ({ ...s, bleedValue: mm, options: { ...s.options, bleedMm: mm } }));
                }}
              />
            </>
          )}
          {unitPicker}
        </span>
      </label>

      {!manualBleed && sides && (selection.count > 1 || asymmetric) && (
        <div className="hint">
          {selection.count > 1 && (locale === 'sr' ? 'Bleed dokumenta određuje prvi frejm. ' : 'The first frame sets the document bleed. ')}
          {asymmetric &&
            (locale === 'sr' ? 'Gore / desno / dole / levo' : 'Top / right / bottom / left')}
        </div>
      )}

      <label>
        {tr('format')}
        <select
          value={options.paperFormat}
          onChange={(e) => {
            const paperFormat = e.target.value;
            const p = paperFormat === 'auto' ? paperById(detected ?? '') : paperById(paperFormat);
            const w = p?.w ?? page?.wMm ?? 210;
            const h = p?.h ?? page?.hMm ?? 297;
            setOption({ paperFormat, ppi: recommendPpi(w, h).ppi });
          }}
        >
          <option value="auto">{tr('formatAuto')}</option>
          <option value="custom">{tr('formatCustom')}</option>
          {presets}
        </select>
      </label>
      <div className="hint">{formatHint}</div>

      <div className="ppi-block">
        <div className="row">
          <span>PPI</span>
          <div className="ppi" role="radiogroup" aria-label="PPI" data-selected={PPI_CHOICES.indexOf(options.ppi)}>
            {PPI_CHOICES.map(p => (
              <label className="ppi-option" key={p} title={ppiLabel(locale, p)}>
                <input type="radio" name="print-ppi" checked={options.ppi === p}
                  aria-label={`${p} PPI · ${ppiLabel(locale, p)}${p === rec.ppi ? ' · ' + tr('recommended') : ''}`}
                  onChange={() => setOption({ ppi: p })} />
                <span>{p}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="hint">
          {tr(rec.kind === 'large' ? 'ppiLargeReason' : 'ppiCloseReason')} {tr('photosHint')}
          {options.ppi !== rec.ppi && options.ppi === 72 ? ` ${tr('ppi72Warn')}` : ''}
        </div>
      </div>

      <label>
        {tr('text')}
        <select
          value={options.outlineText ? 'outline' : 'live'}
          onChange={(e) => setOption({ outlineText: e.target.value === 'outline' })}
        >
          <option value="live">{tr('textLive')}</option>
          <option value="outline">{tr('textOutline')}</option>
        </select>
      </label>
      <div className="hint">{tr(options.outlineText ? 'textOutlineHint' : 'textLiveHint')}</div>
      <label className="check">
        <input type="checkbox" checked={options.embedImages} onChange={(e) => setOption({ embedImages: e.target.checked })} />
        {tr('embedImages')}
      </label>

      <button disabled={!loaded || busy || !selection.count} onClick={exportSelection}>
        {busy ? tr('preparing') : sr ? 'Dalje →' : 'Next →'}
      </button>
      {progressBar}
      {logView}
      {credit}
    </div>
  );
}
