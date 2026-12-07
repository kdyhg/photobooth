export const FILTERS = [
  { id: 'natural', name: '내추럴', exposure: .03, contrast: .98, saturation: .95, gain: [1, .99, 1.03], lift: .02, grain: 0, vignette: 0 },
  { id: 'peach', name: '피치 클리어', exposure: .07, contrast: .95, saturation: .92, gain: [1.03, .98, 1.04], lift: .05, grain: 0, vignette: 0 },
  { id: 'cool', name: '쿨톤', exposure: .04, contrast: .97, saturation: .92, gain: [.96, .99, 1.07], lift: .03, grain: 0, vignette: 0 },
  { id: 'iphone6s', name: '아이폰 6s', exposure: .02, contrast: .91, saturation: .80, gain: [.98, 1, 1.03], lift: .06, grain: .025, vignette: .08 },
  { id: 'vintage', name: '빈티지', exposure: .01, contrast: .88, saturation: .82, gain: [1.06, 1.02, .90], lift: .10, grain: .045, vignette: .18 },
  { id: 'mono', name: '모노 느와르', exposure: .03, contrast: 1.18, saturation: 0, gain: [1, 1, 1], lift: .02, weights: [.35, .55, .10], grain: 0, vignette: 0 }
];

const VERTEX = `attribute vec2 position; varying vec2 uv;
void main() { uv = position * .5 + .5; gl_Position = vec4(position, 0., 1.); }`;

const FRAGMENT = `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D camera; uniform vec4 crop; uniform float mirror;
uniform vec3 gain; uniform float exposure; uniform float lift;
uniform float contrast; uniform float saturation; uniform vec3 weights;
uniform float grain; uniform float vignette; uniform float seed;
varying vec2 uv;
void main() {
  vec2 point = vec2(mix(uv.x, 1. - uv.x, mirror), uv.y);
  vec3 color = texture2D(camera, crop.zw + point * crop.xy).rgb;
  color *= gain;
  color += exposure;
  color += lift * (1. - color) * (1. - color);
  color = (color - .5) * contrast + .5;
  color = mix(vec3(dot(color, weights)), color, saturation);
  if (vignette > 0.0) { float d = distance(uv, vec2(0.5)); color *= 1.0 - smoothstep(0.32, 0.88, d) * vignette; }
  if (grain > 0.0) { float n = fract(sin(dot(uv * 1000.0 + seed, vec2(12.9898, 78.233))) * 43758.5453) - 0.5; color += n * grain; }
  gl_FragColor = vec4(clamp(color, 0., 1.), 1.);
}`;

// Single-pass retouch + 6-filter shader (active only when retouch is ON and >=1 face is tracked).
// Order: reverse-UV bounded warp -> local outlier blemish softening -> edge-preserving skin smoothing
// -> under-eye shadow softening -> hue-preserving local exposure -> existing 6 filters -> vignette -> grain.
const RETOUCH_FRAGMENT = `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D camera; uniform sampler2D retouchMask;
uniform vec4 crop; uniform float mirror; uniform float ratio; uniform vec2 texel;
uniform vec3 gain; uniform float exposure; uniform float lift;
uniform float contrast; uniform float saturation; uniform vec3 weights;
uniform float grain; uniform float vignette; uniform float seed;
uniform float uSkinStrength; uniform float uToneStrength;
uniform float uUnderEyeStrength; uniform float uBlemishStrength;
uniform float uWarpActive; uniform float uTapMode; uniform float uFaceCount;
uniform vec4 uEyeL[4]; uniform vec4 uEyeR[4];
uniform vec4 uJawL[4]; uniform vec4 uJawR[4];
uniform vec4 uJawDir[4]; uniform vec2 uDownDir[4];
varying vec2 uv;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec2 computeWarpDelta(vec2 p) {
  vec2 delta = vec2(0.0);
  float edgePin = smoothstep(0.0, 0.055, min(min(p.x, 1.0 - p.x), min(p.y, 1.0 - p.y)));
  if (edgePin <= 0.001) return delta;
  vec2 asp = vec2(ratio, 1.0);
  for (int i = 0; i < 4; i++) {
    if (float(i) >= uFaceCount) break;
    // Left eye radial enlargement (reverse lookup pulls toward eye center).
    if (uEyeL[i].w > 0.0005 && uEyeL[i].z > 0.005) {
      vec2 off = p - uEyeL[i].xy;
      float d = length(off * asp);
      float r = uEyeL[i].z * 1.45;
      if (d < r) {
        float t = 1.0 - d / r;
        float w = t * t * (3.0 - 2.0 * t);
        delta -= off * (w * clamp(uEyeL[i].w, 0.0, 0.14));
      }
    }
    // Right eye radial enlargement.
    if (uEyeR[i].w > 0.0005 && uEyeR[i].z > 0.005) {
      vec2 off = p - uEyeR[i].xy;
      float d = length(off * asp);
      float r = uEyeR[i].z * 1.45;
      if (d < r) {
        float t = 1.0 - d / r;
        float w = t * t * (3.0 - 2.0 * t);
        delta -= off * (w * clamp(uEyeR[i].w, 0.0, 0.14));
      }
    }
    // Left jawline/cheek inward contour pull (reverse lookup shifts outward).
    if (uJawL[i].w > 0.0005 && uJawL[i].z > 0.01) {
      vec2 off = p - uJawL[i].xy;
      float d = length(off * asp);
      float r = uJawL[i].z;
      if (d < r) {
        float t = 1.0 - d / r;
        float w = t * t * (3.0 - 2.0 * t);
        delta -= uJawDir[i].xy * (w * clamp(uJawL[i].w, 0.0, 0.038));
      }
    }
    // Right jawline/cheek inward contour pull.
    if (uJawR[i].w > 0.0005 && uJawR[i].z > 0.01) {
      vec2 off = p - uJawR[i].xy;
      float d = length(off * asp);
      float r = uJawR[i].z;
      if (d < r) {
        float t = 1.0 - d / r;
        float w = t * t * (3.0 - 2.0 * t);
        delta -= uJawDir[i].zw * (w * clamp(uJawR[i].w, 0.0, 0.038));
      }
    }
  }
  delta *= edgePin;
  float mag = length(delta);
  if (mag > 0.032) delta *= (0.032 / mag);
  return delta;
}

void main() {
  vec2 point = vec2(mix(uv.x, 1. - uv.x, mirror), uv.y);
  if (uWarpActive > 0.5) {
    point = clamp(point + computeWarpDelta(point), 0.001, 0.999);
  }
  vec2 camUv = crop.zw + point * crop.xy;
  vec3 color = texture2D(camera, camUv).rgb;
  vec4 mask = texture2D(retouchMask, point);
  float anyMask = max(max(mask.r, mask.g), max(mask.b, mask.a));

  if (anyMask > 0.004) {
    vec2 stepUv = texel * crop.xy;

    // 1) Bounded local high-frequency outlier softening ("잡티 완화") inside interior skin core.
    if (mask.a > 0.004 && uBlemishStrength > 0.001) {
      vec2 br = stepUv * 2.4;
      vec3 n0 = texture2D(camera, camUv + vec2( br.x, 0.0)).rgb;
      vec3 n1 = texture2D(camera, camUv + vec2(-br.x, 0.0)).rgb;
      vec3 n2 = texture2D(camera, camUv + vec2(0.0,  br.y)).rgb;
      vec3 n3 = texture2D(camera, camUv + vec2(0.0, -br.y)).rgb;
      vec3 n4 = texture2D(camera, camUv + vec2( br.x,  br.y) * 0.72).rgb;
      vec3 n5 = texture2D(camera, camUv + vec2(-br.x,  br.y) * 0.72).rgb;
      vec3 n6 = texture2D(camera, camUv + vec2( br.x, -br.y) * 0.72).rgb;
      vec3 n7 = texture2D(camera, camUv + vec2(-br.x, -br.y) * 0.72).rgb;
      float y0 = luma(n0), y1 = luma(n1), y2 = luma(n2), y3 = luma(n3);
      float y4 = luma(n4), y5 = luma(n5), y6 = luma(n6), y7 = luma(n7);
      float yMin = min(min(min(y0, y1), min(y2, y3)), min(min(y4, y5), min(y6, y7)));
      float yMax = max(max(max(y0, y1), max(y2, y3)), max(max(y4, y5), max(y6, y7)));
      float ringSpread = yMax - yMin;
      vec3 ringMean = (n0 + n1 + n2 + n3 + n4 + n5 + n6 + n7) * 0.125;
      float ringY = luma(ringMean);
      float curY = luma(color);
      float darkDiff = ringY - curY;
      float redSpike = (color.r - color.g) - (ringMean.r - ringMean.g);
      // Only attenuate localized small dark/red outliers surrounded by smooth skin; reject hair/edges/moles.
      float smoothGuard = 1.0 - smoothstep(0.07, 0.15, ringSpread);
      float darkOutlier = smoothstep(0.032, 0.09, darkDiff) * (1.0 - smoothstep(0.24, 0.34, darkDiff));
      float redOutlier = smoothstep(0.030, 0.09, redSpike) * (1.0 - smoothstep(0.22, 0.32, redSpike));
      float spotFactor = clamp(max(darkOutlier, redOutlier * 0.85), 0.0, 1.0) * smoothGuard;
      color = mix(color, ringMean, clamp(uBlemishStrength * mask.a * spotFactor, 0.0, 0.65));
    }

    // 2) Edge-preserving skin smoothing with fine micro-texture preservation ("피부결 정돈").
    if (mask.r > 0.004 && uSkinStrength > 0.001) {
      vec3 sum = color;
      float wSum = 1.0;
      float invSigma = 1.0 / (2.0 * 0.085 * 0.085);
      vec2 s1 = stepUv * 1.85;
      vec3 c1 = texture2D(camera, camUv + vec2( s1.x, 0.0)).rgb;
      vec3 c2 = texture2D(camera, camUv + vec2(-s1.x, 0.0)).rgb;
      vec3 c3 = texture2D(camera, camUv + vec2(0.0,  s1.y)).rgb;
      vec3 c4 = texture2D(camera, camUv + vec2(0.0, -s1.y)).rgb;
      vec3 d1 = c1 - color; float w1 = exp(-dot(d1, d1) * invSigma); sum += c1 * w1; wSum += w1;
      vec3 d2 = c2 - color; float w2 = exp(-dot(d2, d2) * invSigma); sum += c2 * w2; wSum += w2;
      vec3 d3 = c3 - color; float w3 = exp(-dot(d3, d3) * invSigma); sum += c3 * w3; wSum += w3;
      vec3 d4 = c4 - color; float w4 = exp(-dot(d4, d4) * invSigma); sum += c4 * w4; wSum += w4;
      if (uTapMode > 0.5) {
        vec2 s2 = stepUv * 3.1;
        vec3 c5 = texture2D(camera, camUv + vec2( s2.x,  s2.y)).rgb;
        vec3 c6 = texture2D(camera, camUv + vec2(-s2.x,  s2.y)).rgb;
        vec3 c7 = texture2D(camera, camUv + vec2( s2.x, -s2.y)).rgb;
        vec3 c8 = texture2D(camera, camUv + vec2(-s2.x, -s2.y)).rgb;
        vec3 d5 = c5 - color; float w5 = exp(-dot(d5, d5) * invSigma) * 0.72; sum += c5 * w5; wSum += w5;
        vec3 d6 = c6 - color; float w6 = exp(-dot(d6, d6) * invSigma) * 0.72; sum += c6 * w6; wSum += w6;
        vec3 d7 = c7 - color; float w7 = exp(-dot(d7, d7) * invSigma) * 0.72; sum += c7 * w7; wSum += w7;
        vec3 d8 = c8 - color; float w8 = exp(-dot(d8, d8) * invSigma) * 0.72; sum += c8 * w8; wSum += w8;
      }
      vec3 smoothed = sum / wSum;
      // Retain subtle high-frequency grain/pore micro-texture so skin stays natural.
      vec3 naturalSmooth = mix(smoothed, color, 0.18);
      color = mix(color, naturalSmooth, clamp(uSkinStrength * mask.r, 0.0, 0.58));
    }

    // 3) Under-eye crescent shadow softening ("눈밑 정돈") with lash/glasses contrast guard.
    if (mask.g > 0.004 && uUnderEyeStrength > 0.001) {
      vec2 faceDown = uDownDir[0];
      float bestDist = 1e6;
      vec2 asp = vec2(ratio, 1.0);
      for (int i = 0; i < 4; i++) {
        if (float(i) >= uFaceCount) break;
        vec2 midEye = 0.5 * (uEyeL[i].xy + uEyeR[i].xy);
        float dEye = length((point - midEye) * asp);
        if (dEye < bestDist) { bestDist = dEye; faceDown = uDownDir[i]; }
      }
      vec2 downStep = faceDown * (crop.xy * 0.036);
      vec3 cheekRef = texture2D(camera, clamp(camUv + downStep, 0.001, 0.999)).rgb;
      float curY = luma(color);
      float refY = luma(cheekRef);
      float deficit = clamp(refY - curY, 0.0, 0.18);
      // Guard dark lashes, glasses rims, and deep crease lines from being washed out.
      float darkFloorGuard = smoothstep(0.06, 0.22, curY);
      float liftAmt = deficit * uUnderEyeStrength * mask.g * darkFloorGuard * 0.85;
      float gainScale = 1.0 + liftAmt / max(curY, 0.10);
      color = clamp(color * min(gainScale, 1.24), 0.0, 1.0);
    }

    // 4) Hue-preserving local face shadow-lift & highlight protection ("얼굴 밝기·음영 균형").
    // Avoids fixed RGB skin thresholds and prevents gray/chalky whitening on darker skin tones.
    if (mask.b > 0.004 && uToneStrength > 0.001) {
      float curY = luma(color);
      float darkGuard = smoothstep(0.03, 0.20, curY);
      float highlightGuard = (1.0 - curY) * (1.0 - curY);
      float liftAmt = uToneStrength * mask.b * darkGuard * highlightGuard;
      float scale = 1.0 + liftAmt / max(curY, 0.10);
      color = clamp(color * min(scale, 1.22), 0.0, 1.0);
    }
  }

  // 5) Existing 6 color filters + vignette + grain applied AFTER retouch so grain stays crisp.
  color *= gain;
  color += exposure;
  color += lift * (1. - color) * (1. - color);
  color = (color - .5) * contrast + .5;
  color = mix(vec3(dot(color, weights)), color, saturation);
  if (vignette > 0.0) { float d = distance(uv, vec2(0.5)); color *= 1.0 - smoothstep(0.32, 0.88, d) * vignette; }
  if (grain > 0.0) { float n = fract(sin(dot(uv * 1000.0 + seed, vec2(12.9898, 78.233))) * 43758.5453) - 0.5; color += n * grain; }
  gl_FragColor = vec4(clamp(color, 0., 1.), 1.);
}`;

// One texture and one shader pass serve the live preview and every capture.
// No Canvas 2D filter, CPU pixel loop or per-frame texture allocation is used.
export function createCameraEffects(video, canvas, { ratio, mirror, filterId = 'natural', retouch = null, onError = () => {}, onRetouchError = () => {} }) {
  let gl, program, retouchProgram = null, buffer, texture, maskTexture = null, disposed = false, wanted = false, frameId = 0;
  let uploadedWidth = 0, uploadedHeight = 0, uploadedTime = -1, uploadedAt = -Infinity, frames = 0, lastFrame = -Infinity;
  let uploadedMaskVersion = -1, uploadedMaskSize = 0, frameCounter = 0;
  const shaders = [], uniforms = {}, rUniforms = {};
  let preset = FILTERS.find(item => item.id === filterId) || FILTERS[0];

  function stopFrame() {
    if (video.requestVideoFrameCallback && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(frameId);
    else cancelAnimationFrame(frameId);
    frameId = 0;
  }

  function dispose() {
    if (disposed) return;
    disposed = true; wanted = false; stopFrame();
    document.removeEventListener('visibilitychange', visibility);
    canvas.removeEventListener('webglcontextlost', contextLost);
    retouch?.stopTracking?.({ clear: true });
    if (gl) {
      if (texture) gl.deleteTexture(texture);
      if (maskTexture) gl.deleteTexture(maskTexture);
      if (buffer) gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
      if (retouchProgram) gl.deleteProgram(retouchProgram);
      shaders.forEach(shader => gl.deleteShader(shader));
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    canvas.dataset.renderState = 'disposed'; canvas.width = canvas.height = 1;
  }

  function compile(type, source) {
    const shader = gl.createShader(type); shaders.push(shader);
    gl.shaderSource(shader, source); gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('카메라 필터를 준비하지 못했어요.');
    return shader;
  }

  function tryInitRetouchProgram() {
    let vs = null, fs = null, prog = null;
    try {
      vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs, VERTEX); gl.compileShader(vs);
      if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) throw new Error('Retouch VS compile failed');
      fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, RETOUCH_FRAGMENT); gl.compileShader(fs);
      if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) throw new Error('Retouch FS compile failed');
      prog = gl.createProgram();
      gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('Retouch program link failed');
      shaders.push(vs, fs);
      retouchProgram = prog;
      for (const name of [
        'camera', 'retouchMask', 'crop', 'mirror', 'ratio', 'texel',
        'gain', 'exposure', 'lift', 'contrast', 'saturation', 'weights', 'grain', 'vignette', 'seed',
        'uSkinStrength', 'uToneStrength', 'uUnderEyeStrength', 'uBlemishStrength',
        'uWarpActive', 'uTapMode', 'uFaceCount',
        'uEyeL[0]', 'uEyeR[0]', 'uJawL[0]', 'uJawR[0]', 'uJawDir[0]', 'uDownDir[0]'
      ]) {
        rUniforms[name] = gl.getUniformLocation(retouchProgram, name);
      }
      maskTexture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, maskTexture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
      uploadedMaskSize = 1;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
    } catch (error) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (prog) gl.deleteProgram(prog);
      retouchProgram = null;
      if (maskTexture) { gl.deleteTexture(maskTexture); maskTexture = null; }
      onRetouchError(error);
    }
  }

  function applyCommonFilterUniforms(u, cx, cy, ox, oy) {
    gl.uniform4f(u.crop, cx, cy, ox, oy);
    gl.uniform1f(u.mirror, mirror ? 1 : 0);
    gl.uniform3fv(u.gain, preset.gain); gl.uniform1f(u.exposure, preset.exposure);
    gl.uniform1f(u.lift, preset.lift); gl.uniform1f(u.contrast, preset.contrast);
    gl.uniform1f(u.saturation, preset.saturation);
    gl.uniform3fv(u.weights, preset.weights || [.2126, .7152, .0722]);
    gl.uniform1f(u.grain, preset.grain); gl.uniform1f(u.vignette, preset.vignette);
    gl.uniform1f(u.seed, (frames % 997) * .13);
  }

  function bindPositionAttr(prog) {
    const pos = gl.getAttribLocation(prog, 'position');
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
  }

  function draw({ isSnapshot = false } = {}) {
    if (disposed || gl.isContextLost()) throw new Error('카메라 필터 연결이 끊겼어요.');
    if (!video.videoWidth || video.readyState < 2) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    const now = performance.now();
    let frameChanged = false;
    if (uploadedWidth !== video.videoWidth || uploadedHeight !== video.videoHeight) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('이 브라우저에서는 카메라 필터를 사용할 수 없어요.');
      uploadedWidth = video.videoWidth; uploadedHeight = video.videoHeight;
      uploadedAt = now;
      frameChanged = true;
    } else if (uploadedTime !== video.currentTime || now - uploadedAt >= 1000 / 30 - 1) {
      // Live-camera time can remain unchanged on some browser media paths.
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
      uploadedAt = now;
      frameChanged = true;
    }
    uploadedTime = video.currentTime;
    if (frameChanged) frameCounter++;

    const sourceRatio = video.videoWidth / video.videoHeight;
    const x = sourceRatio > ratio ? ratio / sourceRatio : 1;
    const y = sourceRatio > ratio ? 1 : sourceRatio / ratio;
    const ox = (1 - x) / 2, oy = (1 - y) / 2;

    let packet = null;
    if (retouch && retouchProgram) {
      const coordKey = `${uploadedWidth}x${uploadedHeight}:${ratio.toFixed(4)}:${mirror ? 1 : 0}`;
      const frameKey = `${uploadedWidth}x${uploadedHeight}:${frameCounter}`;
      packet = retouch.stepFrame({
        video,
        crop: { cx: x, cy: y, ox, oy },
        coordKey,
        frameKey,
        now,
        allowDispatch: !isSnapshot
      });
    }

    const useRetouch = Boolean(
      retouchProgram &&
      maskTexture &&
      packet?.profile?.active &&
      packet?.uniforms?.faceCount > 0
    );

    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    if (useRetouch) {
      gl.useProgram(retouchProgram);
      bindPositionAttr(retouchProgram);
      gl.uniform1i(rUniforms.camera, 0);
      gl.uniform1i(rUniforms.retouchMask, 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, maskTexture);
      if (packet.maskVersion !== uploadedMaskVersion) {
        if (uploadedMaskSize !== packet.maskSize) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, packet.maskSize, packet.maskSize, 0, gl.RGBA, gl.UNSIGNED_BYTE, packet.maskPixels);
          uploadedMaskSize = packet.maskSize;
        } else {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, packet.maskSize, packet.maskSize, gl.RGBA, gl.UNSIGNED_BYTE, packet.maskPixels);
        }
        uploadedMaskVersion = packet.maskVersion;
      }
      gl.activeTexture(gl.TEXTURE0);
      applyCommonFilterUniforms(rUniforms, x, y, ox, oy);
      gl.uniform1f(rUniforms.ratio, ratio);
      gl.uniform2f(rUniforms.texel, 1 / Math.max(1, uploadedWidth), 1 / Math.max(1, uploadedHeight));
      gl.uniform1f(rUniforms.uSkinStrength, packet.profile.skin);
      gl.uniform1f(rUniforms.uToneStrength, packet.profile.tone);
      gl.uniform1f(rUniforms.uUnderEyeStrength, packet.profile.underEye);
      gl.uniform1f(rUniforms.uBlemishStrength, packet.profile.blemish);
      gl.uniform1f(rUniforms.uWarpActive, packet.uniforms.warpActive ? 1 : 0);
      gl.uniform1f(rUniforms.uTapMode, packet.profile.tapMode);
      gl.uniform1f(rUniforms.uFaceCount, packet.uniforms.faceCount);
      gl.uniform4fv(rUniforms['uEyeL[0]'], packet.uniforms.eyeL);
      gl.uniform4fv(rUniforms['uEyeR[0]'], packet.uniforms.eyeR);
      gl.uniform4fv(rUniforms['uJawL[0]'], packet.uniforms.jawL);
      gl.uniform4fv(rUniforms['uJawR[0]'], packet.uniforms.jawR);
      gl.uniform4fv(rUniforms['uJawDir[0]'], packet.uniforms.jawDir);
      gl.uniform2fv(rUniforms['uDownDir[0]'], packet.uniforms.downDir);
      canvas.dataset.retouchActive = 'true';
    } else {
      // Exact baseline program: bit-identical output & zero retouch GPU cost when OFF or 0 faces.
      gl.useProgram(program);
      bindPositionAttr(program);
      gl.uniform1i(uniforms.camera, 0);
      applyCommonFilterUniforms(uniforms, x, y, ox, oy);
      canvas.dataset.retouchActive = 'false';
    }

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    canvas.dataset.frames = String(++frames);
  }

  function schedule() {
    if (!wanted || disposed || document.hidden) return;
    frameId = video.requestVideoFrameCallback ? video.requestVideoFrameCallback(tick) : requestAnimationFrame(tick);
  }

  function tick(time) {
    frameId = 0;
    if (!wanted || disposed || document.hidden) return;
    try { if (time - lastFrame >= 1000 / 30 - 1) { draw(); lastFrame = time; } }
    catch (error) { wanted = false; onError(error); return; }
    schedule();
  }

  function visibility() {
    stopFrame();
    if (document.hidden) retouch?.stopTracking?.({ clear: false });
    else if (wanted && !disposed) retouch?.startTracking?.();
    schedule();
  }

  function contextLost(event) {
    event.preventDefault(); stopFrame();
    retouch?.stopTracking?.({ clear: true });
    if (!disposed) { wanted = false; onError(new Error('카메라 필터 연결이 끊겼어요. 다시 준비해 주세요.')); }
  }

  try {
    gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!gl) return null;
    program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('카메라 필터 연결에 실패했어요.');
    gl.useProgram(program);
    buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,1,1]), gl.STATIC_DRAW);
    bindPositionAttr(program);
    for (const name of ['camera','crop','mirror','gain','exposure','lift','contrast','saturation','weights','grain','vignette','seed']) uniforms[name] = gl.getUniformLocation(program, name);
    texture = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.uniform1i(uniforms.camera, 0);
    if (retouch) tryInitRetouchProgram();
    canvas.width = 1000; canvas.height = Math.round(canvas.width / ratio);
    gl.viewport(0, 0, canvas.width, canvas.height);
    if (retouch && retouchProgram) retouch.startTracking?.();
    draw(); canvas.dataset.filter = preset.id; canvas.dataset.renderState = 'active';
    canvas.addEventListener('webglcontextlost', contextLost);
    document.addEventListener('visibilitychange', visibility);
    wanted = true; schedule();
  } catch { dispose(); return null; }

  return {
    canvas,
    hasRetouchShader: () => Boolean(retouchProgram),
    setFilter(id) {
      preset = FILTERS.find(item => item.id === id) || FILTERS[0];
      canvas.dataset.filter = preset.id; draw({ isSnapshot: true });
    },
    redraw() {
      draw({ isSnapshot: true });
    },
    snapshot(width = 1000, targetCanvas = null) {
      draw({ isSnapshot: true });
      const copy = targetCanvas || document.createElement('canvas'), height = Math.round(width / ratio);
      if (copy.width !== width || copy.height !== height) { copy.width = width; copy.height = height; }
      copy.getContext('2d').drawImage(canvas, 0, 0, copy.width, copy.height);
      return copy;
    },
    dispose
  };
}
