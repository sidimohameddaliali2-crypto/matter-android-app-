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

export const returnEvidence = acquisition => ({ eventId: nanoid(), acquisition });

// Only a server response containing an exception receipt confirms that ops has it.
export const hasBagExceptions = response => [response?.bagExceptions, response?.data?.bagExceptions]
  .some(items => Array.isArray(items) && items.length > 0);
// HTTP success only confirms transport. An explicitly open collection keeps
// its original evidence and review receipt until the server closes the stop.
export const collectionReviewResponse = (proof, response) => proof?.type === 'bag_collection' &&
  (response?.collectionOpen === true || response?.data?.collectionOpen === true || hasBagExceptions(response)) ? response : null;
export const bagReviewResponse = error => error?.response?.status === 409 && hasBagExceptions(error.response.data)
  ? error.response.data : null;

export default { isBagCode, toBagResourceId, toBagScanCode };
