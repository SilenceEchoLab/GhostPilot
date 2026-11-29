/**
 * Risk Detection Rule Library — detects anti-bot challenges, CAPTCHAs,
 * slider verifications, and blocking login walls across real-world sites
 * (especially Boss直聘 zhipin.com, GeeTest, Tencent, Aliyun, Cloudflare).
 *
 * Read-only detection ONLY: never interacts with or bypasses any challenge.
 */

export interface RiskMatch {
  reason: string;
  ruleId: string;
  url: string;
}

interface UrlRiskRule {
  id: string;
  reason: string;
  hostPattern?: RegExp;
  urlPattern: RegExp;
}

interface DomRiskRule {
  id: string;
  reason: string;
  hostPattern?: RegExp;
  selectors: string[];
  /** When false, skips visibility checks (used for explicit [data-wb-risk] marker). */
  requireVisible?: boolean;
}

const ZHIPIN_HOST_RE = /(^|\.)zhipin\.com$/i;

const URL_RISK_RULES: readonly UrlRiskRule[] = [
  {
    id: "zhipin_url_verify_slider",
    reason: "zhipin_verify_slider",
    hostPattern: ZHIPIN_HOST_RE,
    urlPattern: /\/web\/user\/safe\/verify-slider/i,
  },
  {
    id: "zhipin_url_passport_verify",
    reason: "zhipin_security_verify",
    hostPattern: ZHIPIN_HOST_RE,
    urlPattern: /(\/web\/passport\/zp\/verify\.html|[?&]_security_check=)/i,
  },
  {
    id: "zhipin_url_security_verify",
    reason: "zhipin_security_verify",
    hostPattern: ZHIPIN_HOST_RE,
    urlPattern: /(\/web\/common\/error\/security|\/safe\/verify|\/verify-slider)/i,
  },
  {
    id: "generic_url_captcha",
    reason: "captcha_challenge",
    urlPattern: /\/(captcha|verify-slider|security-check|punish)\b/i,
  },
];

const DOM_RISK_RULES: readonly DomRiskRule[] = [
  // Boss直聘 (zhipin.com) specific rules (including live #9 verify.html signatures)
  {
    id: "zhipin_dom_slider",
    reason: "zhipin_captcha_slider",
    hostPattern: ZHIPIN_HOST_RE,
    selectors: [
      ".verify-slider-wrap",
      ".verify-slider-box",
      ".page-verify",
      ".verify-container",
      "#verifyMsg",
      ".verify-message",
      ".security-check-wrap",
      "#nc_1_n1z",
      ".nc-container .nc_scale",
      ".btn_slide",
    ],
    requireVisible: true,
  },
  {
    id: "zhipin_dom_geetest_inputs",
    reason: "zhipin_geetest_verify",
    hostPattern: ZHIPIN_HOST_RE,
    selectors: [
      'input[name="geetest_challenge"]',
      'input[name="geetest_validate"]',
      'input[name="geetest_seccode"]',
    ],
    requireVisible: false,
  },
  {
    id: "zhipin_dom_login_wall",
    reason: "zhipin_login_wall",
    hostPattern: ZHIPIN_HOST_RE,
    selectors: [
      ".boss-login-dialog",
      ".login-dialog-wrapper",
      ".login-dialog-wrap",
      ".dialog-wrap .sign-form",
      ".sign-wrap-v2 .login-register-content",
    ],
    requireVisible: true,
  },

  // GeeTest (slider / click-verify — widely used on Boss直聘 & Chinese sites)
  {
    id: "geetest_dom",
    reason: "geetest_captcha",
    selectors: [
      ".geetest_holder",
      ".geetest_panel",
      ".geetest_popup_box",
      ".geetest_wind",
      ".geetest_captcha",
      'iframe[src*="geetest"]',
    ],
    requireVisible: true,
  },

  // Tencent Captcha (TCaptcha)
  {
    id: "tencent_captcha_dom",
    reason: "tencent_captcha",
    selectors: [
      "#tcaptcha_transform_dy",
      "#tcaptcha_iframe",
      ".tcaptcha-transform",
      'iframe[src*="t.captcha.qq.com"]',
      'iframe[src*="captcha.gtimg.com"]',
    ],
    requireVisible: true,
  },

  // Aliyun Captcha / NoCaptcha / Baxia
  {
    id: "aliyun_captcha_dom",
    reason: "aliyun_captcha",
    selectors: [
      "#nc_1_wrapper",
      ".nc-container .nc_scale",
      "#aliyunCaptcha-window-popup",
      ".baxia-dialog",
      "#baxia-punish",
      'iframe[src*="captcha.alicdn.com"]',
    ],
    requireVisible: true,
  },

  // Cloudflare Turnstile / Challenge
  {
    id: "cloudflare_challenge_dom",
    reason: "cloudflare_challenge",
    selectors: [
      "#challenge-running",
      "#cf-challenge-running",
      ".cf-turnstile",
      'iframe[src*="challenges.cloudflare.com"]',
    ],
    requireVisible: true,
  },

  // Google reCAPTCHA / hCaptcha
  {
    id: "recaptcha_hcaptcha_dom",
    reason: "captcha_challenge",
    selectors: [
      'iframe[src*="google.com/recaptcha"]',
      ".g-recaptcha",
      'iframe[src*="hcaptcha.com"]',
      ".h-captcha",
    ],
    requireVisible: true,
  },

  // Generic visible slider / click-verify modal overlays
  {
    id: "generic_verify_modal_dom",
    reason: "captcha_slider",
    selectors: [
      '[class*="captcha-modal"]',
      '[class*="verify-modal"]',
      '[class*="slide-verify"]',
      '[id*="captcha-box"]',
    ],
    requireVisible: true,
  },
];

function extractHost(url: string): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isRiskElementVisible(el: Element): boolean {
  if (el.hasAttribute?.("hidden")) return false;

  const win = el.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  if (win && typeof win.getComputedStyle === "function") {
    try {
      const style = win.getComputedStyle(el);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse" ||
        (style.opacity !== "" && parseFloat(style.opacity) === 0)
      ) {
        return false;
      }
    } catch {
      // fall through
    }
  } else {
    // Fallback for lightweight mock DOMs without getComputedStyle
    const inlineStyle = (el as HTMLElement).style;
    if (
      inlineStyle &&
      (inlineStyle.display === "none" ||
        inlineStyle.visibility === "hidden" ||
        inlineStyle.opacity === "0")
    ) {
      return false;
    }
  }

  if (typeof el.getBoundingClientRect === "function") {
    try {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width === 0 && rect.height === 0) {
        return false;
      }
    } catch {
      // fall through
    }
  }

  return true;
}

/**
 * URL-only risk check (usable from Service Worker on tab navigation
 * as well as from Content Script).
 */
export function detectRiskFromUrl(url: string): RiskMatch | null {
  if (!url) return null;
  const host = extractHost(url);

  for (const rule of URL_RISK_RULES) {
    if (rule.hostPattern && !rule.hostPattern.test(host)) {
      continue;
    }
    if (rule.urlPattern.test(url)) {
      return {
        reason: rule.reason,
        ruleId: rule.id,
        url,
      };
    }
  }

  return null;
}

/**
 * Full DOM + URL risk check (runs in Content Script isolated world).
 * Priority:
 *  1. Explicit `[data-wb-risk]` marker (Phase 1 compatibility)
 *  2. URL-level risk rules (Boss直聘 verify-slider, security pages)
 *  3. DOM-level risk rules (visible CAPTCHA/slider/login-wall containers)
 */
export function detectRiskInDocument(
  doc: Document | undefined,
  url: string,
): RiskMatch | null {
  // 1. Explicit [data-wb-risk] marker
  if (doc && typeof doc.querySelector === "function") {
    try {
      const riskEl = doc.querySelector("[data-wb-risk]");
      if (riskEl) {
        const attr = riskEl.getAttribute?.("data-wb-risk");
        const reason = attr && attr.trim().length > 0 ? attr.trim() : "risk_challenge";
        return {
          reason,
          ruleId: "wb_risk_attr",
          url,
        };
      }
    } catch {
      // ignore selector errors on mock/minimal documents
    }
  }

  // 2. URL-level rules
  const urlMatch = detectRiskFromUrl(url);
  if (urlMatch) {
    return urlMatch;
  }

  // 3. DOM-level rules
  if (!doc || typeof doc.querySelector !== "function") {
    return null;
  }

  const host = extractHost(url);
  for (const rule of DOM_RISK_RULES) {
    if (rule.hostPattern && !rule.hostPattern.test(host)) {
      continue;
    }
    for (const selector of rule.selectors) {
      try {
        const el = doc.querySelector(selector);
        if (!el) continue;
        if (rule.requireVisible !== false && !isRiskElementVisible(el)) {
          continue;
        }
        return {
          reason: rule.reason,
          ruleId: rule.id,
          url,
        };
      } catch {
        // ignore invalid selector on minimal mock DOMs
      }
    }
  }

  return null;
}
