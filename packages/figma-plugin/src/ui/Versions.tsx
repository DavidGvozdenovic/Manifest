import { useEffect, useMemo, useState } from 'react';
import { childrenOf, isLeaf, planBook, type BookNotice, type BookProblem, type BookState } from '../book-plan';

export type BookRequest =
  | { type: 'book-read' | 'book-link' | 'book-update' }
  | { type: 'book-create'; name: string; off: string[] };

interface Props {
  book: BookState | null;
  notice: BookNotice | null;
  sr: boolean;
  busy: boolean;
  request: (message: BookRequest) => void;
}

function problemText(p: BookProblem, sr: boolean) {
  if (p.code === 'font') return sr ? `Brojevi ${p.detail} nisu upisani jer Figma nema njihov font.` : `Numbers ${p.detail} were not written because Figma does not have their font.`;
  if (p.code === 'no-row') return sr ? `Nove strane nemaju svoj red u sadržaju: ${p.detail}.` : `New pages have no row of their own in the contents: ${p.detail}.`;
  return sr ? 'Redovi u sadržaju nisu istim redom kao strane. Premesti ih ručno.' : 'Rows in the contents are not in page order. Move them by hand.';
}

function noticeText(n: BookNotice, sr: boolean) {
  switch (n.code) {
    case 'linked': return sr ? `Povezano: ${n.rows} redova sadržaja, ${n.pages} strana.` : `Linked: ${n.rows} rows, ${n.pages} pages.`;
    case 'created': return sr ? `„${n.name}“ je spremna (${n.pages} str.) i selektovana. Klikni Dalje za izvoz.` : `“${n.name}” is ready (${n.pages} pages) and selected. Click Next to export.`;
    case 'updated': return sr ? `Promenjenih brojeva: ${n.changed}. Uklonjenih redova: ${n.removed}.` : `Numbers changed: ${n.changed}. Rows removed: ${n.removed}.`;
    case 'no-toc': return sr ? 'Nema sadržaja na ovoj Figma stranici. Svaki red treba da bude okvir sa naslovom i brojem strane.' : 'No table of contents on this Figma page. Each row must be a frame with a title and a page number.';
    case 'stale': return sr ? 'Brojevi se ne slažu sa redosledom strana. Poveži sadržaj na originalu u kom su brojevi tačni.' : 'Numbers do not match the page order. Link the original, where they are correct.';
    case 'empty': return sr ? 'Izaberi bar jedan projekat.' : 'Choose at least one project.';
    default: return `${sr ? 'Greška' : 'Error'}: ${n.detail ?? ''}`;
  }
}

export function Versions({ book, notice, sr, busy, request }: Props) {
  const [name, setName] = useState('');
  const [nameMissing, setNameMissing] = useState(false);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const entries = book?.entries ?? [];
  const identity = entries.map((e) => e.key).join();
  useEffect(() => setOff(new Set()), [identity]);
  const plan = useMemo(() => (book ? planBook(book, off) : null), [book, off]);
  const leaves = entries.filter((_, i) => isLeaf(entries, i));

  const setMany = (keys: string[], on: boolean) => setOff((s) => {
    const next = new Set(s);
    keys.forEach((k) => (on ? next.delete(k) : next.add(k)));
    return next;
  });
  const under = (i: number) => (isLeaf(entries, i) ? [entries[i].key] : childrenOf(entries, i).filter((k) => isLeaf(entries, k)).map((k) => entries[k].key));
  /** Sections start closed; a heading that only holds sections starts open. */
  const isOpen = (i: number) => open.has(entries[i].key) !== childrenOf(entries, i).some((k) => !isLeaf(entries, k));
  const hidden = new Set<number>();
  entries.forEach((_, i) => { if (!isLeaf(entries, i) && !isOpen(i)) childrenOf(entries, i).forEach((k) => hidden.add(k)); });

  function create() {
    const client = name.trim();
    setNameMissing(!client);
    if (client) request({ type: 'book-create', name: client, off: [...off] });
  }

  const box = (keys: string[], label: string) => {
    const on = keys.filter((k) => !off.has(k)).length;
    return (
      <label className="check">
        <input type="checkbox" checked={on === keys.length} disabled={busy}
          ref={(el) => { if (el) el.indeterminate = on > 0 && on < keys.length; }}
          onChange={(e) => setMany(keys, e.target.checked)} />
        <span>{label}</span>
      </label>
    );
  };

  return (
    <details className="print-create" onToggle={(e) => { if (e.currentTarget.open) request({ type: 'book-read' }); }}>
      <summary>{sr ? 'Verzija za klijenta' : 'Client version'}</summary>
      <div className="print-fields">
        {!book && <>
          <span>{sr ? 'Otvori stranicu sa celim dokumentom. Manifest pročita brojeve iz sadržaja i zapamti koji red vodi na koju stranu.' : 'Open the page with the full document. Manifest reads the numbers in the contents and remembers which row leads to which page.'}</span>
          <button disabled={busy} onClick={() => request({ type: 'book-link' })}>{sr ? 'Poveži sadržaj' : 'Link contents'}</button>
        </>}
        {book && plan && <>
          <label>{sr ? 'Klijent' : 'Client'}
            <input type="text" value={name} aria-invalid={nameMissing} aria-describedby="version-name-error" onChange={(e) => { setName(e.target.value); setNameMissing(false); }} />
          </label>
          <span id="version-name-error" className="warn" aria-live="polite">{nameMissing ? (sr ? 'Upiši ime klijenta.' : 'Enter the client name.') : ''}</span>
          {book.versions.length > 0 && (
            <label>{sr ? 'Raniji izbor' : 'Earlier choice'}
              <select value="" disabled={busy} onChange={(e) => {
                const saved = book.versions.find((v) => v.name === e.target.value);
                if (!saved) return;
                setName(saved.name);
                setNameMissing(false);
                setOff(new Set(leaves.filter((l) => !saved.on.includes(l.key)).map((l) => l.key)));
              }}>
                <option value="">{sr ? 'Izaberi…' : 'Choose…'}</option>
                {book.versions.map((v) => <option key={v.name} value={v.name}>{v.name}</option>)}
              </select>
            </label>
          )}
          <div className="book-list">
            <div className="book-row">{box(leaves.map((l) => l.key), sr ? 'Sve' : 'All')}<span className="muted">{sr ? 'Strana' : 'Page'}</span></div>
            {entries.map((e, i) => !hidden.has(i) && (
              <div className="book-row" key={e.key + i} style={{ paddingLeft: e.level * 16 }}>
                {box(under(i), e.title)}
                {!isLeaf(entries, i) && (
                  <button className="icon" aria-expanded={isOpen(i)} aria-label={`${sr ? 'Projekti' : 'Projects'}: ${e.title}`}
                    onClick={() => setOpen((s) => { const next = new Set(s); if (!next.delete(e.key)) next.add(e.key); return next; })}>
                    {isOpen(i) ? '▾' : '▸'}
                  </button>
                )}
                <span className="book-number">{plan.numbers[i] ?? '–'}</span>
              </div>
            ))}
          </div>
          <button disabled={busy || !plan.kept.some(Boolean)} onClick={create}>
            {sr ? `Napravi verziju (${plan.total} str.)` : `Create version (${plan.total} pages)`}
          </button>
          <span className="hint">{sr ? 'Kopira izabrane strane na novu Figma stranicu. Original ostaje isti.' : 'Copies the chosen pages to a new Figma page. The original stays as it is.'}</span>
          <div className="row">
            <button className="secondary grow" disabled={busy} title={sr ? 'Posle ručnog brisanja, dodavanja ili premeštanja strana' : 'After you delete, add or move pages by hand'}
              onClick={() => request({ type: 'book-update' })}>{sr ? 'Ažuriraj brojeve' : 'Update numbers'}</button>
            <button className="secondary grow" disabled={busy} title={sr ? 'Ponovo pročitaj brojeve iz sadržaja' : 'Read the numbers in the contents again'}
              onClick={() => request({ type: 'book-link' })}>{sr ? 'Poveži ponovo' : 'Link again'}</button>
          </div>
        </>}
        <div aria-live="polite">
          {notice && <div className="notice">
            <span>{noticeText(notice, sr)}</span>
            {'problems' in notice && notice.problems.map((p) => <span key={p.code}>⚠ {problemText(p, sr)}</span>)}
          </div>}
        </div>
      </div>
    </details>
  );
}
