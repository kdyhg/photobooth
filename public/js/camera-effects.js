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

// One texture and one shader pass serve the live preview and every capture.
// No Canvas 2D filter, CPU pixel loop or per-frame texture allocation is used.
export function createCameraEffects(video, canvas, { ratio, mirror, filterId = 'natural', onError = () => {} }) {
  let gl, program, buffer, texture, disposed = false, wanted = false, frameId = 0;
  let uploadedWidth = 0, uploadedHeight = 0, uploadedTime = -1, uploadedAt = -Infinity, frames = 0, lastFrame = -Infinity;
  const shaders = [], uniforms = {};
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
    if (gl) {
      if (texture) gl.deleteTexture(texture);
      if (buffer) gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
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
  function draw() {
    if (disposed || gl.isContextLost()) throw new Error('카메라 필터 연결이 끊겼어요.');
    if (!video.videoWidth || video.readyState < 2) return;
    gl.useProgram(program); gl.bindTexture(gl.TEXTURE_2D, texture);
    if (uploadedWidth !== video.videoWidth || uploadedHeight !== video.videoHeight) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('이 브라우저에서는 카메라 필터를 사용할 수 없어요.');
      uploadedWidth = video.videoWidth; uploadedHeight = video.videoHeight;
      uploadedAt = performance.now();
    } else if (uploadedTime !== video.currentTime || performance.now()-uploadedAt >= 1000/30-1) {
      // Live-camera time can remain unchanged on some browser media paths.
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video); uploadedAt = performance.now();
    }
    uploadedTime = video.currentTime;
    const sourceRatio = video.videoWidth / video.videoHeight;
    const x = sourceRatio > ratio ? ratio / sourceRatio : 1;
    const y = sourceRatio > ratio ? 1 : sourceRatio / ratio;
    gl.uniform4f(uniforms.crop, x, y, (1 - x) / 2, (1 - y) / 2);
    gl.uniform1f(uniforms.mirror, mirror ? 1 : 0);
    gl.uniform3fv(uniforms.gain, preset.gain); gl.uniform1f(uniforms.exposure, preset.exposure);
    gl.uniform1f(uniforms.lift, preset.lift); gl.uniform1f(uniforms.contrast, preset.contrast);
    gl.uniform1f(uniforms.saturation, preset.saturation);
    gl.uniform3fv(uniforms.weights, preset.weights || [.2126, .7152, .0722]);
    gl.uniform1f(uniforms.grain, preset.grain); gl.uniform1f(uniforms.vignette, preset.vignette);
    gl.uniform1f(uniforms.seed, (frames % 997) * .13);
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
  function visibility() { stopFrame(); schedule(); }
  function contextLost(event) {
    event.preventDefault(); stopFrame();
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
    const position = gl.getAttribLocation(program, 'position');
    gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    for (const name of ['camera','crop','mirror','gain','exposure','lift','contrast','saturation','weights','grain','vignette','seed']) uniforms[name] = gl.getUniformLocation(program, name);
    texture = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.uniform1i(uniforms.camera, 0);
    canvas.width = 1000; canvas.height = Math.round(canvas.width / ratio);
    gl.viewport(0, 0, canvas.width, canvas.height);
    draw(); canvas.dataset.filter = preset.id; canvas.dataset.renderState = 'active';
    canvas.addEventListener('webglcontextlost', contextLost);
    document.addEventListener('visibilitychange', visibility);
    wanted = true; schedule();
  } catch { dispose(); return null; }
  return {
    canvas,
    setFilter(id) {
      preset = FILTERS.find(item => item.id === id) || FILTERS[0];
      canvas.dataset.filter = preset.id; draw();
    },
    snapshot(width = 1000, targetCanvas = null) {
      draw();
      const copy = targetCanvas || document.createElement('canvas'), height = Math.round(width / ratio);
      if (copy.width !== width || copy.height !== height) { copy.width = width; copy.height = height; }
      copy.getContext('2d').drawImage(canvas, 0, 0, copy.width, copy.height);
      return copy;
    },
    dispose
  };
}
