const PAYMENT_METHODS = Object.freeze([
  'UPI',
  'CREDIT_CARD',
  'DEBIT_CARD',
  'NET_BANKING',
  'WALLET',
  'OTHER',
]);

const VALID_PAYMENT_METHOD_SET = new Set(PAYMENT_METHODS);

const PAYMENT_DETAILS_FIELDS = {
  upiId: { type: String, trim: true },
  upiApp: { type: String, trim: true },
  cardLast4: { type: String, trim: true },
  cardNetwork: { type: String, trim: true },
  bankName: { type: String, trim: true },
  walletName: { type: String, trim: true },
  transactionRef: { type: String, trim: true },
};

function normalizePaymentMethod(method) {
  if (!method) return undefined;
  const norm = String(method).trim().toUpperCase().replace(/[-\s]+/g, '_');
  return VALID_PAYMENT_METHOD_SET.has(norm) ? norm : 'OTHER';
}

function sanitizePaymentDetails(details = {}) {
  if (!details || typeof details !== 'object') return undefined;
  const sanitized = {};
  if (details.upiId) sanitized.upiId = String(details.upiId).trim();
  if (details.upiApp) sanitized.upiApp = String(details.upiApp).trim().toUpperCase();
  if (details.cardLast4) {
    const digits = String(details.cardLast4).replace(/\D/g, '');
    if (digits.length >= 4) sanitized.cardLast4 = digits.slice(-4);
  }
  if (details.cardNetwork) {
    sanitized.cardNetwork = String(details.cardNetwork).trim().toUpperCase();
  }
  if (details.bankName) sanitized.bankName = String(details.bankName).trim();
  if (details.walletName) sanitized.walletName = String(details.walletName).trim();
  if (details.transactionRef) sanitized.transactionRef = String(details.transactionRef).trim();
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function extractPaymentInput(body = {}) {
  const safeBody = body && typeof body === 'object' ? body : {};
  const paymentMethod = safeBody.paymentMethod || safeBody.method || safeBody.payment?.method;
  const nested = safeBody.paymentDetails || safeBody.payment || {};
  const paymentDetails = {
    upiId: nested.upiId ?? safeBody.upiId,
    upiApp: nested.upiApp ?? safeBody.upiApp,
    cardLast4: nested.cardLast4 ?? safeBody.cardLast4,
    cardNetwork: nested.cardNetwork ?? safeBody.cardNetwork,
    bankName: nested.bankName ?? safeBody.bankName,
    walletName: nested.walletName ?? safeBody.walletName,
    transactionRef: nested.transactionRef ?? safeBody.transactionRef,
  };
  return { paymentMethod, paymentDetails };
}

function buildPaymentSnapshot(paymentTx, fallbackCurrency = 'INR') {
  if (!paymentTx) return null;
  let snapshotStatus = 'PENDING';
  if (paymentTx.status === 'REFUNDED') {
    snapshotStatus = 'REFUNDED';
  } else if (paymentTx.status === 'CAPTURED') {
    snapshotStatus = 'CAPTURED';
  } else if (paymentTx.status === 'FAILED') {
    snapshotStatus = 'FAILED';
  }

  return {
    transactionId: paymentTx._id,
    paymentId: paymentTx.gatewayPaymentId,
    orderId: paymentTx.gatewayOrderId,
    gateway: paymentTx.gateway,
    method: paymentTx.paymentMethod || 'OTHER',
    status: snapshotStatus,
    amount: paymentTx.amount,
    currency: paymentTx.currency || fallbackCurrency,
    upiId: paymentTx.paymentDetails?.upiId,
    upiApp: paymentTx.paymentDetails?.upiApp,
    cardLast4: paymentTx.paymentDetails?.cardLast4,
    cardNetwork: paymentTx.paymentDetails?.cardNetwork,
    bankName: paymentTx.paymentDetails?.bankName,
    walletName: paymentTx.paymentDetails?.walletName,
    transactionRef: paymentTx.paymentDetails?.transactionRef,
    paidAt: paymentTx.paidAt || (snapshotStatus === 'CAPTURED' ? new Date() : undefined),
  };
}

module.exports = {
  PAYMENT_METHODS,
  PAYMENT_DETAILS_FIELDS,
  normalizePaymentMethod,
  sanitizePaymentDetails,
  extractPaymentInput,
  buildPaymentSnapshot,
};
