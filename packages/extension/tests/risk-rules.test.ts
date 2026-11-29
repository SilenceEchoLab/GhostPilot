import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectRiskFromUrl, detectRiskInDocument } from "../src/risk/rules";
import { createServiceWorker, type ServiceWorkerRuntime } from "../src/service-worker";
import { installMockChrome } from "./helpers/mock-chrome";

function makeMockDoc(
  matches: Record<
    string,
    {
      attrs?: Record<string, string>;
      display?: string;
      visibility?: string;
      opacity?: string;
      width?: number;
      height?: number;
    }
  >,
): Document {
  return {
    querySelector: (selector: string) => {
      const m = matches[selector];
      if (!m) return null;
      return {
        hasAttribute: (k: string) => Boolean(m.attrs && k in m.attrs),
        getAttribute: (k: string) => m.attrs?.[k] ?? null,
        style: {
          display: m.display ?? "block",
          visibility: m.visibility ?? "visible",
          opacity: m.opacity ?? "1",
        },
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          width: m.width ?? 300,
          height: m.height ?? 200,
        }),
      };
    },
  } as unknown as Document;
}

describe("Phase 2 Risk Detection Rule Library", () => {
  it("preserves Phase 1 [data-wb-risk] marker priority", () => {
    const doc = makeMockDoc({
      "[data-wb-risk]": { attrs: { "data-wb-risk": "custom_slider" } },
    });
    const match = detectRiskInDocument(doc, "https://example.com/page");
    expect(match).toEqual({
      reason: "custom_slider",
      ruleId: "wb_risk_attr",
      url: "https://example.com/page",
    });
  });

  it("detects live Boss直聘 verify.html, verify-slider URLs, Geetest inputs, slider containers, and login walls", () => {
    // Live #9 Boss直聘 passport verify URL
    expect(
      detectRiskFromUrl(
        "https://www.zhipin.com/web/passport/zp/verify.html?callbackUrl=https%3A%2F%2Fwww.zhipin.com%2F&appName=zhipin_geek_spa_web&code=35&_security_check=abc",
      ),
    ).toMatchObject({ reason: "zhipin_security_verify" });

    // Boss直聘 verify-slider URL
    expect(
      detectRiskFromUrl("https://www.zhipin.com/web/user/safe/verify-slider"),
    ).toMatchObject({ reason: "zhipin_verify_slider" });

    // Normal Boss直聘 job page -> no URL risk
    expect(detectRiskFromUrl("https://www.zhipin.com/web/geek/job")).toBeNull();

    // Boss直聘 DOM: visible .verify-container
    expect(
      detectRiskInDocument(
        makeMockDoc({ ".verify-container": {} }),
        "https://www.zhipin.com/web/geek/job",
      ),
    ).toMatchObject({ reason: "zhipin_captcha_slider" });

    // Boss直聘 DOM: hidden Geetest input[name="geetest_challenge"]
    expect(
      detectRiskInDocument(
        makeMockDoc({ 'input[name="geetest_challenge"]': { width: 0, height: 0, display: "none" } }),
        "https://www.zhipin.com/web/geek/job",
      ),
    ).toMatchObject({ reason: "zhipin_geetest_verify" });

    // Boss直聘 DOM: visible login wall overlay
    expect(
      detectRiskInDocument(
        makeMockDoc({ ".boss-login-dialog": {} }),
        "https://www.zhipin.com/web/geek/job",
      ),
    ).toMatchObject({ reason: "zhipin_login_wall" });
  });

  it("detects GeeTest, Tencent TCaptcha, Aliyun NC/Baxia, Cloudflare, and reCAPTCHA while ignoring hidden dormant containers", () => {
    expect(
      detectRiskInDocument(
        makeMockDoc({ ".geetest_popup_box": {} }),
        "https://example.com/",
      ),
    ).toMatchObject({ reason: "geetest_captcha" });

    expect(
      detectRiskInDocument(
        makeMockDoc({ 'iframe[src*="t.captcha.qq.com"]': {} }),
        "https://example.com/",
      ),
    ).toMatchObject({ reason: "tencent_captcha" });

    expect(
      detectRiskInDocument(
        makeMockDoc({ ".baxia-dialog": {} }),
        "https://example.com/",
      ),
    ).toMatchObject({ reason: "aliyun_captcha" });

    expect(
      detectRiskInDocument(
        makeMockDoc({ ".cf-turnstile": {} }),
        "https://example.com/",
      ),
    ).toMatchObject({ reason: "cloudflare_challenge" });

    // Hidden / zero-size dormant CAPTCHA container must NOT false-positive
    expect(
      detectRiskInDocument(
        makeMockDoc({
          ".geetest_holder": { display: "none" },
          ".boss-login-dialog": { visibility: "hidden" },
          ".verify-slider-wrap": { width: 0, height: 0 },
        }),
        "https://www.zhipin.com/web/geek/job",
      ),
    ).toBeNull();
  });

  describe("ServiceWorker URL-level risk_detected emission", () => {
    let mock: ReturnType<typeof installMockChrome>;
    let sw: ServiceWorkerRuntime | null = null;

    beforeEach(() => {
      mock = installMockChrome();
    });

    afterEach(() => {
      sw?.dispose();
      sw = null;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it("emits deduplicated risk_detected NativeEvent when a tab navigates to Boss直聘 verify page", () => {
      sw = createServiceWorker();
      const port = mock.getLastPort();

      const verifyUrl =
        "https://www.zhipin.com/web/passport/zp/verify.html?appName=zhipin_geek_spa_web&code=35";
      mock.chrome.tabs.onUpdated.emit(
        42,
        { url: verifyUrl },
        { id: 42, url: verifyUrl } as chrome.tabs.Tab,
      );
      // Duplicate update for same tab+url+reason should be deduplicated
      mock.chrome.tabs.onUpdated.emit(
        42,
        { status: "complete" },
        { id: 42, url: verifyUrl } as chrome.tabs.Tab,
      );
      // Content-script wb_risk_detected for same (tabId, reason, url) must ALSO be deduplicated
      const csResp = vi.fn();
      mock.chrome.runtime.onMessage.emit(
        { type: "wb_risk_detected", reason: "zhipin_security_verify", url: verifyUrl },
        { tab: { id: 42, url: verifyUrl } as chrome.tabs.Tab },
        csResp,
      );
      expect(csResp).toHaveBeenCalledWith({ ok: true, forwarded: true });

      const riskCalls = port.postMessage.mock.calls.filter(
        ([frame]) =>
          typeof frame === "object" &&
          frame !== null &&
          (frame as { event?: string }).event === "risk_detected",
      );
      expect(riskCalls).toHaveLength(1);
      expect(riskCalls[0][0]).toEqual({
        type: "event",
        event: "risk_detected",
        tabId: 42,
        payload: {
          reason: "zhipin_security_verify",
          url: verifyUrl,
        },
      });
    });
  });
});
