// Coarse device info for the "your devices" screen and the session_started
// analytics event. No fingerprinting: just a readable label and a type.
export function deviceType(ua = navigator.userAgent): 'mobile' | 'tablet' | 'desktop' {
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'tablet';
  if (/Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test(ua)) return 'mobile';
  if (/Android/i.test(ua)) return 'tablet';
  return 'desktop';
}

export function deviceLabel(ua = navigator.userAgent): string {
  const os =
    /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'Mac'
    : /CrOS/.test(ua) ? 'Chromebook'
    : /Linux/.test(ua) ? 'Linux'
    : 'Device';
  const browser =
    /Edg\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'browser';
  return `${os} · ${browser}`;
}

// Safari (iPhone, iPad and Mac) clears a website's stored data after 7 days
// without a visit, which signs people out. An app added to the Home Screen
// or Dock keeps its own storage, so suggest that. Returns null elsewhere.
export function safariStayHint(ua = navigator.userAgent): string | null {
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const isSafari = /Safari\//.test(ua) && !/Chrome\/|CriOS|FxiOS|EdgiOS|Edg\/|OPR\//.test(ua);
  if (standalone || !isSafari) return null;
  const mobile = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  return mobile
    ? 'Safari signs you out of sites you haven’t opened for a week. To stay signed in, tap Share → Add to Home Screen and open Secret Santa from there.'
    : 'Safari signs you out of sites you haven’t opened for a week. To stay signed in, choose File → Add to Dock and open Secret Santa from there.';
}
