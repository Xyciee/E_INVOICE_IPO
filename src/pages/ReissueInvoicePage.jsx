import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, Download, ExternalLink, Search } from 'lucide-react';
import { useNotify } from '../context/NotificationContext';
import { errorText, formatDateTime } from '../services/odooService';
import {
  downloadWaybillSoftCopy,
  fetchDocumentDetails,
  fetchDocumentsRegister,
  fetchOrderDraft,
  normalizeDocumentRecord,
  reissueInvoice
} from '../services/scanService';
import WaybillTicket from '../components/WaybillTicket';
import './pages.css';
import './odoo.css';
import './reissue.css';

/*
 * Reissue an invoice in the customer's name (2026-12-18; backend CLAUDE.md §4.9).
 *   GET  /api/documents?q=             find the invoice by invoice number, order ID or waybill
 *   POST /api/invoices/<id>/reissue    (issue_credit_note: Accounting, IT) full credit note + new invoice, in one step
 * An issued invoice is never changed: it is cancelled and a new one is issued with the same items and amounts.
 *
 * The backend answers the same request_ref with the same documents, so sending a request again is safe. It also means
 * changed details must never go out under a ref that may already have been used: when the answer to a request is lost,
 * the dialog only offers to send the very same request again.
 */

const DEFAULT_REASON = 'Buyer asked for an invoice in their name';
const PLATFORM_NAMES = { shopee: 'Shopee', lazada: 'Lazada', tiktok: 'TikTok', odoo: 'Odoo' };
const platformLabel = (p) => PLATFORM_NAMES[String(p || '').toLowerCase()] || p || '—';
const digitsOf = (v) => String(v || '').replace(/\D/g, '');

function newRequestRef() {
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }).replace(/-/g, '');
  const random = Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => b.toString(16).padStart(2, '0')).join('');
  return `REQ-${day}-${random.toUpperCase()}`;
}

/** The database's own rules (invoicing.reissue_invoice), checked while typing: {errors, tin, branch}. */
function checkBuyer(form) {
  const errors = {};
  const tinDigits = digitsOf(form.tin);
  const branchDigits = digitsOf(form.branch);
  let tin = '';
  let branch = '';
  if (!form.name.trim()) errors.name = "Enter the customer's registered name.";
  if (!form.reason.trim()) errors.reason = 'Enter a reason.';
  if (form.tin.trim()) {
    if (/[^\d\s-]/.test(form.tin) || ![9, 12, 14].includes(tinDigits.length)) {
      errors.tin = 'A TIN has 9 digits, like 123-456-789. The branch code may follow it.';
    } else if (/^0{9}/.test(tinDigits)) {
      errors.tin = 'Leave the TIN empty when the customer has none.';
    } else {
      tin = tinDigits.slice(0, 9);
      branch = (tinDigits.slice(9) || branchDigits || '0').padStart(5, '0');
      if (!form.address.trim()) errors.address = 'A customer with a TIN needs a registered address.';
    }
  }
  if (form.branch.trim() && tinDigits.length <= 9) {
    if (!form.tin.trim()) errors.branch = 'A branch code needs a TIN.';
    else if (/\D/.test(form.branch.trim()) || ![3, 5].includes(branchDigits.length)) {
      errors.branch = 'A branch code has 3 or 5 digits.';
    }
  }
  return { errors, tin, branch };
}

/** Why this invoice cannot be reissued here, or null: {text, openQuery?, openLabel?}. */
function blockedReason(data, orderStatus) {
  const doc = data.document;
  if (data.replaced_by) {
    return {
      text: `Invoice ${doc.document_number} was already replaced by ${data.replaced_by.invoice_number}. Reissue ` +
        `${data.replaced_by.invoice_number} instead.`,
      openQuery: data.replaced_by.invoice_number,
      openLabel: `Open ${data.replaced_by.invoice_number}`
    };
  }
  if (String(doc.platform).toLowerCase() === 'odoo') {
    return { text: "This invoice comes from Odoo. Correct the customer's details in Odoo instead." };
  }
  if ((data.credit_notes || []).length > 0) {
    const numbers = data.credit_notes.map((c) => c.document_number).filter(Boolean).join(', ');
    return { text: `This invoice already has a credit note${numbers ? ` (${numbers})` : ''}. Ask the accountant what to do.` };
  }
  if (['cancelled', 'returned'].includes(orderStatus)) {
    return { text: `This order is now ${orderStatus}. It needs a credit note, not a new invoice (see Credit Notes).` };
  }
  return null;
}

export default function ReissueInvoicePage({ hint }) {
  const [query, setQuery] = useState(hint?.q || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [matches, setMatches] = useState(null); // more than one invoice found
  const [picked, setPicked] = useState(null); // {data: document response, blocked}
  const [result, setResult] = useState(null); // answer of the reissue
  const latest = useRef(0); // an answer to an older search never replaces a newer one

  const openInvoice = useCallback(async (id, ticket) => {
    const res = await fetchDocumentDetails(id);
    if (ticket !== latest.current) return;
    if (!res?.ok || !res.data?.document) {
      setError(errorText(res, 'The invoice could not be opened. Try again.'));
      return;
    }
    const doc = res.data.document;
    let orderStatus = '';
    if (String(doc.platform).toLowerCase() !== 'odoo') {
      // only to warn before typing: the database checks the order again when the invoice is reissued
      const order = await fetchOrderDraft(doc.platform, doc.store_id, doc.platform_order_id);
      if (ticket !== latest.current) return;
      orderStatus = String(order?.data?.draft?.order_status_standard || '').toLowerCase();
    }
    setMatches(null);
    setPicked({ data: res.data, blocked: blockedReason(res.data, orderStatus) });
  }, []);

  const search = useCallback(async (text) => {
    const q = String(text || '').trim();
    if (!q) return;
    latest.current += 1;
    const ticket = latest.current;
    setQuery(q);
    setBusy(true);
    setError('');
    setMatches(null);
    setPicked(null);
    setResult(null);
    const res = await fetchDocumentsRegister({ q });
    if (ticket !== latest.current) return;
    if (!res.ok) {
      setError(errorText(res, 'The search did not work. Try again.'));
    } else {
      const invoices = (res.data?.results || []).filter((d) => d.doc_type === 'invoice');
      const usable = invoices.filter((d) => !d.replaced_by_number);
      const only = usable.length === 1 ? usable[0] : invoices.length === 1 ? invoices[0] : null;
      if (only) await openInvoice(only.id, ticket);
      else if (invoices.length > 1) setMatches(invoices);
      else setError(`No invoice found for "${q}". Check the number, or the order may not be invoiced yet.`);
    }
    if (ticket === latest.current) setBusy(false);
  }, [openInvoice]);

  const pick = async (id) => {
    latest.current += 1;
    const ticket = latest.current;
    setBusy(true);
    setError('');
    await openInvoice(id, ticket);
    if (ticket === latest.current) setBusy(false);
  };

  // opened from an invoice in the Invoices Tracker
  useEffect(() => {
    if (hint?.q) search(hint.q);
  }, [hint, search]);

  const startOver = () => {
    latest.current += 1;
    setQuery('');
    setBusy(false);
    setError('');
    setMatches(null);
    setPicked(null);
    setResult(null);
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Reissue invoice</h1>
          <p className="page-subtitle">
            For a customer who needs the invoice in their own name. The old invoice is cancelled with a credit note and a
            new one is issued with the same items and amounts.
          </p>
        </div>
      </div>

      {!result && (
        <div className="card-section">
          <form className="reissue-search" onSubmit={(e) => { e.preventDefault(); search(query); }}>
            <label className="reissue-field">
              Invoice number, order ID or waybill
              <input className="odoo-input" value={query} onChange={(e) => setQuery(e.target.value)} maxLength={100}
                autoFocus placeholder="As shown on the customer's invoice or order" />
            </label>
            <button type="submit" className="btn btn-primary" disabled={busy || !query.trim()}>
              <Search size={16} /> {busy ? 'Searching…' : 'Find invoice'}
            </button>
          </form>
          {error && <div className="odoo-banner odoo-banner-bad reissue-gap" role="alert">{error}</div>}
        </div>
      )}

      {matches && (
        <div className="card-section">
          <p className="odoo-muted" style={{ marginTop: 0 }}>More than one invoice matches. Choose the right one.</p>
          <div className="table-responsive">
            <table className="data-table odoo-table">
              <thead>
                <tr><th>Invoice</th><th>Order</th><th>Store</th><th>Issued</th><th className="num">Total</th><th>Action</th></tr>
              </thead>
              <tbody>
                {matches.map((m) => (
                  <tr key={m.id} style={{ cursor: 'default' }}>
                    <td className="reissue-mono">{m.document_number}</td>
                    <td className="reissue-mono">{m.platform_order_id}</td>
                    <td>{platformLabel(m.platform)}<div className="odoo-muted">{m.store_name}</div></td>
                    <td>{formatDateTime(m.issued_at)}</td>
                    <td className="num">₱{m.total_amount}</td>
                    <td>
                      {m.replaced_by_number ? (
                        <span className="odoo-muted">Replaced by {m.replaced_by_number}</span>
                      ) : (
                        <button type="button" className="btn btn-outline" disabled={busy} onClick={() => pick(m.id)}>
                          Choose
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {picked && !result && (
        picked.blocked ? (
          <div className="card-section">
            <InvoiceFacts document={picked.data.document} />
            <div className="odoo-banner odoo-banner-warn reissue-gap" role="alert">
              <div>
                <strong>This invoice cannot be reissued.</strong> {picked.blocked.text}
                {picked.blocked.openQuery && (
                  <div style={{ marginTop: 8 }}>
                    <button type="button" className="btn btn-outline" onClick={() => search(picked.blocked.openQuery)}>
                      {picked.blocked.openLabel}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <ReissueForm key={picked.data.document.id} data={picked.data} onDone={setResult} />
        )
      )}

      {result && <ReissueDone result={result} original={picked?.data.document} onStartOver={startOver} />}
    </div>
  );
}

function InvoiceFacts({ document: doc }) {
  return (
    <dl className="odoo-facts">
      <div><dt>Invoice</dt><dd className="reissue-mono">{doc.document_number}</dd></div>
      <div><dt>Order</dt><dd className="reissue-mono">{doc.platform_order_id}</dd></div>
      <div><dt>Store</dt><dd>{platformLabel(doc.platform)} · {doc.store_name}</dd></div>
      <div><dt>Issued</dt><dd>{formatDateTime(doc.issued_at)}</dd></div>
      <div><dt>Total</dt><dd>₱{doc.total_amount}</dd></div>
    </dl>
  );
}

function Field({ label, help, error, children }) {
  return (
    <label className="reissue-field">
      {label}
      {children}
      {error ? <span className="reissue-error">{error}</span> : help && <span className="reissue-help">{help}</span>}
    </label>
  );
}

function ReissueForm({ data, onDone }) {
  const doc = data.document;
  const normalized = normalizeDocumentRecord(data);
  // an invoice already in a customer's name: start from those details, so a typing mistake is quick to correct
  const named = Boolean(data.printout?.buyer?.show);
  const [form, setForm] = useState(() => ({
    name: (named && doc.buyer_name) || '',
    address: (named && doc.buyer_address) || '',
    tin: (named && data.printout.buyer.tin_branch && doc.buyer_tin) || '',
    branch: (named && data.printout.buyer.tin_branch && doc.buyer_branch_code) || '',
    reason: named ? 'Correction of the buyer details' : DEFAULT_REASON
  }));
  const [requestRef] = useState(newRequestRef); // one per opened form
  const [showErrors, setShowErrors] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const { errors, tin, branch } = checkBuyer(form);
  const shown = showErrors ? errors : {};
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const branchInTin = digitsOf(form.tin).length > 9;

  const review = (e) => {
    e.preventDefault();
    setShowErrors(true);
    if (Object.keys(errors).length === 0) setConfirming(true);
  };

  const payload = {
    request_ref: requestRef,
    buyer_name: form.name.trim(),
    reason: form.reason.trim(),
    ...(form.address.trim() ? { buyer_address: form.address.trim() } : {}),
    ...(tin ? { buyer_tin: tin, buyer_branch_code: branch } : {})
  };
  const previewBuyer = {
    show: true,
    name: form.name.trim(),
    address: form.address.trim(),
    tin_branch: tin ? `${tin}-${branch}` : ''
  };

  return (
    <div className="card-section">
      <InvoiceFacts document={doc} />
      {named && (
        <div className="odoo-banner odoo-banner-info reissue-gap">
          This invoice is already in the name of {doc.buyer_name}. Change what is wrong below.
        </div>
      )}
      <div className="reissue-columns">
        <form onSubmit={review} noValidate>
          <h2 className="card-section-title">Customer details</h2>
          <p className="odoo-muted">Type them exactly as the customer gave them. They are printed on the new invoice.</p>
          <Field label="Registered name (required)" error={shown.name}>
            <input className="odoo-input" value={form.name} onChange={set('name')} maxLength={200} autoComplete="off"
              aria-invalid={Boolean(shown.name)} />
          </Field>
          <Field label="Registered address" error={shown.address} help="Needed when there is a TIN.">
            <textarea className="odoo-input reissue-textarea" rows={3} value={form.address} onChange={set('address')}
              maxLength={500} autoComplete="off" aria-invalid={Boolean(shown.address)} />
          </Field>
          <div className="reissue-pair">
            <Field label="TIN" error={shown.tin} help="Leave empty if the customer has none.">
              <input className="odoo-input" value={form.tin} onChange={set('tin')} maxLength={20} autoComplete="off"
                inputMode="numeric" placeholder="123-456-789" aria-invalid={Boolean(shown.tin)} />
            </Field>
            <Field label="Branch code" error={shown.branch}
              help={branchInTin ? 'Taken from the TIN.' : 'Empty means 00000 (head office).'}>
              <input className="odoo-input" value={branchInTin ? branch : form.branch} onChange={set('branch')}
                maxLength={5} autoComplete="off" inputMode="numeric" placeholder="00000" disabled={branchInTin}
                aria-invalid={Boolean(shown.branch)} />
            </Field>
          </div>
          <Field label="Reason (required)" error={shown.reason}
            help="Goes into the BIR record. Do not write phone numbers or emails here.">
            <input className="odoo-input" value={form.reason} onChange={set('reason')} maxLength={500}
              aria-invalid={Boolean(shown.reason)} />
          </Field>
          <button type="submit" className="btn btn-primary">Check and continue</button>
        </form>
        <div>
          <h2 className="card-section-title">How the new invoice will look</h2>
          <div className="reissue-preview">
            <InvoiceSlip doc={normalized} copyTag="PREVIEW" number="Given when issued" issuedAt="" qr={null}
              printout={{ buyer: previewBuyer, payment_lines: normalized.paymentLines }} />
          </div>
        </div>
      </div>
      {confirming && (
        <ConfirmDialog invoice={doc} payload={payload} tinBranch={previewBuyer.tin_branch}
          onClose={() => setConfirming(false)} onDone={onDone} />
      )}
    </div>
  );
}

function InvoiceSlip({ doc, copyTag, number, issuedAt, qr, printout }) {
  return (
    <WaybillTicket
      platform={doc.platform}
      storeName={doc.storeName}
      copyTag={copyTag}
      invoiceNumber={number}
      issuedAt={issuedAt}
      orderId={doc.orderId}
      lines={doc.lines || []}
      discountAmount={doc.discountAmount || '0.00'}
      vatableSales={doc.vatableSales || '0.00'}
      vatAmount={doc.vatAmount || '0.00'}
      vatExemptSales={doc.vatExemptSales || '0.00'}
      zeroRatedSales={doc.zeroRatedSales || '0.00'}
      totalAmount={doc.totalAmount || '0.00'}
      portalQrSvg={qr}
      printout={printout}
    />
  );
}

function ConfirmDialog({ invoice, payload, tinBranch, onClose, onDone }) {
  const notify = useNotify();
  const [phase, setPhase] = useState('review'); // 'review' | 'sending' | 'unknown' (no clear answer came back)
  const [problem, setProblem] = useState('');
  const sending = useRef(false); // a double click never sends twice

  const send = async () => {
    if (sending.current) return;
    sending.current = true;
    setPhase('sending');
    setProblem('');
    const res = await reissueInvoice(invoice.id, payload);
    sending.current = false;
    if (res.ok && res.data?.invoice?.document) {
      notify.success('Invoice reissued', `New invoice ${res.data.invoice.document.document_number}.`);
      onDone(res.data);
      return;
    }
    // 4xx = refused, nothing was issued. Anything else: it may or may not have been issued.
    if (res.status >= 400 && res.status < 500) {
      setProblem(errorText(res, 'The server refused the request.'));
      setPhase('review');
    } else {
      setPhase('unknown');
    }
  };

  const locked = phase !== 'review';
  return (
    <div className="odoo-modal-backdrop" onClick={() => !locked && onClose()}>
      <div className="odoo-modal reissue-dialog" role="dialog" aria-modal="true" aria-labelledby="reissue-dialog-title"
        onClick={(e) => e.stopPropagation()}>
        <div className="odoo-modal-header">
          <div>
            <h2 className="odoo-modal-title" id="reissue-dialog-title">Reissue invoice {invoice.document_number}?</h2>
            <p className="odoo-modal-subtitle">This cannot be undone. Check the details with the customer first.</p>
          </div>
          <button type="button" className="odoo-close" onClick={onClose} disabled={locked} aria-label="Close">&times;</button>
        </div>
        <div className="odoo-modal-body">
          {problem && (
            <div className="odoo-banner odoo-banner-bad" role="alert">
              <div><strong>Nothing was issued.</strong> {problem}</div>
            </div>
          )}
          {phase === 'unknown' && (
            <div className="odoo-banner odoo-banner-warn" role="alert">
              <div>
                <strong>No clear answer from the server.</strong> The new invoice may already be issued. Press Try again:
                it sends the same request and never makes a second invoice.
              </div>
            </div>
          )}
          <dl className="odoo-facts reissue-confirm">
            <div><dt>Registered name</dt><dd>{payload.buyer_name}</dd></div>
            <div><dt>Address</dt><dd>{payload.buyer_address || 'None'}</dd></div>
            <div><dt>TIN - Branch</dt><dd className="reissue-mono">{tinBranch || 'None'}</dd></div>
            <div><dt>Reason</dt><dd>{payload.reason}</dd></div>
          </dl>
          <ul className="reissue-steps">
            <li>Invoice {invoice.document_number} is cancelled in full with a credit note.</li>
            <li>A new invoice for ₱{invoice.total_amount} is issued in this name, with its own number.</li>
          </ul>
        </div>
        <div className="odoo-modal-footer">
          <button type="button" className="btn btn-outline" onClick={onClose} disabled={locked}>Go back</button>
          <button type="button" className="btn btn-primary" onClick={send} disabled={phase === 'sending'}>
            {phase === 'sending' ? 'Reissuing…' : phase === 'unknown' ? 'Try again' : 'Reissue invoice'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ReissueDone({ result, original, onStartOver }) {
  const notify = useNotify();
  const doc = normalizeDocumentRecord(result.invoice);
  const url = result.invoice.portal_url;

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(url);
      notify.success('Link copied', 'Paste it in the chat with the customer.');
    } catch {
      notify.danger('Could not copy', 'Select the link on the screen and copy it by hand.');
    }
  };

  return (
    <div className="card-section">
      <div className="odoo-banner odoo-banner-ok" role="status">
        <div>
          <strong>Done. The new invoice is {result.invoice.document.document_number}.</strong>{' '}
          {original?.document_number || 'The old invoice'} was cancelled by credit note{' '}
          {result.credit_note.document.document_number}.
        </div>
      </div>
      <div className="reissue-columns">
        <div>
          <h2 className="card-section-title">Send it to the customer</h2>
          <p className="odoo-muted">
            The app does not send it for you. Send the link or the image, for example in the shop chat. The QR code on the
            old slip now also leads to the new invoice.
          </p>
          {url ? (
            <>
              <div className="reissue-link">{url}</div>
              <div className="reissue-actions">
                <button type="button" className="btn btn-primary" onClick={copyLink}><Copy size={16} /> Copy link</button>
                <a className="btn btn-outline" href={url} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={16} /> Open as the customer
                </a>
              </div>
            </>
          ) : (
            <div className="odoo-banner odoo-banner-warn">The online invoice page is not set up, so there is no link. Tell IT.</div>
          )}
          <div className="reissue-actions">
            <button type="button" className="btn btn-outline" onClick={() => downloadWaybillSoftCopy({ ...doc, issuedAt: formatDateTime(doc.issuedAt) })}>
              <Download size={16} /> Download image
            </button>
            <button type="button" className="btn btn-secondary" onClick={onStartOver}>Reissue another</button>
          </div>
        </div>
        <div className="reissue-preview">
          <InvoiceSlip doc={doc} copyTag="ORIGINAL" number={doc.documentNumber} issuedAt={formatDateTime(doc.issuedAt)}
            qr={doc.portalQrSvg} printout={doc.printout} />
        </div>
      </div>
    </div>
  );
}
