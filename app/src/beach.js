/* Every page lies on the same beach, drawn live. Home is the wide bay; the other pages sit on calm sand below a thin
   strip of sea, and the camera travels along the shore when you change page.
   The canvas follows the scroll with some overscan, so sand, sea and page content always move together.
   Units: CSS px for layout, metres (u.U px each) for everything that waves do. */
{
  const still = matchMedia("(prefers-reduced-motion:reduce)").matches,
    cv = document.getElementById("beach"),
    main = document.querySelector("main"),
    home = document.getElementById("home"),
    hero = home.querySelector(".hero"),
    foot = home.querySelector(".foot");
  const gl = cv.getContext("webgl", { antialias: false, alpha: false, powerPreference: "high-performance" });
  const OVER = 180;
  const BG = `precision highp float;
uniform vec2 res,org,ptr,oA,oB,pan;uniform float q,t,W,U,pe,A,rg,dm,mixE;uniform vec4 gA,gB;uniform vec2 kA,kB;uniform vec4 ring;uniform sampler2D wt,sd;
float n(vec2 p){return texture2D(wt,p).b;}
// k.x: 0 wide bay, 1 narrow bay, 2 strip of sea on top. g: hero height, top waterline, bottom waterline
float shoreK(vec2 c,vec2 k,vec4 g){float s;
  if(k.x>1.5)s=(c.y-g.y+sin(c.x*.0052+1.)*7.)/U;
  else if(k.x>.5)s=(c.y-g.y-U*.35-c.x*.16)/U;
  else{float a=c.y/g.x;float x=a<1.?mix(.575,.31,a):mix(.31,-.075,smoothstep(1.,1.36,a));x+=.012*sin(c.y*.0024)*smoothstep(1.2,1.6,a);s=(c.x-x*W)*.94/U;}
  float b=(g.z-c.y+(c.x/W-.5)*70.)/U;float q=1.6,h=clamp(.5+.5*(b-s)/q,0.,1.);
  return clamp(mix(b,s,h)-q*h*(1.-h),-9.,9.);}
float calmK(vec2 c,vec2 k,vec4 g){ // where text sits on the water, deepen it
  float h=k.x>1.5?(1.-smoothstep(g.y*.55,g.y*1.02,c.y))*.60:k.x>.5?(1.-smoothstep(g.y*.95,g.y*1.2,c.y))*(1.-.6*smoothstep(W*.6,W,c.x))*.52:(1.-smoothstep(.40*W,.56*W,c.x))*(1.-smoothstep(g.x*.85,g.x*1.05,c.y))*.52;
  return max(h,smoothstep(g.z+U*.9,g.z+U*(k.x>1.5?1.7:2.3),c.y)*(k.x>1.5?.66:.46));}
float shore(vec2 c){float s=mixE<1.?mix(shoreK(c+oA,kA,gA),shoreK(c+oB,kB,gB),mixE):shoreK(c,kB,gB);
  vec2 m=c/U+pan;return s+((n(m*.023)-.5)*2.1+(n(m*.09+.3)-.5)*.75)*rg;}
void main(){
  vec2 f=vec2(gl_FragCoord.x,res.y-gl_FragCoord.y)/q,c=org+f,m=c/U+pan;float s=shore(c);
  vec3 sand=texture2D(sd,m*.27).rgb*(.93+.14*n(m*.031+.6));vec3 col=sand;
  if(s<2.2){
    float al=n(m*.035+.17)-.5,T=5.2,L=4.3,ph=t/T+al*.55,fr=fract(ph),up=fr<.32?smoothstep(0.,.32,fr):1.-smoothstep(.32,1.,fr);
    float run=A*up,e=s-run,reach=A*1.02;
    float lace=texture2D(wt,m*.30+vec2(.006*sin(t*.5),.01*cos(t*.4))).g,lace2=texture2D(wt,m*.62-vec2(.01*t*.3,0.)).g;lace=max(lace,lace2*.75);
    float wet=1.-smoothstep(reach-.05,reach+.14,s);
    vec3 ws=sand*vec3(.82,.775,.72);ws+=.10*vec3(.7,.85,1.)*smoothstep(.0,.8,up)*(1.-smoothstep(0.,.9,s-run));
    col=mix(sand,ws,wet);
    float left=(1.-smoothstep(.32,.85,fr))*step(.32,fr);          // lace left behind while the water slides back
    col=mix(col,vec3(.97,.985,.985),lace*wet*smoothstep(0.,.10,e)*(1.-smoothstep(reach-.35,reach,s))*left*.85);
    // thin shadow under the advancing lip
    col*=1.-.22*(1.-smoothstep(0.,.10,e))*step(0.,e);
    if(e<.02){
      float d=max(0.,-e)*dm;
      vec2 a1=m*.105+vec2(t*.016,t*.010),a2=m*.128+vec2(-t*.013,t*.017);
      vec2 g1=vec2(n(a1+.012)-n(a1-.012),n(a1+vec2(.012,-.012))-n(a1-vec2(.012,-.012))),g2=vec2(n(a2*2.3+.012)-n(a2*2.3-.012),n(a2*2.3+vec2(.012,-.012))-n(a2*2.3-vec2(.012,-.012)));vec2 g=g1*.8+g2;
      // pointer and swim ring send out ripples
      float pd=length(c-ptr)/U,rp=pe*exp(-pd*1.5)*sin(pd*15.-t*9.);float rd=length((c-ring.xy)/U)-ring.z,rr=step(0.,rd)*exp(-rd*2.2)*sin(rd*13.-t*3.4);
      vec2 rf=g*1.7+rp*.05;
      float ca=texture2D(wt,m*.26+rf*.045+vec2(t*.012,-t*.009)).r*.75+texture2D(wt,m*.33-rf*.05+vec2(-t*.014,t*.008)+.37).r*.75;ca=min(1.15,ca*ca*.95+ca*.2);
      vec3 w=mix(vec3(.60,.905,.87),vec3(.11,.70,.78),smoothstep(0.,1.5,d));w=mix(w,vec3(.015,.44,.66),smoothstep(1.2,4.6,d));w=mix(w,vec3(.01,.30,.53),smoothstep(4.,8.5,d));
      w=mix(texture2D(sd,m*.27+rf*.05).rgb*vec3(.72,.92,.90),w,smoothstep(0.,.55,d)*.93);
      w+=ca*mix(.36,.15,smoothstep(.5,5.,d))*vec3(.9,1.,.95)*smoothstep(0.,.25,d);
      float sh=0.,fo=0.;
      for(int i=0;i<3;i++){ // swells travelling to the beach, one per surge
        float k=fract((ph+float(i))/3.),sk=-L*2.55*(1.-k)+.12,z=s-sk+(n(m*.13+float(i)*.37)-.5)*.7,I=smoothstep(.05,.5,k)*(1.-smoothstep(.93,1.,k));
        sh+=I*(.24*exp(-pow((z+.20)/.22,2.))-.30*exp(-pow((z-.16)/.17,2.)))*(.55+.45*k);
        float crest=exp(-pow(z/.085,2.)),trail=smoothstep(-1.25,-.02,z)*step(z,0.);
        fo=max(fo,smoothstep(.34,.72,k)*(1.-smoothstep(.95,1.,k))*max(crest*(.75+.6*lace),trail*(.35+.65*trail)*lace*1.7));}
      w*=1.+sh+rp*.35+rr*.10;w+=vec3(1.,.98,.92)*pow(clamp((g.x*.8+g.y*.6)*5.2+rp*.6,0.,1.),3.)*.75*smoothstep(.2,1.2,d);
      float rim=1.-smoothstep(.0,.13+.05*lace,d),band=(1.-smoothstep(.1,.95,d))*lace*(.55+.45*up);fo=max(fo,max(rim,band*1.8));
            float hd=mixE<1.?mix(calmK(c+oA,kA,gA),calmK(c+oB,kB,gB),mixE):calmK(c,kB,gB);w=mix(w,vec3(0.,.235,.40),hd);w=mix(w,vec3(.975,.99,.99),clamp(fo,0.,1.)*(1.-hd*1.35));
      col=mix(col,w,smoothstep(.02,-.03,e));}
  }
  gl_FragColor=vec4(col,1.);}`;
  const VS =
    "attribute vec2 p;uniform vec4 rc;uniform vec2 vp;uniform float an;uniform float full;varying vec2 v;void main(){v=p*.5+.5;if(full>.5){gl_Position=vec4(p,0.,1.);return;}vec2 h=p*.5*rc.zw;float a=cos(an),b=sin(an);vec2 c=rc.xy+vec2(h.x*a-h.y*b,h.x*b+h.y*a);gl_Position=vec4(c.x/vp.x*2.-1.,1.-c.y/vp.y*2.,0.,1.);}";
  /* sprites. mode 1: the canopy, its cloth rippling from hub to rim. mode 2: a cast shadow, moving with the canopy */
  const FS = `precision highp float;varying vec2 v;uniform sampler2D a;uniform float t,mode,open,al,gust;uniform vec4 hub;uniform vec2 lean;
void main(){vec2 u=mode>1.5&&mode<2.5?(v-.5)*1.25+.5:v;float lit=1.;
if(mode>.5&&mode<2.5){vec2 p=(u-hub.xy)*vec2(hub.w,1.),d;float r=length(p)/hub.z,an=atan(p.y,p.x);
 float fl=(sin(an*5.+t*2.6)+.7*sin(an*3.-t*1.9+1.)+.5*sin(an*8.+t*4.1))*(.5+gust);
 p-=lean*(mode>1.5?1.35:1.)*(.35+.65*min(r,1.2));p*=1.-dot(normalize(p+1e-5),lean)*1.1*min(r,1.);
 float rc=min(r,1.15);p*=1.-fl*.0125*rc*rc*rc;p/=max(open,.02);p=mat2(cos(1.-open),-sin(1.-open),sin(1.-open),cos(1.-open))*p;
 lit=1.+(sin(an*4.+r*5.5-t*3.)*.055+sin(an*2.-r*8.+t*2.2)*.035)*r*(.7+gust)+(1.-open)*-.25;u=hub.xy+p/vec2(hub.w,1.);}
if(u.x<0.||u.y<0.||u.x>1.||u.y>1.)discard;vec4 c=texture2D(a,u);
gl_FragColor=mode>1.5?vec4(vec3(.13,.11,.12)*c.a*al,c.a*al):vec4(c.rgb*lit,c.a)*al;}`;
  const start = async () => {
    if (!gl) return;
    const mk = (fs) => {
      const p = gl.createProgram();
      [
        [gl.VERTEX_SHADER, VS],
        [gl.FRAGMENT_SHADER, fs],
      ].forEach(([t, s]) => {
        const o = gl.createShader(t);
        gl.shaderSource(o, s);
        gl.compileShader(o);
        if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw gl.getShaderInfoLog(o);
        gl.attachShader(p, o);
      });
      gl.bindAttribLocation(p, 0, "p");
      gl.linkProgram(p);
      const u = {};
      for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
        const n = gl.getActiveUniform(p, i).name;
        u[n] = gl.getUniformLocation(p, n);
      }
      return { p, u };
    };
    const bg = mk(BG),
      sp = mk(FS);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const tex = async (src, tile) => {
      const im =
          src instanceof HTMLCanvasElement
            ? src
            : await createImageBitmap(await (await fetch(src)).blob(), { premultiplyAlpha: tile ? "none" : "premultiply" }),
        x = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, x);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !tile);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, im);
      const po = !(im.width & (im.width - 1)) && !(im.height & (im.height - 1));
      if (tile && po) {
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      } else gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      const wr = tile && po ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wr);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wr);
      return { x, w: im.width, h: im.height };
    };
    const [wt, sd] = await Promise.all([tex("/img/water-tile.png", 1), tex("/img/sand-tile.webp", 1)]),
      T = {};
    const names = ["props", "shadow", "parasol", "ring", "ball", "board"];
    let born = 0;
    Promise.all(names.map(async (n) => (T[n] = await tex(`/img/${n}.webp`).catch(() => null)))).then(
      () => (born = performance.now()),
    );
    {
      const g = document.createElement("canvas");
      g.width = g.height = 256;
      const c = g.getContext("2d");
      c.filter = "blur(5px)";
      c.beginPath();
      c.moveTo(128, 78);
      c.quadraticCurveTo(140, 100, 137, 118);
      c.quadraticCurveTo(190, 84, 246, 128);
      c.quadraticCurveTo(188, 116, 137, 142);
      c.lineTo(146, 178);
      c.lineTo(110, 178);
      c.lineTo(119, 142);
      c.quadraticCurveTo(68, 116, 10, 128);
      c.quadraticCurveTo(66, 84, 119, 118);
      c.quadraticCurveTo(116, 100, 128, 78);
      c.fill();
      T.gull = await tex(g);
    }
    /* one description per page: where the water is, and where the parasol stands */
    let L = {},
      F = null,
      t0 = 0,
      open0 = 0,
      fresh = true,
      dir = 1,
      page = document.body.dataset.p;
    const pan = [0, 0];
    const lay = () => {
      const W = document.documentElement.clientWidth,
        top = (e) => e.getBoundingClientRect().top + scrollY,
        H = main.offsetHeight,
        nar = W <= 900;
      page = document.body.dataset.p;
      fresh = true;
      if (page === "home") {
        const Hh = hero.offsetHeight,
          k = nar ? (W / 1000) * (W < 600 ? 1.08 : 0.84) : Math.max(W / 2000, Hh / 1125),
          slot = home.querySelector(".slot"),
          U = Math.max(78, 215 * k);
        const fx = nar
            ? W - 2000 * k + (W < 600 ? 26 : 20)
            : Math.max(W - 2000 * k, 500 - 1081 * k) /* the canopy stays clear of the words */,
          fy = nar ? top(slot) - 10 : (Hh - 1125 * k) / 2;
        /* the headline's own box: the swim ring stays clear of it */
        const words = document.createRange();
        words.selectNodeContents(home.querySelector("h1"));
        const tb = words.getBoundingClientRect(),
          text = { top: tb.top + scrollY, right: tb.right };
        L = {
          W,
          H,
          k,
          U,
          text,
          kind: nar ? 1 : 0,
          A: 0.95,
          rg: 1,
          dm: 1,
          g: [Hh, nar ? top(slot) + 6 : 0, top(foot) + (nar ? 40 : 70), 0],
          fx,
          fy,
          sun: 1,
          ring: 1,
          narrow: nar,
          spots: Object.fromEntries(
            [...home.querySelectorAll("[data-prop]")].map((e) => {
              const r = e.getBoundingClientRect();
              return [e.dataset.prop, { x: r.left + r.width / 2, y: r.top + scrollY + r.height / 2, w: r.width }];
            }),
          ),
        };
      } else {
        const card = document.querySelector(`#${page} [data-shade]`),
          sea = document.querySelector(`#${page} [data-sea]`),
          Yt = W <= 600 ? 72 : 100,
          o = L.fx == null ? { fx: 0, fy: 0, k: 0.75 } : L;
        L = {
          W,
          H,
          k: 0.75,
          U: W < 600 ? 84 : 128,
          kind: 2,
          A: 0.24,
          rg: 0.16,
          dm: 4.2,
          g: [900, Yt, sea ? top(sea) + 70 : 1e6, 0],
          fx: o.fx,
          fy: o.fy,
          sun: 0,
          ring: 0,
          spots: {},
        };
        if (card && card.offsetWidth && (W > 600 || page === "positions")) {
          /* where the card rests: while a page slides in, its box on screen is still on the way there */
          const r = { left: 0, top: 0, width: card.offsetWidth },
            k = Math.min(0.8, Math.max(0.46, r.width / 560));
          for (let el = card; el; el = el.offsetParent) {
            r.left += el.offsetLeft;
            r.top += el.offsetTop;
          }
          L.k = k;
          L.sun = 1;
          L.fx = r.left + r.width / 2 - (W < 860 ? 0.772 : 0.75) * 2000 * k;
          L.fy = r.top - (0.306 * 1125 + (W < 600 ? 20 : 40)) * k;
        } else {
          L.k = o.k;
          L.fx = o.fx;
          L.fy = o.fy;
        }
      }
      /* a phone paints the top of the page only, once and for all where it lies: the browser scrolls it like any picture, and
         nothing is computed once it is out of sight. Below, the sand is a plain background (style.css) */
      L.stop = W > 600 ? 0 : Math.min(H, page === "home" ? hero.offsetHeight + 60 : L.sun ? L.fy + 760 * L.k : L.g[1] + 110);
      if (L.stop) L.g[2] = 1e6;
      const fade = L.stop ? "linear-gradient(#000 calc(100% - 90px),transparent)" : "";
      cv.style.webkitMaskImage = cv.style.maskImage = fade;
    };
    lay();
    new ResizeObserver(lay).observe(main);
    addEventListener("resize", lay);
    /* called by the router right after the page is swapped: `from` is how far the old page was scrolled */
    const ORDER = ["home", "play", "trade", "protect", "loans", "maker", "positions", "ledger"];
    addEventListener("ombrelle:page", (e) => {
      const p0 = page,
        old = { ...L, scroll: e.detail.scroll };
      lay();
      wake();
      if (p0 === page) return;
      dir = Math.sign(ORDER.indexOf(page) - ORDER.indexOf(p0));
      if (still) return;
      F = old;
      pan[1] += old.scroll / old.U;
      t0 = performance.now();
    });
    /* a signed trade: the canopy opens again, over the new position */
    addEventListener("ombrelle:open", (e) => {
      open0 = performance.now() + (e.detail || 0);
      fresh = true;
    });
    const P = { x: -9e3, y: -9e3, e: 0, g: 0 };
    addEventListener(
      "pointermove",
      (e) => {
        const x = e.clientX,
          y = e.clientY + scrollY,
          d = Math.hypot(x - P.x, y - P.y);
        if (d < 400) {
          P.e = Math.min(1, P.e + d / 260);
          P.g = Math.min(1.1, P.g + d / 900);
        }
        P.x = x;
        P.y = y;
      },
      { passive: true },
    );
    let Q = Math.min(devicePixelRatio || 1, innerWidth <= 600 ? 1.15 : 1.5),
      slow = 0,
      last = 0,
      on = false;
    const sprite = (o, x, y, w, h, m = {}) => {
      if (!o) return;
      const u = sp.u;
      gl.bindTexture(gl.TEXTURE_2D, o.x);
      gl.uniform4f(u.rc, x, y, w, h);
      gl.uniform1f(u.an, m.an || 0);
      gl.uniform1f(u.mode, m.mode || 0);
      gl.uniform1f(u.open, m.open ?? 1);
      gl.uniform1f(u.al, m.al ?? 1);
      gl.uniform1f(u.gust, m.gust || 0);
      gl.uniform4f(u.hub, ...(m.hub || [0, 0, 1, 1]));
      gl.uniform2f(u.lean, ...(m.lean || [0, 0]));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
    const mix = (a, b, e) => a + (b - a) * e;
    let lastY = -1,
      movedAt = 0,
      bornAt = 0;
    const draw = (now) => {
      const t = still ? 7.2 : now / 1000,
        { W, H: doc, spots } = L,
        vh = innerHeight,
        y0 = L.stop ? 0 : Math.max(0, Math.min(scrollY - OVER, doc - vh)),
        ch = L.stop ? Math.round(Math.max(L.stop, F ? Math.min(F.stop || 0, vh) : 0)) : Math.min(vh + 2 * OVER, doc - y0),
        w = Math.round(W * Q),
        h = Math.round(ch * Q);
      if (born && !bornAt) {
        bornAt = open0 = now;
        fresh = true;
      }
      let e = 1;
      if (F) {
        const a = Math.min(1, Math.max(0, (now - t0) / (L.stop ? 600 : 950)));
        e = a < 0.5 ? 4 * a * a * a : 1 - Math.pow(-2 * a + 2, 3) / 2;
        if (a >= 1) {
          pan[0] += (dir * W * 0.5) / L.U;
          F = null;
          e = 1;
        }
      }
      /* the calm pages stand still once their water and parasol are off screen: nothing to redraw, no battery used */
      const sea = L.kind < 2 || scrollY < L.g[1] + 90 || scrollY + vh > L.g[2] - 260,
        sunny = L.sun && L.fy + 1100 * L.k > scrollY;
      if (L.stop && !fresh && !F) {
        // out of sight, or a finger is moving the page: every frame goes to the scroll
        if (scrollY !== lastY) movedAt = now;
        lastY = scrollY;
        if (scrollY > ch || now - movedAt < 160) return;
      }
      if (!fresh && !F && (still || (!sea && !sunny)) && scrollY === lastY && now - bornAt > 400) return;
      fresh = false;
      lastY = scrollY;
      if (cv.width !== w || cv.height !== h) {
        cv.width = w;
        cv.height = h;
        cv.style.width = W + "px";
        cv.style.height = ch + "px";
      }
      cv.style.transform = `translateY(${y0}px)`;
      gl.viewport(0, 0, w, h);
      const A = F || L,
        dx = dir * W * 0.5,
        m = (n) => mix(A[n], L[n], e),
        U = m("U"),
        away = 2.6 * dx;
      P.e *= 0.955;
      P.g *= 0.975;
      const gust = 0.35 + 0.35 * Math.sin(t * 0.37) * Math.sin(t * 0.23) + P.g,
        bob = Math.sin(t * 1.2);
      /* swim ring: only in the bay */
      const S = L.ring ? L : A.ring ? A : null,
        sh = !S ? 0 : S === L ? (F ? dx * (1 - e) : 0) : -dx * e,
        up = S === A && F && S !== L ? A.scroll : 0,
        rr = S ? 0.5 * S.U + 14 : 0,
        ringX = !S ? 0 : S.narrow ? W * (W < 600 ? 0.99 : 0.85) : S.fx + 802 * S.k,
        clear = S && !S.narrow && S.fy + 206 * S.k + rr > S.text.top ? S.text.right + rr : 0,
        rx = !S ? -9e3 : sh + Math.max(ringX, clear) + (S.narrow ? 0 : Math.sin(t * 0.31) * 16 + bob * 5),
        ry = !S
          ? -9e3
          : (S.narrow ? S.g[1] - S.U * (W < 600 ? 1.55 : 1) + bob * 4 : S.fy + 206 * S.k + Math.cos(t * 0.27) * 12 + bob * 4) -
            up,
        rs = S ? 1.5 * S.U * 0.93 : 1;
      gl.disable(gl.BLEND);
      gl.useProgram(bg.p);
      let u = bg.u;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, sd.x);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, wt.x);
      gl.uniform1i(u.wt, 0);
      gl.uniform1i(u.sd, 1);
      gl.uniform1f(u.full, 1);
      [
        ["res", w, h],
        ["org", 0, y0],
        ["ptr", P.x, P.y],
        ["oA", dx * e, A.scroll || 0],
        ["oB", -dx * (1 - e), 0],
        ["pan", pan[0] + (F ? (dx * e) / U : 0), pan[1]],
        ["kA", A.kind, 0],
        ["kB", L.kind, 0],
      ].forEach(([n, a, b]) => gl.uniform2f(u[n], a, b));
      gl.uniform4f(u.gA, ...A.g);
      gl.uniform4f(u.gB, ...L.g);
      [
        ["q", Q],
        ["t", t],
        ["W", W],
        ["U", U],
        ["A", m("A")],
        ["rg", m("rg")],
        ["dm", m("dm")],
        ["mixE", e],
        ["pe", P.e],
      ].forEach(([a, b]) => gl.uniform1f(u[a], b));
      gl.uniform4f(u.ring, rx, ry, 0.5, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(sp.p);
      u = sp.u;
      gl.uniform1i(u.a, 0);
      gl.uniform1f(u.full, 0);
      gl.uniform2f(u.vp, W, ch);
      gl.uniform1f(u.t, t);
      if (!born) return;
      const a = still ? 1 : Math.min(1, Math.max(0, (now - open0) / 1500)),
        op = a >= 1 ? 1 : 1 + 2.2 * Math.pow(a - 1, 3) + 1.2 * Math.pow(a - 1, 2),
        fd = still ? 1 : Math.min(1, (now - bornAt) / 350),
        lean = [(Math.sin(t * 0.9) * 0.018 + Math.sin(t * 0.41) * 0.014) * (1 + gust), Math.cos(t * 0.73) * 0.014 * (1 + gust)],
        seen = (y, r) => y + r > y0 && y - r < y0 + ch;
      if (S && seen(ry, rs))
        sprite(T.ring, rx, ry - y0, rs * (1 + bob * 0.012), rs * (1 + bob * 0.012), { an: Math.sin(t * 0.19) * 0.5, al: fd });
      if (L.sun || A.sun) {
        /* the parasol travels with the camera from one page to the next */
        const k = L.sun ? (A.sun ? m("k") : L.k) : A.k,
          fx = L.sun && A.sun ? m("fx") : L.sun ? L.fx + away * (1 - e) : A.fx - away * e,
          fy = L.sun && A.sun ? mix(A.fy - (A.scroll || 0), L.fy, e) : L.sun ? L.fy : A.fy - (A.scroll || 0),
          cx = fx + 1000 * k,
          cy = fy + 562.5 * k - y0,
          fw = 2000 * k,
          fh = 1125 * k;
        if (cy > -fh && cy < ch + fh) {
          sprite(T.props, cx, cy, fw, fh, { al: fd });
          if (a > 0) {
            /* on a wider quad than its picture: the wind leans it past the edge */
            sprite(T.shadow, cx, cy, fw * 1.25, fh * 1.25, {
              mode: 2,
              open: op,
              al: 0.5 * fd,
              gust,
              lean,
              hub: [0.829, 0.63, 0.275, 1.778],
            });
            sprite(T.parasol, cx, cy, fw, fh, {
              mode: 1,
              open: op,
              gust,
              lean,
              al: Math.min(1, fd * 2),
              hub: [0.7385, 0.306, 0.325, 1.778],
            });
          }
        }
      }
      for (const n of ["board", "ball"]) {
        const s = spots[n];
        if (T[n] && s && s.w && seen(s.y, s.w))
          sprite(T[n], s.x + dx * (F ? 1 - e : 0), s.y - y0, s.w, (s.w * T[n].h) / T[n].w, { al: fd });
      }
      if (!still && page === "home" && !F) {
        const c = (t % 17) / 6.5;
        if (c < 1) {
          const s = U * 1.05,
            gx = -s + (W + 2 * s) * c,
            gy = vh * (0.95 - 0.75 * c) + (scrollY - y0);
          sprite(T.gull, gx, gy, s * (0.8 + 0.2 * Math.abs(Math.sin(t * 3.2))), s, { mode: 3, an: 1.0, al: 0.3 });
        }
      }
    };
    const loop = (now) => {
      if (document.hidden) {
        on = false;
        return;
      }
      requestAnimationFrame(loop);
      if (last) {
        const d = now - last;
        slow = slow * 0.95 + Math.min(d, 100) * 0.05;
        if (slow > 26 && Q > 0.7 && born && now - born > 2500) {
          Q = Math.max(0.7, Q * 0.8);
          slow = 14;
          fresh = true;
        }
      }
      last = now;
      draw(now);
      if (born) document.body.classList.add("live");
    };
    const wake = () => {
      if (!on && !document.hidden) {
        on = true;
        last = 0;
        lay();
        requestAnimationFrame(loop);
      }
    };
    document.addEventListener("visibilitychange", wake);
    wake();
    if (/[?&]q=/.test(location.search)) Q = +location.search.match(/q=([\d.]+)/)[1];
  };
  start().catch((e) => console.warn("beach:", e));
}
