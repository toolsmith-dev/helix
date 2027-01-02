/**
 * Browser-side runtime for the Helix promo video renderer.
 *
 * Inlined into the generated render HTML page by render-promo-video.mjs.
 * Every visual state is a pure function of time `window.__renderAt(tSeconds)`
 * so headless Chrome captures each 30fps frame deterministically (no CSS
 * transitions/animations, no timers).
 */
(function () {
  "use strict";

  const DATA = window.__PROMO_DATA__;
  const SEGMENTS = DATA.segments;
  const STAGE = document.getElementById("stage");
  const SEGMENTS_ROOT = document.getElementById("segments");
  const PROGRESS = document.getElementById("progress");
  const PROGRESS_FILL = document.getElementById("progress-fill");
  const FADE_SECONDS = 0.5;

  function clamp(value, lo, hi) {
    return value < lo ? lo : value > hi ? hi : value;
  }

  function smoothstep(edge0, edge1, x) {
    if (edge0 === edge1) return x >= edge1 ? 1 : 0;
    const k = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return k * k * (3 - 2 * k);
  }

  function easeOutCubic(k) {
    return 1 - Math.pow(1 - k, 3);
  }

  function easeInOut(k) {
    return k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
  }

  function kebab(key) {
    return "--" + key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
  }

  Object.keys(DATA.palette).forEach((key) => {
    document.documentElement.style.setProperty(kebab(key), DATA.palette[key]);
  });

  function el(tag, className, parent, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    if (parent) parent.appendChild(node);
    return node;
  }

  // -- Intro ----------------------------------------------------------------

  const introEl = el("div", "segment seg-intro", SEGMENTS_ROOT);
  const introLockup = el("div", "lockup", introEl);
  const introLogo = el("img", "logo logo-hero", introLockup);
  introLogo.src = DATA.logoDataUri;
  introLogo.alt = "Helix logo";
  el("span", "wordmark wordmark-hero", introLockup, "Helix");
  const introTitle = el("div", "title", introEl, DATA.title);
  const introRule = el("div", "rule", introEl);

  // -- Scenes ---------------------------------------------------------------

  const sceneEls = [];
  DATA.scenes.forEach((scene, index) => {
    const root = el("div", "segment seg-scene", SEGMENTS_ROOT);
    const header = el("div", "scene-header", root);
    const brand = el("div", "brand", header);
    const brandLogo = el("img", "brand-logo", brand);
    brandLogo.src = DATA.logoDataUri;
    brandLogo.alt = "";
    el("span", "brand-name", brand, "Helix");
    const meta = el("div", "scene-meta", header);
    el("div", "view-pill", meta, scene.view);
    const counter = el(
      "div",
      "counter",
      meta,
      String(index + 1).padStart(2, "0") + " / " + String(DATA.scenes.length).padStart(2, "0"),
    );

    const card = el("div", "shot-card", root);
    const img = el("img", "shot", card);
    const isLive = Array.isArray(scene.liveFrames) && scene.liveFrames.length > 0;
    img.loading = "eager";
    if (isLive) {
      img.src = scene.liveFrames[0];
    } else {
      img.src = scene.screenshotDataUri;
    }
    img.alt = scene.view;

    const captionWrap = el("div", "caption-wrap", root);
    const captionPill = el("div", "caption-pill", captionWrap, scene.caption);
    const captionLength = scene.caption.length;
    const fontSize = captionLength > 120 ? 29 : captionLength > 85 ? 32 : 36;
    captionPill.style.fontSize = fontSize + "px";

    sceneEls.push({
      root,
      card,
      img,
      captionWrap,
      captionPill,
      counter,
      start: scene.startSeconds,
      end: scene.endSeconds,
      duration: scene.durationSeconds,
      zoom: scene.zoom,
      liveFrames: isLive ? scene.liveFrames : null,
      liveFrameIndex: isLive ? 0 : -1,
      liveFrameReady: false,
    });
  });

  function setLiveFrame(scene, frameIndex) {
    const url = scene.liveFrames[frameIndex];
    if (!url) return Promise.resolve();
    return new Promise((resolve) => {
      const img = scene.img;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        img.onload = null;
        img.onerror = null;
        resolve();
      };
      scene.liveFrameIndex = frameIndex;
      img.onload = finish;
      img.onerror = finish;
      img.src = url;
      if (typeof img.decode === "function") {
        img.decode().then(finish).catch(() => {});
      }
      if (img.complete && img.naturalWidth > 0) finish();
    }).then(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => resolve());
        }),
    );
  }

  // -- Outro ----------------------------------------------------------------

  const outroEl = el("div", "segment seg-outro", SEGMENTS_ROOT);
  const outroLockup = el("div", "lockup", outroEl);
  const outroLogo = el("img", "logo logo-outro", outroLockup);
  outroLogo.src = DATA.logoDataUri;
  outroLogo.alt = "Helix logo";
  el("span", "wordmark wordmark-outro", outroLockup, "Helix");
  const outroClosing = el("div", "closing", outroEl, DATA.closingPhrase);

  const allSegments = [{ kind: "intro", el: introEl, ...SEGMENTS[0] }];
  sceneEls.forEach((scene, index) => {
    allSegments.push({ kind: "scene", el: scene.root, ...SEGMENTS[index + 1] });
  });
  allSegments.push({
    kind: "outro",
    el: outroEl,
    ...SEGMENTS[SEGMENTS.length - 1],
  });

  function segmentOpacity(segment, index, t) {
    const isFirst = index === 0;
    const isLast = index === allSegments.length - 1;
    let opacity = 1;
    if (isFirst) {
      opacity *= smoothstep(0, 0.7, t);
    } else {
      opacity *= smoothstep(segment.startSeconds - FADE_SECONDS, segment.startSeconds, t);
    }
    if (isLast) {
      opacity *= 1 - smoothstep(segment.endSeconds - 0.9, segment.endSeconds - 0.12, t);
    } else {
      opacity *= 1 - smoothstep(segment.endSeconds - FADE_SECONDS, segment.endSeconds, t);
    }
    return clamp(opacity, 0, 1);
  }

  function renderAt(t) {
    const total = DATA.totalDurationSeconds;

    for (let i = 0; i < allSegments.length; i++) {
      const segment = allSegments[i];
      const opacity = segmentOpacity(segment, i, t);
      segment.el.style.opacity = opacity.toFixed(4);
      segment.el.style.visibility = opacity > 0.002 ? "visible" : "hidden";
    }

    // Intro: logo lockup + title fade / rise (settled before the intro midpoint).
    const introDuration = SEGMENTS[0].durationSeconds;
    const introP = clamp(t / introDuration, 0, 1);
    const lockupScale = 0.86 + 0.14 * easeOutCubic(smoothstep(0, 0.4, introP));
    introLockup.style.transform = "scale(" + lockupScale.toFixed(4) + ")";
    const titleIn = smoothstep(0.1, 0.42, introP);
    introTitle.style.opacity = titleIn.toFixed(4);
    introTitle.style.transform = "translateY(" + ((1 - smoothstep(0.1, 0.5, introP)) * 34).toFixed(2) + "px)";
    introRule.style.width = (easeOutCubic(smoothstep(0.22, 0.52, introP)) * 240).toFixed(1) + "px";
    introRule.style.opacity = smoothstep(0.22, 0.45, introP).toFixed(4);

    // Demo scenes: Ken Burns zoom + caption slide-in.
    let liveFrameChain = Promise.resolve();
    for (let i = 0; i < sceneEls.length; i++) {
      const scene = sceneEls[i];
      const local = clamp(t - scene.start, 0, scene.duration);
      const progress = scene.duration > 0 ? local / scene.duration : 0;
      const zoom = scene.zoom.from + (scene.zoom.to - scene.zoom.from) * easeInOut(progress);
      scene.img.style.transform = "scale(" + zoom.toFixed(4) + ")";
      scene.img.style.transformOrigin =
        (scene.zoom.originX * 100).toFixed(1) + "% " + (scene.zoom.originY * 100).toFixed(1) + "%";

      if (scene.liveFrames) {
        const fps = DATA.fps || 30;
        const maxIndex = scene.liveFrames.length - 1;
        const frameIndex = clamp(Math.floor(local * fps + 1e-6), 0, maxIndex);
        if (frameIndex !== scene.liveFrameIndex || !scene.liveFrameReady) {
          liveFrameChain = liveFrameChain.then(() =>
            setLiveFrame(scene, frameIndex).then(() => {
              scene.liveFrameReady = true;
            }),
          );
        }
      }

      const captionIn = local > 0 ? smoothstep(0.2, 0.75, local) : 0;
      scene.captionPill.style.opacity = captionIn.toFixed(4);
      scene.captionPill.style.transform =
        "translateY(" + ((1 - smoothstep(0.2, 0.85, local)) * 26).toFixed(2) + "px)";
      const cardPulse = smoothstep(0, 0.5, local);
      scene.card.style.transform = "scale(" + (0.985 + 0.015 * easeOutCubic(cardPulse)).toFixed(4) + ")";
    }

    // Outro: logo lockup + closing phrase (settled before the outro midpoint).
    const outroSegment = SEGMENTS[SEGMENTS.length - 1];
    const outroLocal = t - outroSegment.startSeconds;
    const outroP = clamp(outroLocal / outroSegment.durationSeconds, 0, 1);
    const outroScale = 0.9 + 0.1 * easeOutCubic(smoothstep(0, 0.4, outroP));
    outroLockup.style.transform = "scale(" + outroScale.toFixed(4) + ")";
    const closingIn = outroLocal > 0 ? smoothstep(0.1, 0.4, outroP) : 0;
    outroClosing.style.opacity = closingIn.toFixed(4);
    outroClosing.style.transform =
      "translateY(" + ((1 - smoothstep(0.1, 0.46, outroP)) * 28).toFixed(2) + "px)";

    // Global progress bar.
    const progressStart = introDuration;
    const progressOpacity =
      smoothstep(progressStart, progressStart + 0.4, t) *
      (1 - smoothstep(total - 0.9, total - 0.25, t));
    PROGRESS.style.opacity = progressOpacity.toFixed(4);
    PROGRESS_FILL.style.width = (clamp(t / total, 0, 1) * 100).toFixed(3) + "%";

    return liveFrameChain;
  }

  window.__renderAt = renderAt;

  const images = Array.from(document.querySelectorAll("img"));
  const ready = Promise.all(
    images.map((img) =>
      typeof img.decode === "function"
        ? img.decode().catch(() => {})
        : img.complete
          ? Promise.resolve()
          : new Promise((resolve) => {
              img.addEventListener("load", resolve, { once: true });
              img.addEventListener("error", resolve, { once: true });
            }),
    ),
  );
  const fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
  window.__ready = ready
    .then(() => fontsReady)
    .then(() => renderAt(0))
    .then(() => true);
})();
