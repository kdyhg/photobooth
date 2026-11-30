export const FILTERS = [
  { id: 'natural', name: '내추럴', exposure: .03, contrast: .98, saturation: .95, gain: [1, .99, 1.03], lift: .02 },
  { id: 'peach', name: '피치 클리어', exposure: .07, contrast: .95, saturation: .92, gain: [1.03, .98, 1.04], lift: .05 },
  { id: 'warm', name: '필름 웜', exposure: .02, contrast: .93, saturation: .88, gain: [1.05, 1.01, .93], lift: .07 },
  { id: 'mono', name: '모노 느와르', exposure: .03, contrast: 1.18, saturation: 0, gain: [1, 1, 1], lift: .02, weights: [.35, .55, .10] }
];

const VERTEX = `attribute vec2 position; varying vec2 uv;
void main() { uv = position * .5 + .5; gl_Position = vec4(position, 0., 1.); }`;
const FRAGMENT = `precision mediump float;
uniform sampler2D camera; uniform vec4 crop; uniform float mirror;
uniform vec3 gain; uniform float exposure; uniform float lift;
uniform float contrast; uniform float saturation; uniform vec3 weights;
varying vec2 uv;
void main() {
  vec2 point = vec2(mix(uv.x, 1. - uv.x, mirror), uv.y);
  vec3 color = texture2D(camera, crop.zw + point * crop.xy).rgb;
  color *= gain;
  color += exposure;
  color += lift * (1. - color) * (1. - color);
  color = (color - .5) * contrast + .5;
  color = mix(vec3(dot(color, weights)), color, saturation);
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
    for (const name of ['camera','crop','mirror','gain','exposure','lift','contrast','saturation','weights']) uniforms[name] = gl.getUniformLocation(program, name);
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
    snapshot(width = 1000) {
      draw();
      const copy = document.createElement('canvas'); copy.width = width; copy.height = Math.round(width / ratio);
      copy.getContext('2d').drawImage(canvas, 0, 0, copy.width, copy.height);
      return copy;
    },
    dispose
  };
}
