/**
 * Minimal WebGL2 sphere viewer: draws the baked texture on a sphere so you can
 * judge the unwrap exactly as the game will wrap it.
 */

const VERT = `#version 300 es
in vec3 aPos;
in vec2 aUV;
uniform mat4 uProj;
uniform mat4 uView;
out vec2 vUV;
out vec3 vNormal;
void main() {
  vUV = aUV;
  vNormal = normalize(aPos);
  gl_Position = uProj * uView * vec4(aPos, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vUV;
in vec3 vNormal;
uniform sampler2D uTex;
uniform float uHasTex;
uniform float uFlipV;
uniform float uSeamFix;
out vec4 fragColor;

void main() {
  vec3 N = normalize(vNormal);
  vec3 L = normalize(vec3(-0.45, 0.7, 0.85));
  float diff = max(dot(N, L), 0.0);
  float rim = pow(1.0 - max(dot(N, vec3(0.0, 0.0, 1.0)), 0.0), 2.5);
  vec3 ambient = vec3(0.20, 0.24, 0.30);

  vec2 uv = vUV;
  if (uFlipV > 0.5) uv.y = 1.0 - uv.y;

  vec3 base;
  if (uHasTex > 0.5) {
    base = texture(uTex, uv).rgb;
  } else {
    base = vec3(0.85);
  }

  vec3 col = base * (ambient + diff * 0.95) + rim * 0.25;
  fragColor = vec4(col, 1.0);
}`;

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader failed: ${log}`);
  }
  return sh;
}

function sphereGeometry(segments = 64, rings = 48) {
  const pos = [];
  const uv = [];
  const idx = [];
  for (let y = 0; y <= rings; y++) {
    const v = y / rings;
    const theta = v * Math.PI;
    for (let x = 0; x <= segments; x++) {
      const u = x / segments;
      const phi = u * Math.PI * 2;
      pos.push(
        Math.sin(theta) * Math.cos(phi),
        Math.cos(theta),
        Math.sin(theta) * Math.sin(phi),
      );
      uv.push(u, v);
    }
  }
  const row = segments + 1;
  for (let y = 0; y < rings; y++) {
    for (let x = 0; x < segments; x++) {
      const a = y * row + x;
      const b = a + 1;
      const c = a + row;
      const d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  return { pos: new Float32Array(pos), uv: new Float32Array(uv), idx: new Uint16Array(idx) };
}

function perspective(fov, aspect, near, far) {
  const f = 1 / Math.tan(fov / 2);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) / (near - far), -1,
    0, 0, (2 * far * near) / (near - far), 0,
  ]);
}

function lookAt(eye, target, up) {
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const z = norm(sub(eye, target));
  const x = norm(cross(up, z));
  const y = cross(z, x);
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -x[0] * eye[0] - x[1] * eye[1] - x[2] * eye[2],
    -y[0] * eye[0] - y[1] * eye[1] - y[2] * eye[2],
    -z[0] * eye[0] - z[1] * eye[1] - z[2] * eye[2],
    1,
  ]);
}

export class BallViewer {

  constructor(canvas) {
    this.canvas = canvas;
    this.rotX = 0.25;
    this.rotY = 0.6;
    this.distance = 3.1;
    this.flipV = false;
    this.texture = null;
    this.hasTexture = false;
    this.running = false;
    this.ready = false;
    this.error = null;
    this._raf = null;
    this._init();
  }

  _init() {
    const gl = this.canvas.getContext('webgl2', { antialias: true, alpha: true });
    if (!gl) {
      this.error = 'WebGL2 is not available in this browser.';
      return;
    }
    this.gl = gl;

    try {
      const prog = gl.createProgram();
      gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
      gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(prog));
      }
      this.prog = prog;
    } catch (err) {
      this.error = err.message;
      return;
    }

    const geo = sphereGeometry();
    this.vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, geo.pos, gl.STATIC_DRAW);

    this.ubo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.ubo);
    gl.bufferData(gl.ARRAY_BUFFER, geo.uv, gl.STATIC_DRAW);

    this.ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geo.idx, gl.STATIC_DRAW);
    this.indexCount = geo.idx.length;

    this.loc = {
      aPos: gl.getAttribLocation(prog, 'aPos'),
      aUV: gl.getAttribLocation(prog, 'aUV'),
      uProj: gl.getUniformLocation(prog, 'uProj'),
      uView: gl.getUniformLocation(prog, 'uView'),
      uTex: gl.getUniformLocation(prog, 'uTex'),
      uHasTex: gl.getUniformLocation(prog, 'uHasTex'),
      uFlipV: gl.getUniformLocation(prog, 'uFlipV'),
    };

    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    this.ready = true;

    this._bindInput();
    this.start();
  }

  _bindInput() {
    const c = this.canvas;
    let dragging = false;
    let lastX = 0;
    let lastY = 0;

    c.addEventListener('pointerdown', (e) => {
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      this.rotY += dx * 0.008;
      this.rotX = Math.max(-1.5, Math.min(1.5, this.rotX + dy * 0.008));
    });
    const stop = () => { dragging = false; };
    c.addEventListener('pointerup', stop);
    c.addEventListener('pointercancel', stop);
    c.addEventListener('pointerleave', stop);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.distance = Math.max(2.0, Math.min(6.0, this.distance + e.deltaY * 0.0015));
    }, { passive: false });
  }

  /** Load an ImageData-ish object ({data,width,height}) as the ball texture. */
  setTexture(image) {
    if (!this.ready || !image) return;
    const gl = this.gl;
    if (!this.texture) this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA,
      image.width, image.height, 0,
      gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength),
    );
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    this.hasTexture = true;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const loop = () => {
      if (!this.running) return;
      this.draw();
      this._raf = requestAnimationFrame(loop);
    };
    loop();
  }

  stop() {
    this.running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
  }

  draw() {
    if (!this.ready) return;
    const gl = this.gl;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(this.canvas.clientWidth * dpr);
    const h = Math.round(this.canvas.clientHeight * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const cosX = Math.cos(this.rotX), sinX = Math.sin(this.rotX);
    const cosY = Math.cos(this.rotY), sinY = Math.sin(this.rotY);
    // orbit camera
    const eye = [
      this.distance * cosX * sinY,
      this.distance * sinX,
      this.distance * cosX * cosY,
    ];

    gl.useProgram(this.prog);
    gl.uniformMatrix4fv(this.loc.uProj, false, perspective(Math.PI / 4, w / h, 0.1, 100));
    gl.uniformMatrix4fv(this.loc.uView, false, lookAt(eye, [0, 0, 0], [0, 1, 0]));
    gl.uniform1f(this.loc.uHasTex, this.hasTexture ? 1 : 0);
    gl.uniform1f(this.loc.uFlipV, this.flipV ? 1 : 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.enableVertexAttribArray(this.loc.aPos);
    gl.vertexAttribPointer(this.loc.aPos, 3, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.ubo);
    gl.enableVertexAttribArray(this.loc.aUV);
    gl.vertexAttribPointer(this.loc.aUV, 2, gl.FLOAT, false, 0, 0);

    if (this.texture) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.uniform1i(this.loc.uTex, 0);
    }

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);
  }
}
