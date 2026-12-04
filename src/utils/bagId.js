// Single source of truth for bag QR-code parsing/normalization.
//
// Bag QR codes are printed/displayed as `BAG_XXXX`, but the REST API's bag
// resource id uses `BAG-XXXX` (e.g. `/bags/BAG-0042/return`). This
// underscore<->hyphen conversion used to be reimplemented slightly
// differently in bagService, QRScannerScreen and BagReturnScreen — a drift
// risk if any one of the three fell out of sync with the others.

import { nanoid } from '@reduxjs/toolkit';

const sanitize = (value) => (value ?? '').toString().trim().toUpperCase();

export const isBagCode = value => {
  const code = sanitize(value);
  return code.length <= 160 && /^BAG[-_][A-Z]?\d{4,}$/.test(code) && /[1-9]/.test(code);
};

// Canonical REST resource id format (hyphen) — use for any bagService/API call.
export const toBagResourceId = (value) => sanitize(value).replace(/^BAG_/, 'BAG-');

// Canonical scan/display code format (underscore) — matches the literal QR text.
export const toBagScanCode = (value) => sanitize(value).replace(/^BAG-/, 'BAG_');

export const bagAcquisition = method => method === 'qr'
  ? { method, scannedAt: new Date().toISOString() }
  : { method: 'manual' };

const hasRecordedTime = value => typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value));

// Stamp a new acquisition once, when the driver records it. A manual entry is
// not a camera scan; its time describes the saved entry, not verified custody.
export const returnEvidence = acquisition => ({
  eventId: nanoid(), acquisition,
  ...(acquisition?.method === 'qr' && hasRecordedTime(acquisition.scannedAt)
    ? { occurredAt: acquisition.scannedAt, occurredAtSource: 'qr_scan' }
    : acquisition?.method === 'manual'
      ? { occurredAt: new Date().toISOString(), occurredAtSource: 'manual_entry' }
      : {}),
});

// Do not rewrite legacy evidence or replace its clock with the reconnect time.
// An older manual draft may have no acquisition clock. Its queue timestamp is
// the first known submission time, and is explicitly labelled as such.
export const returnClockForReplay = (data, queuedAt) => {
  // Preserve an explicit malformed value too: the server must reject it rather
  // than receiving a substituted clock that hides the original bad evidence.
  if (data?.occurredAt != null && data.occurredAt !== '') return {
    occurredAt: data.occurredAt,
    ...(data.occurredAtSource && { occurredAtSource: data.occurredAtSource }),
  };
  if (data?.acquisition?.method === 'qr' && hasRecordedTime(data.acquisition.scannedAt)) return {
    occurredAt: data.acquisition.scannedAt, occurredAtSource: 'qr_scan',
  };
  return hasRecordedTime(queuedAt) ? { occurredAt: queuedAt, occurredAtSource: 'queue_submission' } : {};
};

// Only a server response containing an exception receipt confirms that ops has it.
export const hasBagExceptions = response => Array.isArray(response?.bagExceptions) && response.bagExceptions.length > 0;
export const bagReviewResponse = error => error?.response?.status === 409 && (hasBagExceptions(error.response.data) ||
  (error.response.data?.collectionOpen === true && error.response.data?.data?.delivery?.collectionDetails?.syncReview?.eventId))
  ? error.response.data : null;

export default { isBagCode, toBagResourceId, toBagScanCode };
