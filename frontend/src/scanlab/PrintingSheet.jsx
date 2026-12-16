import { useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { labPrintings } from '../utils/clientScan';
import { cardPriceText } from '../utils/formatPrice';
import { loadPrintings, optionFoil, unitPrice } from './printing.mjs';

export function LabArt({ card }) {
  const [failed, setFailed] = useState(null);
  return card.image_url && failed !== card.image_url
    ? <img key={card.image_url} src={card.image_url} alt="" loading="lazy" crossOrigin="anonymous" onError={() => setFailed(card.image_url)} />
    : <span className="lab-no-art">{card.unavailable ? 'Unavailable' : 'No art'}</span>;
}

// One mount per opening, even when the new sheet is for the same title.
// No request writes to the tray. Only the user's click commits metadata.
export default function PrintingSheet({ opened, onPick, onClose, t }) {
  const selected = useRef(null);
  const [options, setOptions] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    let active = true;
    loadPrintings(opened, ctl.signal, labPrintings).catch(() => []).then((cards) => {
      clearTimeout(timer);
      if (!active) return;
      setOptions(cards.length ? cards : (opened.choose || []).map((c) => ({ ...c, unavailable: true })));
    });
    return () => { active = false; clearTimeout(timer); ctl.abort(); };
  }, [opened, attempt]);

  // A user pick may be far down the list. Reveal that specific printing
  // on reopen, without focusing or marking the first option by default.
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' });
  }, [options]);

  const missing = options && (!options.length || options.some((c) => c.unavailable));
  const label = t(opened.needsChoice ? 'fastscan.choosePrinting' : 'fastscan.changePrinting');
  return (
    <div className="fs-sheet-backdrop" onClick={onClose}>
      <div className="fs-sheet glass-panel lab-printings" role="dialog" aria-modal="true" aria-label={label}
        onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }} onClick={(e) => e.stopPropagation()}>
        <div className="fs-sheet-head">
          <div>
            <div className="fs-tray-title">
              {options?.find((c) => !c.unavailable)?.name || opened.card.name || t('fastscan.nameUnavailable')}
            </div>
            <div className="fs-card-meta">{label}{options ? ` · ${options.length}` : ''}</div>
          </div>
          <button type="button" className="fs-ghost" autoFocus onClick={onClose} aria-label={t('fastscan.dismiss')}><X size={16} /></button>
        </div>
        {missing && <div className="lab-print-error" role="status">
          Some catalog details are unavailable.
          <button type="button" className="fs-ghost" onClick={() => { setOptions(null); setAttempt(attempt + 1); }}>Retry</button>
        </div>}
        {options == null ? <div className="fs-tray-empty">{t('fastscan.loadingPrintings')}</div> : (
          <ul className="fs-cards fs-sheet-grid">
            {options.map((card) => {
              const current = !opened.needsChoice && card.id === opened.card.id;
              const foil = optionFoil(opened, card);
              const price = unitPrice(card, foil);
              const code = String(card.set_id).toUpperCase();
              return (
                <li key={card.id} ref={current ? selected : null} className={`fs-card${current ? ' is-current' : ''}`}>
                  <button type="button" className="fs-print" disabled={!!card.unavailable} aria-pressed={current}
                    onClick={() => onPick(card, options)}>
                    <div className="fs-card-art">
                      <LabArt card={card} />
                      {current && <span className="fs-card-badge"><Check size={14} /></span>}
                    </div>
                    <div className="fs-card-name">{card.set_name || code}</div>
                    <div className="fs-card-meta">{code} · #{card.number}</div>
                    {!card.unavailable && price != null && <div className="lab-quote">{foil ? `${t('fastscan.foil')} · ` : ''}{cardPriceText(card, price, 'USD')}</div>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
