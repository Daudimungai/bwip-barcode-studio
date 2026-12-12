/**
 * Frontend Runtime Configuration & API Helper
 *
 * Uses same-origin ('') on localhost or when served directly from Render,
 * and points to the Render backend when hosted on GitHub Pages (or another static host).
 * Can also be overridden via <meta name="api-base-url" content="https://..."> or window.API_BASE_URL.
 */
(function (global) {
  const DEFAULT_REMOTE_API = 'https://bwip-barcode-studio.onrender.com';

  const metaApiBase = document
    .querySelector('meta[name="api-base-url"]')
    ?.getAttribute('content')
    ?.trim();

  const host = global.location ? global.location.hostname : '';
  const isSameOriginHost =
    !host ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === 'bwip-barcode-studio.onrender.com';

  const fallbackBase = isSameOriginHost ? '' : DEFAULT_REMOTE_API;
  const configuredBase = (metaApiBase || global.API_BASE_URL || fallbackBase).replace(/\/+$/, '');

  function apiUrl(path) {
    if (/^https?:\/\//i.test(path)) return path;
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return configuredBase ? `${configuredBase}${normalizedPath}` : normalizedPath;
  }

  function apiFetch(path, options) {
    return fetch(apiUrl(path), options);
  }

  global.BWIP_CONFIG = {
    API_BASE_URL: configuredBase
  };
  global.apiUrl = apiUrl;
  global.apiFetch = apiFetch;
})(window);
