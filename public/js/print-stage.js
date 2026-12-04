import {
  WebGLRenderer, Scene, PerspectiveCamera, Group, Mesh,
  MeshStandardMaterial, MeshBasicMaterial, CanvasTexture,
  SRGBColorSpace, NoToneMapping, LinearFilter,
  HemisphereLight, DirectionalLight, PointLight,
  BoxGeometry, PlaneGeometry, Color
} from './vendor/three.js';
import { geometry } from './compositor.js';

// Lightweight Three.js print stage for continuous Step 2-1 -> 2-2 -> 2-3 transitions.
// Physical travel inertia: selected card lifts and glides right while swinging visibly left
// in 3D perspective (exposing lit cardstock edge), overshoots slightly on landing, and settles
// cleanly front-facing (0 deg) with RAF paused immediately upon settle.

const FOV_DEG = 30;
const WORLD_SCALE = 100; // 1 world unit = 100 CSS px
const CARD_DEPTH = 0.14; // Clearly visible physical paper/cardstock edge thickness during tilt
const FLIGHT_MS = 1000;
const CLOSEUP_MS = 800;
const PULSE_MS = 420;
const MAX_FRAME_DT_MS = 45;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function easeInOutCubic(t) {
  const u = Math.max(0, Math.min(1, t));
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
}

// Reaches destination cleanly around t = 0.78 so the final ~22% lets rotational inertia damp.
function travelProgress(rawT) {
  return easeInOutCubic(Math.min(1, rawT / 0.78));
}

// Smooth, continuous inertia wave: 0 -> peakDeg (around t=0.31) -> 0 (t=0.68) -> overshootDeg (t=0.81) -> 0 (t=1.0).
export function inertiaWaveDeg(rawT, peakDeg, overshootDeg) {
  const t = Math.max(0, Math.min(1, rawT));
  const split = 0.68;
  if (t <= split) {
    const s = t / split;
    return peakDeg * Math.sin(Math.PI * Math.pow(s, 0.84));
  }
  const s = (t - split) / (1 - split);
  // Peak of sin(pi*s) * (1-s)^0.35 is ~0.835 around s=0.41 -> normalize to exact overshootDeg.
  const normalized = (Math.sin(Math.PI * s) * Math.pow(1 - s, 0.35)) / 0.835;
  return overshootDeg * normalized;
}

export function computeCaptionCloseup(layout, showCaption = true, paperRect = null, viewportRect = null) {
  const g = geometry(layout);
  const captionNormY = g.footer.messageY / g.height;
  if (!showCaption) {
    return {
      active: false,
      captionNormY,
      zoom: 1,
      tyPx: 0,
      shiftWorldY: 0,
      rotX: 0,
      rotY: 0
    };
  }
  const baseZoom = layout === 'strip' ? 1.72 : layout === 'postcard' ? 1.22 : 1.48;
  let zoom = baseZoom;
  const paperW = paperRect?.width || 0;
  const paperH = paperRect?.height || 0;
  const vpW = viewportRect?.width || paperW;
  const vpH = viewportRect?.height || paperH;
  if (paperW > 0 && vpW > 0) {
    const maxWidthZoom = (vpW * 0.88) / paperW;
    zoom = Math.max(1.12, Math.min(baseZoom, maxWidthZoom));
  }
  const targetViewportNormY = 0.68;
  const tyPx = paperH > 0
    ? (targetViewportNormY - 0.5) * vpH - (captionNormY - 0.5) * paperH * zoom
    : 0;
  return {
    active: true,
    captionNormY,
    zoom,
    tyPx,
    shiftWorldY: -tyPx / WORLD_SCALE,
    rotX: 0,
    rotY: 0
  };
}

function createShadowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const grad = ctx.createRadialGradient(64, 64, 14, 64, 64, 62);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.62)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.28)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new CanvasTexture(c);
  tex.colorSpace = SRGBColorSpace;
  return { tex, canvas: c };
}

export function createPrintStage(container) {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let renderer = null;
  let scene = null;
  let camera = null;
  let printGroup = null;
  let cardMesh = null;
  let shadowMesh = null;
  let cardGeo = null;
  let shadowGeo = null;
  let edgeMat = null;
  let frontMat = null;
  let backMat = null;
  let shadowMat = null;
  let frontTexture = null;
  let shadowTexture = null;
  let shadowCanvas = null;
  let textureCanvas = null;
  let webglAvailable = false;
  let disposed = false;
  let active = false;
  let rafId = 0;
  let frames = 0;
  let stageWidth = 0;
  let stageHeight = 0;
  let stageRect = null;
  let currentLayout = 'strip';
  let currentThemeId = 'white';
  let currentMode = 'idle';
  let anim = null;
  let animToken = 0;

  const currentPose = {
    x: 0, y: 0, z: 0,
    w: 2, h: 6,
    rotX: 0, rotY: 0, rotZ: 0,
    opacity: 0,
    scissor: null
  };

  function setState(renderState) {
    if (!container) return;
    container.dataset.renderState = renderState;
  }

  function setMode(mode) {
    currentMode = mode;
    if (!container) return;
    container.dataset.stageMode = mode;
  }

  function updatePoseTelemetry(progress = 1) {
    if (!container) return;
    container.dataset.poseRotyDeg = (currentPose.rotY * RAD2DEG).toFixed(2);
    container.dataset.poseRotzDeg = (currentPose.rotZ * RAD2DEG).toFixed(2);
    container.dataset.poseZ = currentPose.z.toFixed(3);
    container.dataset.poseProgress = progress.toFixed(3);
  }

  function stopLoop(nextState) {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (!disposed && webglAvailable && nextState) setState(nextState);
  }

  function measureStage() {
    if (!container || disposed) return false;
    const rect = container.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    stageRect = rect;
    if (Math.abs(rect.width - stageWidth) > 0.5 || Math.abs(rect.height - stageHeight) > 0.5) {
      stageWidth = rect.width;
      stageHeight = rect.height;
      if (renderer && camera) {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        renderer.setPixelRatio(dpr);
        renderer.setSize(stageWidth, stageHeight, false);
        container.dataset.pixelRatio = String(dpr);
        const worldH = stageHeight / WORLD_SCALE;
        const fovRad = (FOV_DEG * Math.PI) / 180;
        camera.aspect = stageWidth / stageHeight;
        camera.position.set(0, 0, (worldH / 2) / Math.tan(fovRad / 2));
        camera.lookAt(0, 0, 0);
        camera.updateProjectionMatrix();
      }
    }
    return true;
  }

  function rectToWorld(domRect) {
    if (!stageRect || !domRect || !domRect.width || !domRect.height) return null;
    const cx = (domRect.left - stageRect.left) + domRect.width / 2;
    const cy = (domRect.top - stageRect.top) + domRect.height / 2;
    return {
      x: (cx - stageWidth / 2) / WORLD_SCALE,
      y: (stageHeight / 2 - cy) / WORLD_SCALE,
      w: domRect.width / WORLD_SCALE,
      h: domRect.height / WORLD_SCALE
    };
  }

  function rectToScissor(domRect) {
    if (!stageRect || !domRect || !domRect.width || !domRect.height) return null;
    return {
      left: domRect.left - stageRect.left,
      top: domRect.top - stageRect.top,
      width: domRect.width,
      height: domRect.height
    };
  }

  function poseForFrame(domRect) {
    const world = rectToWorld(domRect);
    if (!world) return null;
    return {
      x: world.x,
      y: world.y,
      z: 0,
      w: world.w,
      h: world.h,
      rotX: 0,
      rotY: 0,
      rotZ: 0,
      opacity: 1,
      scissor: null
    };
  }

  function poseForCard(domRect) {
    const world = rectToWorld(domRect);
    if (!world) return null;
    return {
      x: world.x,
      y: world.y,
      z: 0,
      w: world.w,
      h: world.h,
      rotX: 0,
      rotY: 0,
      rotZ: 0,
      opacity: 1,
      scissor: null
    };
  }

  function poseForCaption(paperRect, viewportRect, layout, showCaption) {
    const world = rectToWorld(paperRect);
    if (!world) return null;
    const spec = computeCaptionCloseup(layout, showCaption, paperRect, viewportRect);
    const clip = viewportRect ? rectToScissor(viewportRect) : null;
    if (!spec.active) {
      return {
        x: world.x,
        y: world.y,
        z: 0,
        w: world.w,
        h: world.h,
        rotX: 0,
        rotY: 0,
        rotZ: 0,
        opacity: 1,
        scissor: clip
      };
    }
    const zoomedW = world.w * spec.zoom;
    const zoomedH = world.h * spec.zoom;
    const vpWorld = viewportRect ? rectToWorld(viewportRect) : world;
    return {
      x: vpWorld.x,
      y: vpWorld.y + spec.shiftWorldY,
      z: 0,
      w: zoomedW,
      h: zoomedH,
      rotX: 0,
      rotY: 0,
      rotZ: 0,
      opacity: 1,
      scissor: clip
    };
  }

  function applyPose(pose) {
    if (!webglAvailable || !printGroup || !cardMesh || !shadowMesh) return;
    printGroup.visible = pose.opacity > 0.01 && active;
    if (!printGroup.visible) return;
    printGroup.position.set(pose.x, pose.y, pose.z);
    printGroup.rotation.set(pose.rotX, pose.rotY, pose.rotZ);
    cardMesh.scale.set(pose.w, pose.h, CARD_DEPTH);
    // Keep resting front face 100% true color (#ffffff multiplier); gently shade only while angled in flight.
    const tiltFactor = Math.min(1, Math.abs(pose.rotY) / (25 * DEG2RAD));
    const shade = 1 - tiltFactor * 0.055;
    frontMat.color.setRGB(shade, shade, shade);
    shadowMesh.scale.set(pose.w * (1.16 + pose.z * 0.08), pose.h * (1.10 + pose.z * 0.06), 1);
    shadowMesh.position.set(0.10 + pose.z * 0.22 - pose.rotY * 0.35, -0.10 - pose.z * 0.16, -0.30 - pose.z * 0.32);
    shadowMat.opacity = Math.max(0.16, 0.58 - pose.z * 0.14) * pose.opacity;
    frontMat.opacity = pose.opacity;
    edgeMat.opacity = pose.opacity;
    backMat.opacity = pose.opacity;
  }

  function renderFrame(progress = 1) {
    if (!webglAvailable || !renderer || !scene || !camera || disposed) return;
    if (!measureStage()) return;
    applyPose(currentPose);
    updatePoseTelemetry(progress);
    if (currentPose.scissor) {
      const s = currentPose.scissor;
      const sx = Math.max(0, Math.floor(s.left));
      const sy = Math.max(0, Math.floor(stageHeight - (s.top + s.height)));
      const sw = Math.max(1, Math.min(stageWidth - sx, Math.ceil(s.width)));
      const sh = Math.max(1, Math.min(stageHeight - sy, Math.ceil(s.height)));
      renderer.setScissorTest(true);
      renderer.setScissor(sx, sy, sw, sh);
    } else {
      renderer.setScissorTest(false);
    }
    try {
      renderer.render(scene, camera);
      container.dataset.frames = String(++frames);
    } catch {
      stopLoop('unavailable');
      webglAvailable = false;
    }
  }

  function interpolateScissor(fromScissor, toScissor, t) {
    if (!fromScissor && !toScissor) return null;
    const full = { left: 0, top: 0, width: stageWidth, height: stageHeight };
    const a = fromScissor || full;
    const b = toScissor || full;
    return {
      left: lerp(a.left, b.left, t),
      top: lerp(a.top, b.top, t),
      width: lerp(a.width, b.width, t),
      height: lerp(a.height, b.height, t)
    };
  }

  function tick(now) {
    if (!active || disposed || !webglAvailable || !anim) {
      stopLoop(active ? 'settled' : 'paused');
      return;
    }
    if (anim.lastNow == null) {
      anim.lastNow = now;
      anim.elapsed += 16.67;
    } else {
      const dt = Math.min(MAX_FRAME_DT_MS, Math.max(0, now - anim.lastNow));
      anim.lastNow = now;
      anim.elapsed += dt;
    }
    const rawT = anim.duration > 0 ? Math.min(1, anim.elapsed / anim.duration) : 1;
    const posT = travelProgress(rawT);
    const arcZ = anim.arcZ ? Math.sin(Math.PI * Math.min(1, rawT / 0.85)) * anim.arcZ : 0;

    const rotYDeg = anim.inertia
      ? inertiaWaveDeg(rawT, anim.inertia.peakYDeg, anim.inertia.overshootYDeg)
      : 0;
    const rotZDeg = anim.inertia
      ? inertiaWaveDeg(rawT, anim.inertia.peakZDeg, anim.inertia.overshootZDeg)
      : 0;
    const rotXDeg = anim.inertia && anim.inertia.peakXDeg
      ? anim.inertia.peakXDeg * Math.sin(Math.PI * Math.min(1, rawT / 0.82))
      : 0;

    if (rotYDeg < anim.minRotYDeg) anim.minRotYDeg = rotYDeg;
    if (rotYDeg > anim.maxRotYDeg) anim.maxRotYDeg = rotYDeg;
    if (container) {
      container.dataset.peakRotyDeg = anim.minRotYDeg.toFixed(2);
      container.dataset.overshootRotyDeg = anim.maxRotYDeg.toFixed(2);
    }

    currentPose.x = lerp(anim.from.x, anim.to.x, posT);
    currentPose.y = lerp(anim.from.y, anim.to.y, posT);
    currentPose.z = lerp(anim.from.z, anim.to.z, posT) + arcZ;
    currentPose.w = lerp(anim.from.w, anim.to.w, posT);
    currentPose.h = lerp(anim.from.h, anim.to.h, posT);
    currentPose.rotX = lerp(anim.from.rotX, anim.to.rotX, posT) + rotXDeg * DEG2RAD;
    currentPose.rotY = lerp(anim.from.rotY, anim.to.rotY, posT) + rotYDeg * DEG2RAD;
    currentPose.rotZ = lerp(anim.from.rotZ, anim.to.rotZ, posT) + rotZDeg * DEG2RAD;
    currentPose.opacity = lerp(anim.from.opacity, anim.to.opacity, Math.min(1, rawT / 0.25));
    currentPose.scissor = interpolateScissor(anim.from.scissor, anim.to.scissor, posT);

    renderFrame(rawT);

    if (rawT >= 1) {
      const done = anim.onDone;
      const settledMode = anim.settledMode;
      const expectedToken = anim.token;
      Object.assign(currentPose, anim.to);
      anim = null;
      if (settledMode) setMode(settledMode);
      renderFrame(1);
      stopLoop(reducedMotion.matches ? 'static' : 'settled');
      if (done && expectedToken === animToken) done();
      return;
    }
    rafId = requestAnimationFrame(tick);
  }

  function runAnimation({ from, to, duration = FLIGHT_MS, arcZ = 0, inertia = null, activeMode, settledMode, onDone }) {
    const myToken = ++animToken;
    stopLoop();
    if (!webglAvailable || !active || disposed) {
      if (settledMode) setMode(settledMode);
      if (onDone) onDone();
      return myToken;
    }
    const actualDuration = reducedMotion.matches ? 0 : duration;
    if (actualDuration <= 0) {
      Object.assign(currentPose, to);
      if (settledMode) setMode(settledMode);
      if (container) {
        container.dataset.peakRotyDeg = '0.00';
        container.dataset.overshootRotyDeg = '0.00';
      }
      renderFrame(1);
      setState(reducedMotion.matches ? 'static' : 'settled');
      if (onDone) onDone();
      return myToken;
    }
    if (activeMode) setMode(activeMode);
    Object.assign(currentPose, from);
    if (container) {
      container.dataset.peakRotyDeg = '0.00';
      container.dataset.overshootRotyDeg = '0.00';
    }
    anim = {
      token: myToken,
      elapsed: 0,
      lastNow: null,
      duration: actualDuration,
      from: { ...from },
      to: { ...to },
      arcZ,
      inertia,
      minRotYDeg: 0,
      maxRotYDeg: 0,
      settledMode,
      onDone
    };
    setState('running');
    renderFrame(0);
    rafId = requestAnimationFrame(tick);
    return myToken;
  }

  function updateEdgeTone(themeId) {
    if (!edgeMat) return;
    currentThemeId = themeId || 'white';
    // Distinct matte cardstock edge color so 3D thickness clearly separates from front face.
    const palette = {
      white: 0xd7d5cd,
      black: 0x45454d,
      sage: 0xbac4a8,
      rose: 0xd9bdc3,
      sky: 0xb7cde0,
      cream: 0xdccfae
    };
    edgeMat.color.setHex(palette[currentThemeId] ?? 0xd7d5cd);
  }

  function initWebGL() {
    if (!container) return;
    try {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' })
        || canvas.getContext('webgl', { alpha: true, antialias: true, powerPreference: 'low-power' });
      if (!context) {
        setState('unavailable');
        setMode('idle');
        return;
      }
      renderer = new WebGLRenderer({ canvas, context, antialias: true, alpha: true, powerPreference: 'low-power' });
      renderer.setClearColor(0x000000, 0);
      renderer.outputColorSpace = SRGBColorSpace;
      renderer.toneMapping = NoToneMapping;

      scene = new Scene();
      camera = new PerspectiveCamera(FOV_DEG, 16 / 9, 0.1, 200);
      camera.position.set(0, 0, 16);

      // Studio rim lighting specifically sculpts the 3D cardstock side thickness during left-turn inertia.
      scene.add(new HemisphereLight(0xffffff, 0x8a8a96, 1.35));
      const sideKey = new DirectionalLight(0xffffff, 1.75);
      sideKey.position.set(8, 5, 9);
      scene.add(sideKey);
      const fillRim = new PointLight(0xe4eeff, 0.9, 55);
      fillRim.position.set(-7, -3, 10);
      scene.add(fillRim);

      textureCanvas = document.createElement('canvas');
      textureCanvas.width = 600;
      textureCanvas.height = 1800;
      frontTexture = new CanvasTexture(textureCanvas);
      frontTexture.colorSpace = SRGBColorSpace;
      frontTexture.minFilter = LinearFilter;
      frontTexture.magFilter = LinearFilter;
      frontTexture.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy?.() || 1);

      const shadowRes = createShadowTexture();
      shadowTexture = shadowRes.tex;
      shadowCanvas = shadowRes.canvas;

      // Front face uses MeshBasicMaterial (true photographic color, zero gray wash) while edges use lit MeshStandardMaterial.
      edgeMat = new MeshStandardMaterial({ color: new Color(0xd7d5cd), roughness: 0.42, metalness: 0.06, transparent: true });
      frontMat = new MeshBasicMaterial({ map: frontTexture, color: new Color(0xffffff), transparent: true });
      backMat = new MeshStandardMaterial({ color: new Color(0x1b1b20), roughness: 0.82, metalness: 0.04, transparent: true });
      shadowMat = new MeshBasicMaterial({ map: shadowTexture, transparent: true, opacity: 0.48, depthWrite: false });

      cardGeo = new BoxGeometry(1, 1, 1);
      shadowGeo = new PlaneGeometry(1, 1);
      cardMesh = new Mesh(cardGeo, [edgeMat, edgeMat, edgeMat, edgeMat, frontMat, backMat]);
      shadowMesh = new Mesh(shadowGeo, shadowMat);

      printGroup = new Group();
      printGroup.visible = false;
      printGroup.add(shadowMesh, cardMesh);
      scene.add(printGroup);

      container.replaceChildren(canvas);
      container.dataset.frames = '0';
      webglAvailable = true;
      setState('paused');
      setMode('idle');

      canvas.addEventListener('webglcontextlost', event => {
        event.preventDefault();
        webglAvailable = false;
        anim = null;
        stopLoop('unavailable');
      });
    } catch {
      webglAvailable = false;
      setState('unavailable');
      setMode('idle');
    }
  }

  function handleResize() {
    if (!active || disposed || !webglAvailable) return;
    if (measureStage() && !anim && printGroup?.visible) {
      renderFrame(1);
    }
  }

  window.addEventListener('resize', handleResize);
  initWebGL();

  return {
    isWebGL() {
      return webglAvailable && !disposed;
    },
    isReducedMotion() {
      return reducedMotion.matches;
    },
    setTexture(sourceCanvas, { layout, themeId, pulse = false } = {}) {
      if (layout) currentLayout = layout;
      if (themeId) updateEdgeTone(themeId);
      if (!webglAvailable || !sourceCanvas || !textureCanvas || !frontMat || disposed) return;
      const resized = textureCanvas.width !== sourceCanvas.width || textureCanvas.height !== sourceCanvas.height;
      if (resized) {
        textureCanvas.width = sourceCanvas.width;
        textureCanvas.height = sourceCanvas.height;
      }
      const ctx = textureCanvas.getContext('2d');
      ctx.clearRect(0, 0, textureCanvas.width, textureCanvas.height);
      ctx.drawImage(sourceCanvas, 0, 0);
      if (resized || !frontTexture) {
        frontTexture?.dispose();
        frontTexture = new CanvasTexture(textureCanvas);
        frontTexture.colorSpace = SRGBColorSpace;
        frontTexture.minFilter = LinearFilter;
        frontTexture.magFilter = LinearFilter;
        frontTexture.anisotropy = Math.min(4, renderer?.capabilities?.getMaxAnisotropy?.() || 1);
        frontMat.map = frontTexture;
        frontMat.needsUpdate = true;
      } else {
        frontTexture.needsUpdate = true;
      }
      if (!active) return;
      if (pulse && !anim && !reducedMotion.matches && printGroup?.visible) {
        const base = { ...currentPose };
        runAnimation({
          from: base,
          to: base,
          duration: PULSE_MS,
          arcZ: 0.14,
          inertia: { peakYDeg: -7.5, overshootYDeg: 1.8, peakZDeg: -1.1, overshootZDeg: 0.25, peakXDeg: 0.8 },
          activeMode: currentMode,
          settledMode: currentMode
        });
      } else if (!anim && printGroup?.visible) {
        renderFrame(1);
      }
    },
    setActive(nextActive) {
      active = Boolean(nextActive);
      if (!active) {
        anim = null;
        ++animToken;
        if (printGroup) printGroup.visible = false;
        if (webglAvailable && renderer && scene && camera) {
          renderer.setScissorTest(false);
          renderer.clear();
        }
        stopLoop('paused');
        setMode('idle');
      } else if (webglAvailable) {
        measureStage();
      }
    },
    showFrameInstant({ toRect, layout, themeId }) {
      currentLayout = layout || currentLayout;
      updateEdgeTone(themeId);
      active = true;
      if (!webglAvailable || !measureStage()) {
        setMode('frame');
        return;
      }
      const target = poseForFrame(toRect);
      if (!target) return;
      anim = null;
      ++animToken;
      Object.assign(currentPose, target);
      setMode('frame');
      renderFrame(1);
      setState(reducedMotion.matches ? 'static' : 'settled');
    },
    showCaptionInstant({ paperRect, viewportRect, layout, themeId, showCaption = true }) {
      currentLayout = layout || currentLayout;
      updateEdgeTone(themeId);
      active = true;
      const mode = showCaption ? 'caption-closeup' : 'full-no-caption';
      if (!webglAvailable || !measureStage()) {
        setMode(mode);
        return;
      }
      const target = poseForCaption(paperRect, viewportRect, currentLayout, showCaption);
      if (!target) return;
      anim = null;
      ++animToken;
      Object.assign(currentPose, target);
      setMode(mode);
      renderFrame(1);
      setState(reducedMotion.matches ? 'static' : 'settled');
    },
    flyFromCardToFrame({ fromRect, toRect, layout, themeId, onDone } = {}) {
      currentLayout = layout || currentLayout;
      updateEdgeTone(themeId);
      active = true;
      if (!webglAvailable || !measureStage()) {
        setMode('frame');
        onDone?.();
        return;
      }
      const from = poseForCard(fromRect);
      const to = poseForFrame(toRect);
      if (!from || !to) {
        setMode('frame');
        onDone?.();
        return;
      }
      // Authentic rightward flight inertia: face swings visibly left (-24deg Y, -4.0deg Z),
      // exposing lit cardstock edge, overshoots subtly (+4.4deg Y) on brake, and settles dead-flat (0deg).
      runAnimation({
        from,
        to,
        duration: FLIGHT_MS,
        arcZ: 1.15,
        inertia: { peakYDeg: -24, overshootYDeg: 4.4, peakZDeg: -4.0, overshootZDeg: 0.85, peakXDeg: 3.2 },
        activeMode: 'card-to-frame',
        settledMode: 'frame',
        onDone
      });
    },
    focusFooter({ fromRect, paperRect, viewportRect, layout, themeId, showCaption = true, onDone } = {}) {
      currentLayout = layout || currentLayout;
      updateEdgeTone(themeId);
      active = true;
      const settledMode = showCaption ? 'caption-closeup' : 'full-no-caption';
      if (!webglAvailable || !measureStage()) {
        setMode(settledMode);
        onDone?.();
        return;
      }
      const from = printGroup?.visible ? { ...currentPose } : poseForFrame(fromRect || paperRect);
      const to = poseForCaption(paperRect, viewportRect, currentLayout, showCaption);
      if (!from || !to) {
        setMode(settledMode);
        onDone?.();
        return;
      }
      runAnimation({
        from,
        to,
        duration: CLOSEUP_MS,
        arcZ: showCaption ? 0.35 : 0.14,
        inertia: showCaption
          ? { peakYDeg: -9.5, overshootYDeg: 2.0, peakZDeg: -1.5, overshootZDeg: 0.3, peakXDeg: 2.0 }
          : { peakYDeg: -6.0, overshootYDeg: 1.2, peakZDeg: -0.8, overshootZDeg: 0.2, peakXDeg: 1.0 },
        activeMode: 'frame-to-caption',
        settledMode,
        onDone
      });
    },
    realign({ step, frameRect, captionPaperRect, captionViewportRect, layout, showCaption }) {
      if (!active || disposed || !webglAvailable || anim) return;
      if (!measureStage()) return;
      currentLayout = layout || currentLayout;
      if (step === 2 && frameRect) {
        const pose = poseForFrame(frameRect);
        if (pose) { Object.assign(currentPose, pose); renderFrame(1); }
      } else if (step === 3 && captionPaperRect) {
        const pose = poseForCaption(captionPaperRect, captionViewportRect, currentLayout, showCaption);
        if (pose) { Object.assign(currentPose, pose); renderFrame(1); }
      }
    },
    dispose() {
      disposed = true;
      active = false;
      anim = null;
      ++animToken;
      stopLoop('disposed');
      window.removeEventListener('resize', handleResize);
      frontTexture?.dispose();
      shadowTexture?.dispose();
      cardGeo?.dispose();
      shadowGeo?.dispose();
      edgeMat?.dispose();
      frontMat?.dispose();
      backMat?.dispose();
      shadowMat?.dispose();
      if (textureCanvas) textureCanvas.width = 0;
      if (shadowCanvas) shadowCanvas.width = 0;
      renderer?.dispose();
      renderer = null;
      scene = null;
      camera = null;
      printGroup = null;
      cardMesh = null;
      shadowMesh = null;
      container?.replaceChildren();
    }
  };
}
