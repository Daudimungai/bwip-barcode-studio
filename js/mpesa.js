/**
 * M-Pesa Payment Verification Module (Browser)
 * Calls the backend Daraja verification endpoint using the user's JWT token.
 */

let mpesaPaymentHistory = JSON.parse(localStorage.getItem('mpesa_payment_history') || '[]');

function initMpesaModule() {
  loadSavedPaymentDetails();

  document.getElementById('verifyMpesaBtn')?.addEventListener('click', verifyMpesaPayment);
  document.getElementById('scanMpesaBtn')?.addEventListener('click', scanMpesaSMS);
  document.getElementById('clearMpesaHistoryBtn')?.addEventListener('click', clearMpesaHistory);

  ['mpesaPaybill', 'mpesaAccount', 'mpesaAmount', 'mpesaPhone'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', savePaymentDetails);
  });

  renderMpesaHistory();
}

function loadSavedPaymentDetails() {
  const saved = JSON.parse(localStorage.getItem('mpesa_payment_details') || '{}');
  if (saved.paybill && document.getElementById('mpesaPaybill')) {
    document.getElementById('mpesaPaybill').value = saved.paybill;
  }
  if (saved.account && document.getElementById('mpesaAccount')) {
    document.getElementById('mpesaAccount').value = saved.account;
  }
  if (saved.amount && document.getElementById('mpesaAmount')) {
    document.getElementById('mpesaAmount').value = saved.amount;
  }
  if (saved.phone && document.getElementById('mpesaPhone')) {
    document.getElementById('mpesaPhone').value = saved.phone;
  }
}

function savePaymentDetails() {
  const details = {
    paybill: document.getElementById('mpesaPaybill')?.value || '',
    account: document.getElementById('mpesaAccount')?.value || '',
    amount: document.getElementById('mpesaAmount')?.value || '',
    phone: document.getElementById('mpesaPhone')?.value || ''
  };
  localStorage.setItem('mpesa_payment_details', JSON.stringify(details));
}

async function verifyMpesaPayment() {
  const transactionCode = document.getElementById('mpesaTransactionCode')?.value?.trim().toUpperCase();
  const paybill = document.getElementById('mpesaPaybill')?.value?.trim();
  const account = document.getElementById('mpesaAccount')?.value?.trim();
  const phone = document.getElementById('mpesaPhone')?.value?.trim() || '';

  const token = localStorage.getItem('token');
  if (!token) {
    showVerificationResult('error', 'Authentication Required', 'Please log in before verifying an M-Pesa payment.');
    return;
  }

  if (!transactionCode || !/^[A-Z0-9]{10}$/.test(transactionCode)) {
    showVerificationResult(
      'error',
      'Invalid Transaction Code',
      'Please enter a valid 10-character M-Pesa transaction code (letters and numbers only).'
    );
    return;
  }

  if (!paybill) {
    showVerificationResult('error', 'Missing Paybill', 'Please enter the Paybill number.');
    return;
  }

  showVerificationResult('loading', 'Verifying Payment', 'Querying M-Pesa verification service...');

  try {
    const fetcher = typeof apiFetch === 'function' ? apiFetch : fetch;
    const response = await fetcher('/api/mpesa/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        transactionCode,
        paybill,
        account,
        phone
      })
    });

    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(result.error || 'Failed to verify payment');
    }

    handleVerificationResult(result, transactionCode);
  } catch (error) {
    showVerificationResult(
      'error',
      'Verification Failed',
      error.message || 'Unable to verify payment. Please try again.'
    );
  }
}

function handleVerificationResult(result, transactionCode) {
  if (result.success || result.ResponseCode === '0') {
    showVerificationResult(
      'success',
      'Payment Verified Successfully',
      `Transaction Code: ${escapeMpesaHtml(transactionCode)}<br>
       Amount: KES ${escapeMpesaHtml(String(result.amount || 'N/A'))}<br>
       Phone: ${escapeMpesaHtml(String(result.phone || 'N/A'))}<br>
       Date: ${escapeMpesaHtml(new Date(result.date || Date.now()).toLocaleString())}`
    );

    addToMpesaHistory({
      transactionCode,
      amount: result.amount,
      phone: result.phone,
      date: result.date || new Date().toISOString(),
      status: 'Verified'
    });
  } else {
    showVerificationResult(
      'error',
      'Payment Verification Failed',
      escapeMpesaHtml(result.error || result.errorMessage || 'Transaction not found or invalid')
    );
  }
}

function showVerificationResult(status, title, messageHtml) {
  const resultCard = document.getElementById('mpesaVerificationResult');
  const statusIcon = document.getElementById('statusIcon');
  const statusTitle = document.getElementById('statusTitle');
  const statusMessage = document.getElementById('statusMessage');
  const transactionDetails = document.getElementById('transactionDetails');

  resultCard?.classList.remove('hidden');

  if (status === 'loading') {
    statusIcon.innerHTML = '<i class="ri-loader-4-line ri-spin"></i>';
    statusIcon.className = 'status-icon loading';
  } else if (status === 'success') {
    statusIcon.innerHTML = '<i class="ri-checkbox-circle-line"></i>';
    statusIcon.className = 'status-icon success';
  } else {
    statusIcon.innerHTML = '<i class="ri-error-warning-line"></i>';
    statusIcon.className = 'status-icon error';
  }

  statusTitle.textContent = title;
  statusMessage.innerHTML = messageHtml;
  transactionDetails.innerHTML = '';
}

function scanMpesaSMS() {
  alert('SMS scanning requires native app permissions. Please manually enter the transaction code from your M-Pesa SMS.');
}

function addToMpesaHistory(payment) {
  mpesaPaymentHistory.unshift({
    ...payment,
    timestamp: Date.now()
  });

  if (mpesaPaymentHistory.length > 50) {
    mpesaPaymentHistory.pop();
  }

  localStorage.setItem('mpesa_payment_history', JSON.stringify(mpesaPaymentHistory));
  renderMpesaHistory();
}

function renderMpesaHistory() {
  const grid = document.getElementById('mpesaHistoryGrid');
  if (!grid) return;

  if (mpesaPaymentHistory.length === 0) {
    grid.innerHTML = `
      <div class="empty-state">
        <i class="ri-money-dollar-circle-line"></i>
        <p>No payment verifications yet</p>
      </div>`;
    return;
  }

  grid.innerHTML = mpesaPaymentHistory
    .map(
      (payment) => `
      <div class="mpesa-history-item">
        <div class="mpesa-history-code">${escapeMpesaHtml(payment.transactionCode)}</div>
        <div class="mpesa-history-meta">KES ${escapeMpesaHtml(String(payment.amount || 'N/A'))} &bull; ${escapeMpesaHtml(payment.status)}</div>
      </div>`
    )
    .join('');
}

function clearMpesaHistory() {
  if (confirm('Clear local M-Pesa verification history?')) {
    mpesaPaymentHistory = [];
    localStorage.removeItem('mpesa_payment_history');
    renderMpesaHistory();
  }
}

function escapeMpesaHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { initMpesaModule };
}
