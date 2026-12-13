"use client";

import { useEffect } from "react";

import { analyticsPrivacyGuard, umamiWebsiteId } from "@/lib/analytics";

type UmamiData = Record<string, string | number | boolean>;
type LandingEvent = "landing-cta" | "landing-section-view" | "landing-scroll-depth" | "landing-engaged-time";

declare global {
  interface Window {
    umami?: { track: (event?: string, data?: UmamiData) => void };
    workSdkAnalyticsBeforeSend?: (type: string, payload: unknown) => unknown;
    workSdkTrack?: (event: string, data?: UmamiData) => void;
  }
}

const token = (value: unknown) =>
  typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,49}$/.test(value) ? value : undefined;

const eventData = (name: LandingEvent, data: UmamiData): UmamiData | undefined => {
  if (name === "landing-cta") {
    const action = token(data.action);
    const location = token(data.location);
    const target = token(data.target);
    return action && location && target ? { action, location, target } : undefined;
  }
  if (name === "landing-section-view") {
    const section = token(data.section);
    return section ? { section } : undefined;
  }
  if (name === "landing-scroll-depth") {
    return [25, 50, 75, 100].includes(Number(data.depth)) ? { depth: Number(data.depth) } : undefined;
  }
  return [30, 60, 120].includes(Number(data.seconds)) ? { seconds: Number(data.seconds) } : undefined;
};

export function LandingAnalytics() {
  useEffect(() => {
    const privacyScript = document.createElement("script");
    privacyScript.id = "work-sdk-analytics-privacy";
    privacyScript.text = analyticsPrivacyGuard;
    document.head.append(privacyScript);

    const umamiScript = document.createElement("script");
    umamiScript.id = "work-sdk-umami";
    umamiScript.src = "https://umami.arturf.ch/script.js";
    umamiScript.async = true;
    umamiScript.dataset.autoTrack = "false";
    umamiScript.dataset.beforeSend = "workSdkAnalyticsBeforeSend";
    umamiScript.dataset.doNotTrack = "true";
    umamiScript.dataset.excludeHash = "true";
    umamiScript.dataset.websiteId = umamiWebsiteId;
    document.head.append(umamiScript);

    // Heatmaps and session replay: Umami's recorder.js, once the page has loaded and the browser is idle. Inputs are
    // masked and sampling is set on the Umami server. Only on the production host, never with Do Not Track or Global
    // Privacy Control (the recorder does not pass through the send guard), never inside Umami's heatmap iframe, and
    // only once per page load: the recorder cannot be unloaded, so it stays when this component unmounts.
    const privacySignal = navigator.doNotTrack === "1" || (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
    let recorderTimer: number | undefined;
    let recorderIdle: number | undefined;
    const addRecorder = () => {
      if (document.getElementById("work-sdk-umami-recorder")) return;
      const recorder = document.createElement("script");
      recorder.id = "work-sdk-umami-recorder";
      recorder.src = "https://umami.arturf.ch/recorder.js";
      recorder.async = true;
      recorder.dataset.websiteId = umamiWebsiteId;
      document.head.append(recorder);
    };
    const whenIdle = () => {
      // Safari has no requestIdleCallback; a short delay after load does the same job there.
      if (typeof window.requestIdleCallback === "function") recorderIdle = window.requestIdleCallback(addRecorder, { timeout: 4000 });
      else recorderTimer = window.setTimeout(addRecorder, 1500);
    };
    const recorderAllowed = window.location.hostname === "work-sdk.vercel.app" && window.self === window.top && !privacySignal;
    if (recorderAllowed) {
      if (document.readyState === "complete") whenIdle();
      else window.addEventListener("load", whenIdle, { once: true });
    }

    const track = (name: string, data: UmamiData = {}) => {
      if (!["landing-cta", "landing-section-view", "landing-scroll-depth", "landing-engaged-time"].includes(name)) return;
      const bounded = eventData(name as LandingEvent, data);
      if (bounded) window.umami?.track(name, bounded);
    };
    const seenSections = new Set<string>();
    const seenDepths = new Set<number>();
    window.workSdkTrack = track;

    let pageviewTimer: number | undefined;
    let pageviewAttempts = 0;
    const trackLandingPageview = () => {
      if (window.umami) {
        window.umami.track();
      } else if (pageviewAttempts < 20) {
        pageviewAttempts += 1;
        pageviewTimer = window.setTimeout(trackLandingPageview, 250);
      }
    };
    trackLandingPageview();

    const onClick = (event: MouseEvent) => {
      const element = (event.target as Element | null)?.closest<HTMLElement>('[data-analytics-event="landing-cta"]');
      if (!element) return;
      track("landing-cta", {
        action: element.dataset.analyticsAction ?? "",
        location: element.dataset.analyticsLocation ?? "",
        target: element.dataset.analyticsTarget ?? "",
      });
    };

    const observer = new IntersectionObserver((entries) => entries.forEach((entry) => {
      const section = entry.target as HTMLElement;
      if (!entry.isIntersecting || seenSections.has(section.id)) return;
      seenSections.add(section.id);
      track("landing-section-view", { section: section.id });
    }), { threshold: 0.25 });
    document.querySelectorAll<HTMLElement>("main#main-content > section[id]").forEach((section) => observer.observe(section));

    const onScroll = () => {
      const available = document.documentElement.scrollHeight - window.innerHeight;
      const percent = available > 0 ? Math.round((window.scrollY / available) * 100) : 100;
      [25, 50, 75, 100].forEach((depth) => {
        if (percent >= depth && !seenDepths.has(depth)) {
          seenDepths.add(depth);
          track("landing-scroll-depth", { depth });
        }
      });
    };

    const timers = [30, 60, 120].map((seconds) => window.setTimeout(() => {
      if (document.visibilityState === "visible") track("landing-engaged-time", { seconds });
    }, seconds * 1000));

    document.addEventListener("click", onClick, true);
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("scroll", onScroll);
      observer.disconnect();
      if (pageviewTimer) window.clearTimeout(pageviewTimer);
      window.removeEventListener("load", whenIdle);
      if (recorderTimer) window.clearTimeout(recorderTimer);
      if (recorderIdle && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(recorderIdle);
      timers.forEach(window.clearTimeout);
      privacyScript.remove();
      umamiScript.remove();
      delete window.umami;
      delete window.workSdkAnalyticsBeforeSend;
      delete window.workSdkTrack;
    };
  }, []);

  return null;
}
