/**
 * Authentication Module for Frontend
 * Handles user session, login/logout, and server-verified credit checks
 */

const Auth = {
  _fetch: (path, options) => {
    return typeof apiFetch === 'function' ? apiFetch(path, options) : fetch(path, options);
  },

  isLoggedIn: () => {
    return localStorage.getItem('token') !== null;
  },

  getCurrentUser: () => {
    const user = localStorage.getItem('user');
    try {
      return user ? JSON.parse(user) : null;
    } catch (_) {
      return null;
    }
  },

  getToken: () => {
    return localStorage.getItem('token');
  },

  updateUserInfo: async () => {
    const token = Auth.getToken();
    const userInfo = document.getElementById('userInfo');
    const userName = document.getElementById('userName');
    const userCredits = document.getElementById('userCredits');
    const logoutBtn = document.getElementById('logoutBtn');
    const loginBtn = document.getElementById('loginBtn');

    if (!token) {
      userInfo?.classList.add('hidden');
      logoutBtn?.classList.add('hidden');
      loginBtn?.classList.remove('hidden');
      return;
    }

    try {
      const response = await Auth._fetch('/api/auth/me', {
        headers: {
          Authorization: `Bearer ${token}`
        }
      });

      if (response.ok) {
        const user = await response.json();
        localStorage.setItem('user', JSON.stringify(user));

        if (userName) userName.textContent = user.name;
        if (userCredits) {
          if (user.lifetime_access === 1) {
            userCredits.textContent = 'Lifetime';
          } else if (user.trial_active) {
            const rawEnd = user.trial_ends_at ? String(user.trial_ends_at) : '';
            const endIso = rawEnd.includes('T') ? rawEnd : `${rawEnd.replace(' ', 'T')}Z`;
            const daysLeft = Math.max(1, Math.ceil((Date.parse(endIso) - Date.now()) / (24 * 60 * 60 * 1000)));
            userCredits.textContent = `🎉 Free Plan (${daysLeft}d left)`;
          } else {
            userCredits.textContent = `${Number(user.credits).toFixed(2).replace(/\.00$/, '')} credits`;
          }
        }
        userInfo?.classList.remove('hidden');
        logoutBtn?.classList.remove('hidden');
        loginBtn?.classList.add('hidden');
      } else if (response.status === 401 || response.status === 403) {
        Auth.logout(false);
      }
    } catch (error) {
      console.error('Failed to refresh user info:', error);
    }
  },

  logout: (redirect = true) => {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    if (redirect) {
      window.location.href = 'auth.html';
    } else {
      document.getElementById('userInfo')?.classList.add('hidden');
      document.getElementById('logoutBtn')?.classList.add('hidden');
      document.getElementById('loginBtn')?.classList.remove('hidden');
    }
  },

  canGenerateBarcode: async (barcodeType, count = 1) => {
    const token = Auth.getToken();
    if (!token) return false;

    try {
      const response = await Auth._fetch('/api/barcode/check-credits', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ barcodeType, count })
      });

      if (response.status === 401 || response.status === 403) {
        Auth.logout(false);
        return false;
      }

      const data = await response.json();
      return Boolean(data.canGenerate);
    } catch (error) {
      console.error('Failed to check credits:', error);
      return false;
    }
  },

  deductCredits: async (barcodeType, count = 1) => {
    const token = Auth.getToken();
    if (!token) return { success: false, reason: 'unauthenticated' };

    try {
      const response = await Auth._fetch('/api/barcode/deduct-credits', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ barcodeType, count })
      });

      if (response.status === 401 || response.status === 403) {
        Auth.logout(false);
        return { success: false, reason: 'unauthenticated' };
      }

      const data = await response.json();
      if (response.ok && data.success) {
        await Auth.updateUserInfo();
        return { success: true, ...data };
      }
      return {
        success: false,
        reason: response.status === 402 ? 'insufficient_credits' : 'error',
        ...data
      };
    } catch (error) {
      console.error('Failed to deduct credits:', error);
      return { success: false, reason: 'network_error' };
    }
  },

  /**
   * Authorizes and atomically deducts credits on the server before any export/copy/print/batch action.
   */
  requireCreditsAndDeduct: async (barcodeType = 'regular', count = 1) => {
    if (!Auth.isLoggedIn()) {
      Auth.showPaymentRequired(barcodeType, count, true);
      return false;
    }

    const result = await Auth.deductCredits(barcodeType, count);
    if (result.success) {
      return true;
    }

    if (result.reason === 'unauthenticated') {
      Auth.showPaymentRequired(barcodeType, count, true);
      return false;
    }

    if (result.reason === 'network_error') {
      alert('Unable to verify credits with the server. Please check your connection and try again.');
      return false;
    }

    Auth.showPaymentRequired(barcodeType, count, false, result.requiredCredits);
    return false;
  },

  showPaymentRequired: (barcodeType, count = 1, needsLogin = false, requiredCreditsOverride = null) => {
    const unitCreditCosts = {
      regular: 1,
      dl_pdf417: 2,
      encoding: 0.97
    };
    const unitKesCosts = {
      regular: 150,
      dl_pdf417: 300,
      encoding: 150
    };

    const creditsNeeded =
      requiredCreditsOverride !== null
        ? requiredCreditsOverride
        : Math.round((unitCreditCosts[barcodeType] || 1) * count * 100) / 100;
    const kesEstimate = (unitKesCosts[barcodeType] || 150) * count;

    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = `
      <div class="modal-content">
        <div class="modal-header">
          <h3><i class="ri-money-dollar-circle-line"></i> ${needsLogin ? 'Login Required' : 'Credits Required'}</h3>
          <button class="close-modal-btn" type="button" aria-label="Close"><i class="ri-close-line"></i></button>
        </div>
        <div class="modal-body">
          ${
            needsLogin
              ? `<p>Please log in or create an account to export, copy, print, or batch-generate barcodes.</p>`
              : `<p>This action requires <strong>${creditsNeeded} credit${creditsNeeded === 1 ? '' : 's'}</strong> (~KES ${kesEstimate.toLocaleString()}).</p>`
          }
          <p>Available plans:</p>
          <ul>
            <li><strong>🎉 New Year Offer:</strong> 7-day free trial for new accounts</li>
            <li><strong>Basic Pack:</strong> KES 450 for 3 credits (packs up to KES 4,000)</li>
            <li><strong>Lifetime Access:</strong> KES 4,500 one-time payment for unlimited access</li>
          </ul>
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline close-action-btn" type="button">Cancel</button>
          ${
            needsLogin
              ? `<button class="btn btn-primary go-auth-btn" type="button">Login / Sign Up</button>`
              : `<button class="btn btn-primary go-pricing-btn" type="button">View Pricing</button>`
          }
        </div>
      </div>
    `;

    document.documentElement.classList.add('modal-open');
    document.body.classList.add('modal-open');
    document.body.appendChild(modal);

    const onKeyDown = (e) => {
      if (e.key === 'Escape') removeModal();
    };
    const removeModal = () => {
      document.removeEventListener('keydown', onKeyDown);
      modal.remove();
      if (!document.querySelector('.modal-overlay:not(.hidden), .modal-backdrop:not(.hidden)')) {
        document.documentElement.classList.remove('modal-open');
        document.body.classList.remove('modal-open');
      }
    };

    document.addEventListener('keydown', onKeyDown);
    modal.querySelector('.close-modal-btn')?.addEventListener('click', removeModal);
    modal.querySelector('.close-action-btn')?.addEventListener('click', removeModal);
    modal.querySelector('.go-auth-btn')?.addEventListener('click', () => {
      localStorage.setItem('redirectAfterLogin', window.location.pathname.split('/').pop() || 'index.html');
      window.location.href = 'auth.html';
    });
    modal.querySelector('.go-pricing-btn')?.addEventListener('click', () => {
      window.location.href = 'pricing.html';
    });
    modal.addEventListener('click', (e) => {
      if (e.target === modal) removeModal();
    });

    (modal.querySelector('.go-auth-btn') || modal.querySelector('.go-pricing-btn') || modal.querySelector('.close-modal-btn'))?.focus();
  }
};

document.addEventListener('DOMContentLoaded', () => {
  Auth.updateUserInfo();

  document.getElementById('loginBtn')?.addEventListener('click', () => {
    window.location.href = 'auth.html';
  });

  document.getElementById('logoutBtn')?.addEventListener('click', () => {
    Auth.logout(true);
  });
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = Auth;
}
