/**
 * engine/webgl_2d_renderer.js
 * High-Performance WebGL 2D Mesh & Layer Renderer for Live2D Studio
 *
 * Replaces hundreds of per-triangle Canvas 2D `ctx.clip() + ctx.drawImage()` calls
 * with single-call GPU triangle mesh rendering, GPU stencil-then-cover clipping
 * (supporting convex, concave & multi-subpath evenodd holes), multiply blending,
 * and zero-allocation affine matrix & vertex streaming!
 *
 * Works via BOTH `file://` direct double-click AND HTTP/HTTPS/Tailscale servers.
 */
(function (global) {
  'use strict';

  class WebGL2DStage {
    constructor(canvas) {
      this.canvas = canvas;
      const gl = canvas.getContext('webgl', {
        alpha: true,
        antialias: true,
        premultipliedAlpha: true,
        stencil: true,
        depth: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      if (!gl) {
        throw new Error('WebGL context unavailable');
      }
      this.gl = gl;
      this.isWebGL = true;

      this.width = 1;
      this.height = 1;
      this.dpr = 1;

      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      // Affine transform & state stack (pre-allocated for zero per-frame GC!)
      this._stack = new Array(64);
      for (let i = 0; i < 64; i++) {
        this._stack[i] = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, alpha: 1, bright: 1, comp: 'source-over', clipDepth: 0 };
      }
      this._sp = 0;
      this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0;
      this.globalAlpha = 1.0;
      this.globalBrightness = 1.0;
      this._comp = 'source-over';
      this._clipDepth = 0;

      // Path recording for GPU stencil clipping
      this._subpaths = [];
      this._curPath = null;

      // Lazy GPU texture cache keyed by HTMLImageElement / HTMLCanvasElement
      this.texCache = new WeakMap();
      this.emojiCache = new Map();
      this.meshIbos = new Map();

      // Pre-allocated streaming vertex buffer (up to 4096 vertices * 4 floats = 64 KB)
      this.vBuf = new Float32Array(4096 * 4);
      this.clipBuf = new Float32Array(1024 * 2);

      this._initShaders();
      this._initBuffers();
      this._initBuiltinTextures();
    }

    get globalCompositeOperation() { return this._comp; }
    set globalCompositeOperation(mode) {
      if (mode === this._comp) return;
      this._comp = mode;
      const gl = this.gl;
      if (mode === 'multiply') {
        // Exact Canvas 2D premultiplied-alpha 'multiply' blend:
        // outRGB = srcRGB * dstRGB + dstRGB * (1 - srcA)  (Wait: standard premul multiply is src*dst + src*(1-dstA) + dst*(1-srcA);
        // since cheek is drawn strictly over opaque face_base where dstA == 1, DST_COLOR + ONE_MINUS_SRC_ALPHA is exact!)
        gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      } else {
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      }
    }

    _compile(type, src) {
      const gl = this.gl;
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(s));
      }
      return s;
    }

    _link(vs, fs) {
      const gl = this.gl;
      const p = gl.createProgram();
      gl.attachShader(p, this._compile(gl.VERTEX_SHADER, vs));
      gl.attachShader(p, this._compile(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(p));
      }
      return p;
    }

    _initShaders() {
      const gl = this.gl;
      const vsTex = `
        attribute vec2 aPos;
        attribute vec2 aUv;
        uniform vec2 uRes;
        varying vec2 vUv;
        void main() {
          vec2 clip = vec2((aPos.x / uRes.x) * 2.0 - 1.0, 1.0 - (aPos.y / uRes.y) * 2.0);
          gl_Position = vec4(clip, 0.0, 1.0);
          vUv = aUv;
        }
      `;
      const fsTex = `
        precision mediump float;
        uniform sampler2D uTex;
        uniform vec4 uColor;
        varying vec2 vUv;
        void main() {
          vec4 c = texture2D(uTex, vUv);
          gl_FragColor = c * uColor;
        }
      `;
      const vsSolid = `
        attribute vec2 aPos;
        uniform vec2 uRes;
        void main() {
          vec2 clip = vec2((aPos.x / uRes.x) * 2.0 - 1.0, 1.0 - (aPos.y / uRes.y) * 2.0);
          gl_Position = vec4(clip, 0.0, 1.0);
        }
      `;
      const fsSolid = `
        precision mediump float;
        void main() {
          gl_FragColor = vec4(1.0);
        }
      `;

      this.progTex = this._link(vsTex, fsTex);
      this.progSolid = this._link(vsSolid, fsSolid);

      this.texLoc = {
        pos: gl.getAttribLocation(this.progTex, 'aPos'),
        uv: gl.getAttribLocation(this.progTex, 'aUv'),
        res: gl.getUniformLocation(this.progTex, 'uRes'),
        tex: gl.getUniformLocation(this.progTex, 'uTex'),
        color: gl.getUniformLocation(this.progTex, 'uColor'),
      };
      this.solidLoc = {
        pos: gl.getAttribLocation(this.progSolid, 'aPos'),
        res: gl.getUniformLocation(this.progSolid, 'uRes'),
      };
      this._activeProg = null;
    }

    _initBuffers() {
      const gl = this.gl;
      this.vboStream = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vboStream);
      gl.bufferData(gl.ARRAY_BUFFER, this.vBuf.byteLength, gl.DYNAMIC_DRAW);

      this.vboClip = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vboClip);
      gl.bufferData(gl.ARRAY_BUFFER, this.clipBuf.byteLength, gl.DYNAMIC_DRAW);

      this.iboQuad = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.iboQuad);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);

      this.vboFull = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vboFull);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), gl.DYNAMIC_DRAW);
    }

    _uploadCanvasOrImg(src) {
      const gl = this.gl;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      return tex;
    }

    _initBuiltinTextures() {
      const gl = this.gl;
      // 1x1 pure white texture for fast solid fills & brightness tints
      const wTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, wTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
      this.whiteTex = wTex;

      // Pre-baked 64x64 soft rosy radial blush glow texture (zero per-frame gradient allocation!)
      const gc = document.createElement('canvas');
      gc.width = 64; gc.height = 64;
      const gctx = gc.getContext('2d');
      const grad = gctx.createRadialGradient(32, 32, 32 * 0.08, 32, 32, 32);
      grad.addColorStop(0, 'rgba(255, 96, 132, 1.0)');
      grad.addColorStop(0.6, 'rgba(255, 118, 148, 0.45)');
      grad.addColorStop(1, 'rgba(255, 118, 148, 0.0)');
      gctx.fillStyle = grad;
      gctx.fillRect(0, 0, 64, 64);
      this.glowTex = this._uploadCanvasOrImg(gc);
    }

    _getTexture(img) {
      let tex = this.texCache.get(img);
      if (!tex) {
        tex = this._uploadCanvasOrImg(img);
        this.texCache.set(img, tex);
      }
      return tex;
    }

    _getGridIbo(cols, rows) {
      const key = `${cols}x${rows}`;
      let entry = this.meshIbos.get(key);
      if (!entry) {
        const count = cols * rows * 6;
        const idx = new Uint16Array(count);
        let p = 0;
        const stride = cols + 1;
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const tl = r * stride + c;
            const tr = tl + 1;
            const bl = tl + stride;
            const br = bl + 1;
            idx[p++] = tl; idx[p++] = tr; idx[p++] = bl;
            idx[p++] = tr; idx[p++] = br; idx[p++] = bl;
          }
        }
        const gl = this.gl;
        const ibo = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
        entry = { ibo, count };
        this.meshIbos.set(key, entry);
      }
      return entry;
    }

    resize(cssW, cssH, dpr) {
      this.width = Math.max(1, cssW);
      this.height = Math.max(1, cssH);
      this.dpr = dpr;
      this.canvas.width = Math.max(1, Math.round(this.width * dpr));
      this.canvas.height = Math.max(1, Math.round(this.height * dpr));
      this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    }

    setTransform(a, b, c, d, e, f) {
      this.a = a; this.b = b; this.c = c; this.d = d; this.e = e; this.f = f;
    }

    clearRect() {
      const gl = this.gl;
      this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0;
      this.globalAlpha = 1.0;
      this.globalBrightness = 1.0;
      this.globalCompositeOperation = 'source-over';
      this._sp = 0;
      this._clipDepth = 0;
      this._subpaths.length = 0;
      this._curPath = null;
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.disable(gl.STENCIL_TEST);
      gl.colorMask(true, true, true, true);
      gl.stencilMask(0xFF);
      gl.clearStencil(0);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      gl.stencilMask(0x00);
    }

    save() {
      if (this._sp >= 64) return;
      const st = this._stack[this._sp++];
      st.a = this.a; st.b = this.b; st.c = this.c; st.d = this.d; st.e = this.e; st.f = this.f;
      st.alpha = this.globalAlpha;
      st.bright = this.globalBrightness;
      st.comp = this._comp;
      st.clipDepth = this._clipDepth;
    }

    restore() {
      if (this._sp <= 0) return;
      const st = this._stack[--this._sp];
      this.a = st.a; this.b = st.b; this.c = st.c; this.d = st.d; this.e = st.e; this.f = st.f;
      this.globalAlpha = st.alpha;
      this.globalBrightness = st.bright;
      this.globalCompositeOperation = st.comp;
      if (st.clipDepth < this._clipDepth) {
        this._popClipTo(st.clipDepth);
      }
    }

    translate(tx, ty) {
      this.e += this.a * tx + this.c * ty;
      this.f += this.b * tx + this.d * ty;
    }

    rotate(rad) {
      if (!rad) return;
      const cs = Math.cos(rad), sn = Math.sin(rad);
      const a = this.a, b = this.b, c = this.c, d = this.d;
      this.a = a * cs + c * sn;
      this.b = b * cs + d * sn;
      this.c = -a * sn + c * cs;
      this.d = -b * sn + d * cs;
    }

    scale(sx, sy) {
      this.a *= sx; this.b *= sx;
      this.c *= sy; this.d *= sy;
    }

    // --- Path Recording for GPU Stencil-Then-Cover Clipping ---
    beginPath() {
      this._subpaths.length = 0;
      this._curPath = null;
    }

    _pushPt(x, y) {
      if (!this._curPath) {
        this._curPath = [];
        this._subpaths.push(this._curPath);
      }
      this._curPath.push(this.a * x + this.c * y + this.e, this.b * x + this.d * y + this.f);
    }

    moveTo(x, y) {
      this._curPath = [];
      this._subpaths.push(this._curPath);
      this._pushPt(x, y);
    }

    lineTo(x, y) {
      this._pushPt(x, y);
    }

    rect(x, y, w, h) {
      this.moveTo(x, y);
      this.lineTo(x + w, y);
      this.lineTo(x + w, y + h);
      this.lineTo(x, y + h);
      this._curPath = null;
    }

    arc(cx, cy, r, startAng, endAng, ccw = false) {
      let sweep = endAng - startAng;
      if (!ccw) {
        while (sweep < 0) sweep += Math.PI * 2;
      } else {
        while (sweep > 0) sweep -= Math.PI * 2;
      }
      const segs = Math.max(12, Math.round(Math.abs(sweep) / (Math.PI * 2) * 28));
      for (let i = 0; i <= segs; i++) {
        const ang = startAng + (sweep * i) / segs;
        this._pushPt(cx + Math.cos(ang) * r, cy + Math.sin(ang) * r);
      }
    }

    ellipse(cx, cy, rx, ry, rot, startAng, endAng) {
      this._curPath = [];
      this._subpaths.push(this._curPath);
      const segs = 32;
      const cr = rot ? Math.cos(rot) : 1;
      const sr = rot ? Math.sin(rot) : 0;
      for (let i = 0; i < segs; i++) {
        const ang = startAng + ((endAng - startAng) * i) / segs;
        const lx = Math.cos(ang) * rx;
        const ly = Math.sin(ang) * ry;
        this._pushPt(cx + lx * cr - ly * sr, cy + lx * sr + ly * cr);
      }
      this._curPath = null;
    }

    closePath() {
      this._curPath = null;
    }

    _useSolid() {
      const gl = this.gl;
      if (this._activeProg !== this.progSolid) {
        gl.useProgram(this.progSolid);
        this._activeProg = this.progSolid;
      }
      gl.uniform2f(this.solidLoc.res, this.width, this.height);
    }

    _drawFullscreenSolid() {
      const gl = this.gl;
      this._useSolid();
      const b = this.clipBuf;
      b[0] = 0;          b[1] = 0;
      b[2] = this.width; b[3] = 0;
      b[4] = this.width; b[5] = this.height;
      b[6] = 0;          b[7] = this.height;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vboClip);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, b.subarray(0, 8));
      gl.enableVertexAttribArray(this.solidLoc.pos);
      gl.vertexAttribPointer(this.solidLoc.pos, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.iboQuad);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    }

    clip() {
      if (this._subpaths.length === 0) return;
      const gl = this.gl;
      const d = this._clipDepth;

      gl.enable(gl.STENCIL_TEST);
      gl.colorMask(false, false, false, false);
      this._useSolid();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vboClip);
      gl.enableVertexAttribArray(this.solidLoc.pos);
      gl.vertexAttribPointer(this.solidLoc.pos, 2, gl.FLOAT, false, 0, 0);

      // Step 1: Mark exact interior parity of ALL subpaths (convex, concave, or evenodd holes!) in stencil bit 7 (0x80)
      gl.stencilMask(0x80);
      gl.stencilFunc(gl.ALWAYS, 0, 0xFF);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);

      const cb = this.clipBuf;
      for (let s = 0; s < this._subpaths.length; s++) {
        const sp = this._subpaths[s];
        const n = sp.length >> 1;
        if (n < 3) continue;
        const tris = n - 2;
        const floats = tris * 6;
        if (floats > cb.length) continue;
        const x0 = sp[0], y0 = sp[1];
        let o = 0;
        for (let i = 1; i < n - 1; i++) {
          cb[o++] = x0;             cb[o++] = y0;
          cb[o++] = sp[i * 2];      cb[o++] = sp[i * 2 + 1];
          cb[o++] = sp[(i + 1) * 2]; cb[o++] = sp[(i + 1) * 2 + 1];
        }
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, cb.subarray(0, o));
        gl.drawArrays(gl.TRIANGLES, 0, tris * 3);
      }

      // Step 2: Increment lower 7 bits (d -> d+1) ONLY where pixel is inside parent clip (d) AND parity bit 7 is set (0x80 | d)
      gl.stencilMask(0x7F);
      gl.stencilFunc(gl.EQUAL, 0x80 | d, 0xFF);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
      this._drawFullscreenSolid();

      // Step 3: Clear parity bit 7 everywhere
      gl.stencilMask(0x80);
      gl.stencilFunc(gl.ALWAYS, 0, 0xFF);
      gl.stencilOp(gl.ZERO, gl.ZERO, gl.ZERO);
      this._drawFullscreenSolid();

      this._clipDepth = d + 1;
      gl.colorMask(true, true, true, true);
      gl.stencilMask(0x00);
      gl.stencilFunc(gl.EQUAL, this._clipDepth, 0x7F);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      this._subpaths.length = 0;
      this._curPath = null;
    }

    _popClipTo(targetDepth) {
      const gl = this.gl;
      gl.colorMask(false, false, false, false);
      gl.stencilMask(0x7F);
      // Replace any stencil pixel > targetDepth (i.e. targetDepth < stencil) back to targetDepth
      gl.stencilFunc(gl.LESS, targetDepth, 0x7F);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
      this._drawFullscreenSolid();

      this._clipDepth = targetDepth;
      gl.colorMask(true, true, true, true);
      gl.stencilMask(0x00);
      if (targetDepth <= 0) {
        gl.disable(gl.STENCIL_TEST);
      } else {
        gl.stencilFunc(gl.EQUAL, targetDepth, 0x7F);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      }
    }

    _useTex(tex, r, g, b, a) {
      const gl = this.gl;
      if (this._activeProg !== this.progTex) {
        gl.useProgram(this.progTex);
        this._activeProg = this.progTex;
      }
      gl.uniform2f(this.texLoc.res, this.width, this.height);
      gl.uniform4f(this.texLoc.color, r * a, g * a, b * a, a);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(this.texLoc.tex, 0);
    }

    _bindStreamTexAttribs(floatCount) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vboStream);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vBuf.subarray(0, floatCount));
      gl.enableVertexAttribArray(this.texLoc.pos);
      gl.vertexAttribPointer(this.texLoc.pos, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(this.texLoc.uv);
      gl.vertexAttribPointer(this.texLoc.uv, 2, gl.FLOAT, false, 16, 8);
    }

    // Fast GPU textured quad (1 draw call!)
    drawImage(img, x, y, w, h) {
      const alpha = this.globalAlpha;
      if (!img || alpha <= 0.004) return;
      const dw = w !== undefined ? w : img.width;
      const dh = h !== undefined ? h : img.height;
      const x1 = x + dw, y1 = y + dh;
      const a = this.a, b = this.b, c = this.c, d = this.d, e = this.e, f = this.f;
      const v = this.vBuf;
      v[0]  = a * x  + c * y  + e; v[1]  = b * x  + d * y  + f; v[2]  = 0; v[3]  = 0;
      v[4]  = a * x1 + c * y  + e; v[5]  = b * x1 + d * y  + f; v[6]  = 1; v[7]  = 0;
      v[8]  = a * x1 + c * y1 + e; v[9]  = b * x1 + d * y1 + f; v[10] = 1; v[11] = 1;
      v[12] = a * x  + c * y1 + e; v[13] = b * x  + d * y1 + f; v[14] = 0; v[15] = 1;

      const br = this.globalBrightness;
      this._useTex(this._getTexture(img), br, br, br, alpha);
      this._bindStreamTexAttribs(16);
      const gl = this.gl;
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.iboQuad);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    }

    // Single-call GPU mesh warp! Replaces up to 128 Canvas 2D ctx.clip() triangles with 1 gl.drawElements()!
    drawWarpedMesh(img, m, cols, rows, deformFn, alpha) {
      const effA = this.globalAlpha * alpha;
      if (!img || !m || effA <= 0.004) return;
      const a = this.a, b = this.b, c = this.c, d = this.d, e = this.e, f = this.f;
      const v = this.vBuf;
      let o = 0;
      const mx0 = m.x, my0 = m.y, mw = m.w, mh = m.h;
      for (let r = 0; r <= rows; r++) {
        const vn = r / rows;
        const my = my0 + vn * mh;
        for (let col = 0; col <= cols; col++) {
          const un = col / cols;
          const mx = mx0 + un * mw;
          const off = deformFn(mx, my, un, vn);
          const wx = mx + off[0];
          const wy = my + off[1];
          v[o++] = a * wx + c * wy + e;
          v[o++] = b * wx + d * wy + f;
          v[o++] = un;
          v[o++] = vn;
        }
      }

      const br = this.globalBrightness;
      this._useTex(this._getTexture(img), br, br, br, effA);
      this._bindStreamTexAttribs(o);
      const grid = this._getGridIbo(cols, rows);
      const gl = this.gl;
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, grid.ibo);
      gl.drawElements(gl.TRIANGLES, grid.count, gl.UNSIGNED_SHORT, 0);
    }

    // Fast GPU solid colored rectangle (for background fill / brightness tint)
    fillRectRGBA(x, y, w, h, r, g, b, a) {
      const effA = this.globalAlpha * a;
      if (effA <= 0.002) return;
      const x1 = x + w, y1 = y + h;
      const ma = this.a, mb = this.b, mc = this.c, md = this.d, me = this.e, mf = this.f;
      const v = this.vBuf;
      v[0]  = ma * x  + mc * y  + me; v[1]  = mb * x  + md * y  + mf; v[2]  = 0; v[3]  = 0;
      v[4]  = ma * x1 + mc * y  + me; v[5]  = mb * x1 + md * y  + mf; v[6]  = 1; v[7]  = 0;
      v[8]  = ma * x1 + mc * y1 + me; v[9]  = mb * x1 + md * y1 + mf; v[10] = 1; v[11] = 1;
      v[12] = ma * x  + mc * y1 + me; v[13] = mb * x  + md * y1 + mf; v[14] = 0; v[15] = 1;

      this._useTex(this.whiteTex, r, g, b, effA);
      this._bindStreamTexAttribs(16);
      const gl = this.gl;
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.iboQuad);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    }

    // Fast GPU rosy blush glow using pre-baked radial texture
    drawRosyGlow(cx, cy, rx, ry, alpha) {
      const effA = this.globalAlpha * alpha;
      if (effA <= 0.004) return;
      const x = cx - rx, y = cy - ry, x1 = cx + rx, y1 = cy + ry;
      const a = this.a, b = this.b, c = this.c, d = this.d, e = this.e, f = this.f;
      const v = this.vBuf;
      v[0]  = a * x  + c * y  + e; v[1]  = b * x  + d * y  + f; v[2]  = 0; v[3]  = 0;
      v[4]  = a * x1 + c * y  + e; v[5]  = b * x1 + d * y  + f; v[6]  = 1; v[7]  = 0;
      v[8]  = a * x1 + c * y1 + e; v[9]  = b * x1 + d * y1 + f; v[10] = 1; v[11] = 1;
      v[12] = a * x  + c * y1 + e; v[13] = b * x  + d * y1 + f; v[14] = 0; v[15] = 1;

      const br = this.globalBrightness;
      this._useTex(this.glowTex, br, br, br, effA);
      this._bindStreamTexAttribs(16);
      const gl = this.gl;
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.iboQuad);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    }

    // Cached emoji particle renderer (💋 / 💗 / ✨)
    drawEmoji(ch, size) {
      const effA = this.globalAlpha;
      if (effA <= 0.004) return;
      let tex = this.emojiCache.get(ch);
      if (!tex) {
        const ec = document.createElement('canvas');
        ec.width = 96; ec.height = 96;
        const ectx = ec.getContext('2d');
        ectx.font = '68px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
        ectx.textAlign = 'center';
        ectx.textBaseline = 'middle';
        ectx.fillText(ch, 48, 50);
        tex = this._uploadCanvasOrImg(ec);
        this.emojiCache.set(ch, tex);
      }
      const hs = size * 0.65;
      const x = -hs, y = -hs, x1 = hs, y1 = hs;
      const a = this.a, b = this.b, c = this.c, d = this.d, e = this.e, f = this.f;
      const v = this.vBuf;
      v[0]  = a * x  + c * y  + e; v[1]  = b * x  + d * y  + f; v[2]  = 0; v[3]  = 0;
      v[4]  = a * x1 + c * y  + e; v[5]  = b * x1 + d * y  + f; v[6]  = 1; v[7]  = 0;
      v[8]  = a * x1 + c * y1 + e; v[9]  = b * x1 + d * y1 + f; v[10] = 1; v[11] = 1;
      v[12] = a * x  + c * y1 + e; v[13] = b * x  + d * y1 + f; v[14] = 0; v[15] = 1;

      const br = this.globalBrightness;
      this._useTex(tex, br, br, br, effA);
      this._bindStreamTexAttribs(16);
      const gl = this.gl;
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.iboQuad);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    }

    dispose() {
      const gl = this.gl;
      if (!gl) return;
      for (const entry of this.meshIbos.values()) gl.deleteBuffer(entry.ibo);
      this.meshIbos.clear();
      for (const tex of this.emojiCache.values()) gl.deleteTexture(tex);
      this.emojiCache.clear();
      if (this.whiteTex) gl.deleteTexture(this.whiteTex);
      if (this.glowTex) gl.deleteTexture(this.glowTex);
      if (this.vboStream) gl.deleteBuffer(this.vboStream);
      if (this.vboClip) gl.deleteBuffer(this.vboClip);
      if (this.vboFull) gl.deleteBuffer(this.vboFull);
      if (this.iboQuad) gl.deleteBuffer(this.iboQuad);
    }
  }

  global.WebGL2DStage = WebGL2DStage;
})(window);
