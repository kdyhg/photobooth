import {
  WebGLRenderer, Scene, OrthographicCamera, Group, Mesh, MeshPhysicalMaterial,
  CanvasTexture, SRGBColorSpace, ACESFilmicToneMapping, HemisphereLight,
  DirectionalLight, PointLight, PMREMGenerator, CylinderGeometry, TorusGeometry,
  SphereGeometry, Shape, ExtrudeGeometry, RoundedBoxGeometry, RoomEnvironment
} from './vendor/three.js';

// No external models, textures, fonts or HDR files. All six objects are built here.
export function createHero(container) {
  let renderer, frame = 0, wanted = true, disposed = false, frames = 0;
  let scene, camera, objects, environment;
  const materials = new Set(), geometries = new Set(), textures = new Set();
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const landscape = matchMedia('(orientation: landscape)');
  const baseAngles = [Math.PI*2/3,Math.PI,Math.PI*4/3,Math.PI/3,0,-Math.PI/3];
  let elapsed = 0, lastTick = 0;
  const noop = { setActive() {}, dispose() {} };
  function gradient(colors) {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 128;
    const context = canvas.getContext('2d');
    const fill = context.createLinearGradient(0, 128, 100, 0);
    colors.forEach((color, i) => fill.addColorStop(i / Math.max(1, colors.length - 1), color));
    context.fillStyle = fill; context.fillRect(0, 0, 128, 128);
    const texture = new CanvasTexture(canvas); texture.colorSpace = SRGBColorSpace;
    textures.add(texture); return texture;
  }
  function clay(colors, extra = {}) {
    const material = new MeshPhysicalMaterial({ map: gradient(colors), roughness: .34, metalness: .05, clearcoat: .55, clearcoatRoughness: .25, envMapIntensity: .55, ...extra });
    materials.add(material); return material;
  }
  function mesh(group, geometry, material, position = [0,0,0]) {
    geometries.add(geometry); const object = new Mesh(geometry, material);
    object.position.set(...position); group.add(object); return object;
  }
  const box = (group, dimensions, material, position, radius = .15) => mesh(group, new RoundedBoxGeometry(...dimensions, 4, radius), material, position);
  function disc(group, radius, thickness, material, position) {
    const object = mesh(group, new CylinderGeometry(radius, radius, thickness, 40), material, position);
    object.rotation.x = Math.PI / 2; return object;
  }
  function extrude(group, shape, material, depth = .3, position = [0,0,0]) {
    const geometry = new ExtrudeGeometry(shape, { depth, bevelEnabled: true, bevelThickness: .16, bevelSize: .14, bevelSegments: 8, steps: 1, curveSegments: 20 });
    geometry.center(); return mesh(group, geometry, material, position);
  }
  function cameraObject(palette) {
    const group = new Group();
    box(group, [2.35,1.55,.88], palette.coral, [0,0,0], .25);
    box(group, [.46,.18,.38], palette.silver, [.63,.84,0], .08);
    box(group, [.58,.2,.5], palette.coral, [-.6,.8,0], .08);
    disc(group, .65, .35, palette.coral, [.32,-.05,.53]);
    mesh(group, new TorusGeometry(.49,.095,12,40), palette.peach, [.32,-.05,.76]);
    disc(group, .405, .08, palette.glass, [.32,-.05,.78]);
    mesh(group, new SphereGeometry(.105,16,12), palette.white, [.46,.12,.84]).scale.set(1,1,.35);
    mesh(group, new SphereGeometry(.07,16,12), palette.cyan, [-.79,.36,.48]);
    box(group, [.35,.13,.05], palette.ink, [-.69,-.23,.47], .04);
    group.rotation.set(-.12,-.28,-.16); return group;
  }
  function photoObject(palette) {
    const group = new Group();
    const back = box(group, [1.25,2.45,.12], palette.peach, [.13,.05,-.1], .1); back.rotation.z = -.14;
    box(group, [1.2,2.55,.14], palette.white, [0,0,.05], .09);
    for (let i = 0; i < 4; i++) box(group, [.98,.43,.025], i % 2 ? palette.blue : palette.peach, [0,.89 - i * .5,.14], .055);
    box(group, [.47,.035,.025], palette.ink, [0,-1.14,.14], .015);
    group.rotation.set(.08,.18,.2); return group;
  }
  function albumObject(palette) {
    const group = new Group();
    box(group, [1.88,2.25,.16], palette.blue, [0,0,-.26], .15);
    box(group, [1.66,2.04,.37], palette.white, [.03,0,-.04], .1);
    for (let i = 0; i < 3; i++) box(group, [1.65,.018,.02], palette.silver, [.03,-.7+i*.12,.157], .007);
    box(group, [1.88,2.25,.18], palette.blue, [0,0,.25], .16);
    box(group, [.22,2.23,.62], palette.blue, [-.85,0,0], .1);
    const bookmark = new Shape(); bookmark.moveTo(-.14,.1); bookmark.lineTo(.14,.1); bookmark.lineTo(.14,-.75); bookmark.lineTo(0,-.61); bookmark.lineTo(-.14,-.75); bookmark.closePath();
    extrude(group, bookmark, palette.peach, .05, [.35,-1.1,-.1]);
    // Embossed, rounded four-photo motif on the cover.
    for (let i = 0; i < 4; i++) box(group, [.25,.3,.026], palette.blueLight, [-.2+(i%2)*.33,.24-Math.floor(i/2)*.38,.36], .06);
    group.rotation.set(.05,-.4,-.15); return group;
  }
  function bubbleShape() {
    const shape = new Shape();
    shape.moveTo(-.7,-.4); shape.quadraticCurveTo(-1,-.35,-1,0); shape.bezierCurveTo(-1,.85,1,.85,1,0);
    shape.quadraticCurveTo(1,-.48,.15,-.5); shape.lineTo(-.36,-.87); shape.lineTo(-.23,-.48); shape.closePath();
    return shape;
  }
  function bubbleObject(palette) {
    const group = new Group();
    extrude(group, bubbleShape(), palette.peach, .4, [.38,.35,-.27]);
    extrude(group, bubbleShape(), palette.blue, .48, [-.38,-.24,.25]);
    for (let i = 0; i < 3; i++) mesh(group, new SphereGeometry(.07,12,10), palette.white, [-.76 + .34*i,-.2,.65]);
    group.rotation.set(.08,.1,-.1); return group;
  }
  function puzzleObject(palette) {
    const group = new Group(), shape = new Shape();
    shape.moveTo(-.85,-.85); shape.lineTo(-.2,-.85); shape.bezierCurveTo(-.65,-.27,.55,-.27,.2,-.85);
    shape.lineTo(.85,-.85); shape.lineTo(.85,-.2); shape.bezierCurveTo(1.5,-.65,1.5,.65,.85,.2);
    shape.lineTo(.85,.85); shape.lineTo(.2,.85); shape.bezierCurveTo(.65,1.5,-.65,1.5,-.2,.85);
    shape.lineTo(-.85,.85); shape.lineTo(-.85,.2); shape.bezierCurveTo(-.2,.65,-.2,-.65,-.85,-.2); shape.closePath();
    extrude(group, shape, palette.coral, .42); group.rotation.set(.12,-.27,.16); return group;
  }
  function filmObject(palette) {
    const group = new Group();
    disc(group, .95, .48, palette.blue, [0,0,0]);
    disc(group, .79, .07, palette.peach, [0,0,.3]);
    disc(group, .2, .08, palette.ink, [0,0,.35]);
    for (let i = 0; i < 5; i++) {
      const angle = i * Math.PI * 2 / 5;
      disc(group, .14, .025, palette.ink, [Math.cos(angle)*.48, Math.sin(angle)*.48, .35]);
    }
    box(group, [1.2,.52,.1], palette.blue, [.93,-.59,-.12], .1);
    for (let i = 0; i < 4; i++) for (const y of [-.73,-.45]) box(group, [.075,.065,.025], palette.white, [.62 + i*.2,y,-.055], .02);
    group.rotation.set(-.1,.3,-.2); return group;
  }
  function pause() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0; lastTick = 0;
    if (!disposed && renderer) container.dataset.renderState = 'paused';
  }
  function resize() {
    if (!renderer || disposed) return;
    const { width, height } = container.getBoundingClientRect();
    if (!width || !height) return;
    const viewHeight = 10, viewWidth = 10 * width / height;
    camera.left = -viewWidth/2; camera.right = viewWidth/2; camera.top = 5; camera.bottom = -5; camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width,height,false);
    container.dataset.pixelRatio = String(renderer.getPixelRatio());
    objects.forEach((object, i) => {
      object.userData.orbitX = viewWidth * .365;
      const angle = baseAngles[i] + elapsed*.035;
      object.position.set(Math.cos(angle)*object.userData.orbitX, Math.sin(angle)*3.15, 0);
      object.scale.setScalar(Math.min(1.04, viewWidth / 16.5)*.5);
    });
    renderer.render(scene,camera);
  }
  let lastPaint = 0;
  function tick(now) {
    if (!wanted || document.hidden || !landscape.matches || disposed) { pause(); return; }
    if (lastTick) elapsed += Math.min((now-lastTick)/1000,.1);
    lastTick = now;
    if (now - lastPaint > 32) {
      lastPaint = now;
      objects.forEach((object,i) => {
        const t = elapsed, phase = i * 1.17, angle = baseAngles[i]+t*.035;
        object.position.x = Math.cos(angle)*object.userData.orbitX;
        object.position.y = Math.sin(angle)*3.15 + Math.sin(t*(.4+i*.025)+phase)*.06;
        object.rotation.x = object.userData.tilt[0] + Math.sin(t*.43 + phase)*.07;
        object.rotation.y = object.userData.tilt[1] + Math.cos(t*.36 + phase)*.1;
        object.rotation.z = object.userData.tilt[2] + Math.sin(t*.38 + phase)*.055;
      });
      try { renderer.render(scene,camera); container.dataset.frames = String(++frames); }
      catch { pause(); container.dataset.renderState = 'unavailable'; return; }
    }
    frame = requestAnimationFrame(tick);
  }
  function sync() {
    pause();
    if (!wanted || document.hidden || !landscape.matches || disposed) return;
    resize();
    if (reducedMotion.matches) { container.dataset.renderState = 'static'; return; }
    container.dataset.renderState = 'running'; frame = requestAnimationFrame(tick);
  }
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('webgl2', { alpha: false, antialias: true, powerPreference: 'low-power' });
    if (!context) { container.dataset.renderState = 'unavailable'; return noop; }
    renderer = new WebGLRenderer({ canvas, context, antialias: true, alpha: false, powerPreference: 'low-power' });
    renderer.setClearColor(0x000000,1); renderer.outputColorSpace = SRGBColorSpace; renderer.toneMapping = ACESFilmicToneMapping; renderer.toneMappingExposure = 1.1;
    scene = new Scene(); camera = new OrthographicCamera(-8,8,5,-5,.1,100); camera.position.z = 20;
    const pmrem = new PMREMGenerator(renderer), room = new RoomEnvironment();
    environment = pmrem.fromScene(room,.04); scene.environment = environment.texture; room.dispose(); pmrem.dispose();
    scene.add(new HemisphereLight(0xffffff,0x34214b,.8));
    const key = new DirectionalLight(0xffffff,2); key.position.set(-3,5,7); scene.add(key);
    const blueRim = new PointLight(0x405aff,18,25); blueRim.position.set(-5,2,3); scene.add(blueRim);
    const coralRim = new PointLight(0xffa68a,15,25); coralRim.position.set(6,-2,4); scene.add(coralRim);
    const palette = {
      coral: clay(['#bd2839','#f16843','#ffc088']), peach: clay(['#ec779a','#ffb0a0','#ffe1b9']),
      blue: clay(['#17128a','#313bde','#5587ff']), blueLight: clay(['#2723b5','#626fff']),
      white: clay(['#c8cbd3','#ffffff']), silver: clay(['#777d92','#e7ecf1'],{metalness:.65}),
      ink: clay(['#0d102a','#242d47']), glass: clay(['#07172e','#2c5873'],{roughness:.28}),
      cyan: clay(['#36d8de','#c7ffff'],{emissive:0x1a7777,emissiveIntensity:.6})
    };
    // Left: camera, photographs, album. Right: bubbles, puzzle, film roll.
    objects = [cameraObject(palette),photoObject(palette),albumObject(palette),bubbleObject(palette),puzzleObject(palette),filmObject(palette)];
    objects.forEach(object => { object.userData.tilt = object.rotation.toArray().slice(0,3); scene.add(object); });
    container.append(canvas); container.dataset.objectCount = '6'; container.dataset.frames = '0';
    window.addEventListener('resize',sync); document.addEventListener('visibilitychange',sync);
    landscape.addEventListener('change',sync); reducedMotion.addEventListener('change',sync);
    canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); pause(); container.dataset.renderState = 'unavailable'; });
    sync();
  } catch {
    if (frame) cancelAnimationFrame(frame);
    renderer?.dispose(); container.replaceChildren(); container.dataset.renderState = 'unavailable'; return noop;
  }
  return {
    setActive(active) { wanted = active; sync(); },
    dispose() {
      pause(); disposed = true;
      window.removeEventListener('resize',sync); document.removeEventListener('visibilitychange',sync);
      landscape.removeEventListener('change',sync); reducedMotion.removeEventListener('change',sync);
      geometries.forEach(item => item.dispose()); materials.forEach(item => item.dispose()); textures.forEach(item => item.dispose()); environment?.dispose(); renderer.dispose(); container.replaceChildren();
    }
  };
}
