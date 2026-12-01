import type { Platform } from '../../shared/production-api.js';

export interface CookieLike {
  name: string;
  value: string;
  domain?: string;
  expirationDate?: number;
}

export interface PlatformSessionSpec {
  platform: Platform;
  displayName: string;
  rootDomain: string;
  homeUrl: string;
  loginUrl: string;
  authCookieNames: readonly string[];
  idCookieNames: readonly string[];
  nameCookieNames: readonly string[];
}

export const PLATFORM_SPECS: Record<Platform, PlatformSessionSpec> = {
  facebook: {
    platform: 'facebook',
    displayName: 'Facebook',
    rootDomain: 'facebook.com',
    homeUrl: 'https://www.facebook.com/',
    loginUrl: 'https://www.facebook.com/login/',
    authCookieNames: ['c_user', 'xs'],
    idCookieNames: ['i_user', 'c_user'],
    nameCookieNames: ['c_name', 'name', 'user_name', 'username'],
  },
  threads: {
    platform: 'threads',
    displayName: 'Threads',
    rootDomain: 'threads.com',
    homeUrl: 'https://www.threads.com/',
    loginUrl: 'https://www.threads.com/login',
    authCookieNames: ['sessionid', 'ds_user_id'],
    idCookieNames: ['ds_user_id'],
    nameCookieNames: ['ds_user', 'username', 'user_name'],
  },
};

export function platformSessionSpec(platform: Platform): PlatformSessionSpec {
  return PLATFORM_SPECS[platform];
}

function activePlatformCookies(platform: Platform, cookies: CookieLike[], now = Date.now() / 1000): CookieLike[] {
  const root = platformSessionSpec(platform).rootDomain;
  return cookies.filter(cookie => {
    const domain = cookie.domain?.replace(/^\./, '') || '';
    return (domain === root || domain === 'www.' + root) && cookie.value.length > 0 &&
      (cookie.expirationDate === undefined || cookie.expirationDate > now);
  });
}

// Only main sees cookie values; the collector also checks server login/challenge responses.
export function hasAuthenticationCookies(platform: Platform, cookies: CookieLike[], now = Date.now() / 1000): boolean {
  const names = new Set(activePlatformCookies(platform, cookies, now).map(cookie => cookie.name));
  return platformSessionSpec(platform).authCookieNames.every(name => names.has(name));
}

export interface CookieAccountIdentity {
  accountId: string | null;
  accountName: string | null;
  source: 'COOKIE_NAME' | 'COOKIE_ID' | null;
}

function cleanIdentityValue(raw: string): string | null {
  let decoded = raw;
  try { decoded = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { /* keep raw */ }
  const normalized = decoded.replace(/^["']|["']$/g, '').normalize('NFC').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized || normalized === 'local-test' || normalized === 'null' || normalized === 'undefined') return null;
  return normalized.slice(0, 80);
}

export function extractCookieAccountIdentity(platform: Platform, cookies: CookieLike[], now = Date.now() / 1000): CookieAccountIdentity | null {
  const active = activePlatformCookies(platform, cookies, now);
  const spec = platformSessionSpec(platform);
  const names = new Set(active.map(cookie => cookie.name));
  if (!spec.authCookieNames.every(name => names.has(name))) return null;

  const values = new Map<string, string>();
  for (const cookie of active) {
    if (!values.has(cookie.name)) values.set(cookie.name, cookie.value);
  }

  let accountId: string | null = null;
  for (const idName of spec.idCookieNames) {
    const raw = values.get(idName);
    const cleaned = raw ? cleanIdentityValue(raw) : null;
    if (cleaned) { accountId = cleaned; break; }
  }

  for (const nameKey of spec.nameCookieNames) {
    const raw = values.get(nameKey);
    const cleaned = raw ? cleanIdentityValue(raw) : null;
    if (cleaned) {
      const accountName = platform === 'threads' && !cleaned.startsWith('@') && !/\s/.test(cleaned)
        ? ('@' + cleaned).slice(0, 80)
        : cleaned;
      return { accountId, accountName, source: 'COOKIE_NAME' };
    }
  }

  if (accountId) {
    return { accountId, accountName: `${spec.displayName} #${accountId}`.slice(0, 80), source: 'COOKIE_ID' };
  }

  return { accountId: null, accountName: null, source: null };
}

export function accountIdentityScript(platform: Platform, accountId?: string | null): string {
  const idLiteral = JSON.stringify(accountId ?? null);
  if (platform === 'facebook') {
    return `(() => {
      const clean = v => typeof v === 'string' ? v.replace(/\\s+/g, ' ').trim() : '';
      const bad = new Set(['facebook', 'home', 'trang chủ', 'profile', 'trang cá nhân', 'menu', 'log in', 'đăng nhập']);
      const valid = v => { const s = clean(v); return s && s.length <= 80 && !bad.has(s.toLowerCase()) ? s : null; };
      const scripts = [...document.querySelectorAll('script')];
      for (const script of scripts) {
        const text = script.textContent || '';
        if (!text) continue;
        if (text.includes('CurrentUserInitialData')) {
          const match = /CurrentUserInitialData[\\s\\S]{0,600}?"NAME"\\s*:\\s*"((?:\\\\.|[^"\\\\]){1,160})"/.exec(text);
          if (match) {
            try { const parsed = valid(JSON.parse('"' + match[1] + '"')); if (parsed) return parsed; } catch {}
          }
        }
        if (script.type === 'application/json' && text.includes('"viewer"')) {
          try {
            const stack = [JSON.parse(text)];
            let steps = 0;
            while (stack.length && steps++ < 4000) {
              const cur = stack.pop();
              if (!cur || typeof cur !== 'object') continue;
              if (cur.viewer && typeof cur.viewer === 'object' && cur.viewer.actor && typeof cur.viewer.actor.name === 'string') {
                const name = valid(cur.viewer.actor.name);
                if (name) return name;
              }
              if (Array.isArray(cur)) for (const item of cur) stack.push(item);
              else for (const val of Object.values(cur)) if (val && typeof val === 'object') stack.push(val);
            }
          } catch {}
        }
      }
      const navLinks = document.querySelectorAll('[role="navigation"] a[href*="/profile.php"], [role="banner"] a[href*="/profile.php"]');
      for (const link of navLinks) {
        const candidate = valid(link.getAttribute('aria-label') || link.textContent || '');
        if (candidate) return candidate;
      }
      return null;
    })()`;
  }
  return `(() => {
    const targetId = ${idLiteral};
    const clean = v => typeof v === 'string' ? v.replace(/\\s+/g, ' ').trim() : '';
    const formatThreads = (fullName, username) => {
      const handle = clean(username).replace(/^@+/, '');
      const full = clean(fullName);
      if (!handle) return full && full.length <= 80 ? full : null;
      const at = '@' + handle;
      if (full && full.toLowerCase() !== handle.toLowerCase() && full.toLowerCase() !== at.toLowerCase()) {
        const combined = full + ' (' + at + ')';
        return combined.length <= 80 ? combined : at.slice(0, 80);
      }
      return at.slice(0, 80);
    };
    const scripts = [...document.querySelectorAll('script[type="application/json"], script')];
    for (const script of scripts) {
      const text = script.textContent || '';
      if (!text || (!text.includes('PolarisViewer') && !text.includes('"viewer"') && (!targetId || !text.includes(targetId)))) continue;
      if (script.type === 'application/json') {
        try {
          const stack = [JSON.parse(text)];
          let steps = 0;
          while (stack.length && steps++ < 5000) {
            const cur = stack.pop();
            if (!cur || typeof cur !== 'object') continue;
            const viewer = cur.PolarisViewer || cur.viewer;
            if (viewer && typeof viewer === 'object' && typeof viewer.username === 'string') {
              const formatted = formatThreads(viewer.full_name || viewer.name || '', viewer.username);
              if (formatted) return formatted;
            }
            if (targetId && typeof cur.username === 'string' && [cur.pk, cur.id, cur.user_id, cur.strong_id__].some(v => String(v || '') === targetId)) {
              const formatted = formatThreads(cur.full_name || cur.name || '', cur.username);
              if (formatted) return formatted;
            }
            if (Array.isArray(cur)) for (const item of cur) stack.push(item);
            else for (const val of Object.values(cur)) if (val && typeof val === 'object') stack.push(val);
          }
        } catch {}
      }
    }
    const navLinks = document.querySelectorAll('nav a[href^="/@"], header a[href^="/@"], [role="navigation"] a[href^="/@"]');
    for (const link of navLinks) {
      const href = link.getAttribute('href') || '';
      const match = /^\\/@([A-Za-z0-9._]{1,60})(?:[/?#]|$)/.exec(href);
      if (match) return ('@' + match[1]).slice(0, 80);
    }
    return null;
  })()`;
}
