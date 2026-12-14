// A deterministic print of the lake, drawn once. Only the boat, birds and
// light on the water move. The scene runs without any third-party requests.
(() => {
  if (document.querySelector(".alternate")) return;
  const canvas = document.querySelector("#lake");
  const ctx = canvas.getContext("2d");
  const base = document.createElement("canvas");
  const W = 1800,
    H = 660,
    horizon = 428;
  base.width = W * 1.5;
  base.height = H * 1.5;
  const c = base.getContext("2d");
  c.scale(1.5, 1.5);
  let seed = 835;
  const rand = () =>
    (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  function fade(y, b, a, z) {
    let f = c.createLinearGradient(0, y, 0, b);
    f.addColorStop(0, a);
    f.addColorStop(1, z);
    return f;
  }
  function shape(g, points, color) {
    g.fillStyle = color;
    g.beginPath();
    for (const p of points) g.lineTo(...p);
    g.closePath();
    g.fill();
  }
  function pine(x, y, h, color) {
    const p = [[x, y - h]],
      q = [];
    for (let i = 1; i <= 14; i++) {
      let t = i / 16,
        b = y - h + h * t,
        w = h * (0.028 + t * 0.155);
      p.push([x - w * (0.7 + rand() * 0.6), b], [x - w * 0.46, b - h * 0.026]);
      q.push([x + w * (0.7 + rand() * 0.6), b], [x + w * 0.5, b - h * 0.028]);
    }
    shape(
      c,
      [
        ...p,
        [x - h * 0.019, y - h * 0.19],
        [x - h * 0.018, y + 2],
        [x + h * 0.018, y + 2],
        [x + h * 0.019, y - h * 0.19],
        ...q.reverse(),
      ],
      color,
    );
  }
  // Roughen each slope at several scales. Keep the distant ridges soft.
  function ridge(vertices, amp, top, bottom, trees = 0, foot = horizon) {
    const points = [];
    function divide([x, y], [u, v], a) {
      if (u - x < 2) {
        points.push([x, y]);
        return;
      }
      let mid = [(x + u) * 0.5, (v + y) * 0.5 + a * (rand() - 0.5)];
      divide([x, y], mid, a * 0.64);
      divide(mid, [u, v], a * 0.64);
    }
    vertices.slice(1).forEach((b, i) => divide(vertices[i], b, amp));
    points.push(vertices.at(-1));
    const shade = fade(
      Math.min(...vertices.map((p) => p[1])),
      foot,
      top,
      bottom,
    );
    const left = points[0][0],
      right = points.at(-1)[0];
    shape(c, [...points, [right, foot], [left, foot]], shade);
    if (trees)
      for (const [x, y] of points) {
        if (rand() < 0.54)
          pine(
            x,
            y + 1,
            trees *
              (0.08 + rand() ** 3) *
              Math.min(1, ((foot - y) * 3) / trees),
            shade,
          );
      }
  }
  // The white sky fades into the page above the artwork.
  c.fillStyle = fade(0, horizon, "#ddecff00", "#fff6db");
  c.fillRect(0, 0, W, horizon);
  const light = c.createRadialGradient(925, 360, 0, 925, 360, 490);
  light.addColorStop(0, "#fff8df");
  light.addColorStop(0.5, "#fff5ed75");
  light.addColorStop(1, "#fff5ed00");
  c.fillStyle = light;
  c.fillRect(0, 0, W, horizon);
  for (let i = 0; i < 34; i++) {
    let x = rand() * W,
      y = 100 + rand() * 220,
      w = 50 + rand() * 235;
    c.fillStyle = fade(y - 13, y + 6, "#ffffff00", "#ffffff70");
    c.beginPath();
    c.ellipse(x, y, w, rand() * 5 + 1, rand() * 0.024 - 0.012, 0, Math.PI * 2);
    c.fill();
  }
  c.fillStyle = "#fffef2";
  c.beginPath();
  c.arc(937, 330, 49, 0, 7);
  c.fill();
  ridge(
    [
      [0, 160],
      [180, 245],
      [340, 212],
      [464, 292],
      [516, 276],
      [650, 326],
      [722, 290],
      [824, 330],
      [861, 328],
      [928, 357],
      [1010, 331],
      [1064, 351],
      [1210, 278],
      [1270, 303],
      [1370, 245],
      [1500, 262],
      [1710, 194],
      [1800, 160],
    ],
    28,
    "#9bbde9",
    "#ebeffb",
  );
  ridge(
    [
      [0, 179],
      [124, 211],
      [221, 175],
      [374, 246],
      [401, 245],
      [525, 315],
      [595, 307],
      [723, 355],
      [768, 352],
      [867, 383],
      [983, 362],
      [1028, 374],
      [1135, 341],
      [1215, 350],
      [1345, 309],
      [1457, 220],
      [1570, 265],
      [1681, 231],
      [1800, 171],
    ],
    27,
    "#6799e1",
    "#dce9ff",
  );
  ridge(
    [
      [0, 131],
      [84, 161],
      [197, 251],
      [309, 262],
      [436, 326],
      [541, 350],
      [618, 350],
      [755, 394],
      [881, 404],
      [1002, 393],
      [1178, 364],
      [1260, 315],
      [1340, 333],
      [1430, 306],
      [1590, 211],
      [1701, 230],
      [1800, 200],
    ],
    24,
    "#437dd8",
    "#aacbff",
    5,
  );
  ridge(
    [
      [0, 198],
      [91, 238],
      [234, 309],
      [331, 291],
      [444, 352],
      [587, 376],
      [691, 407],
      [788, 417],
      [903, 428],
    ],
    18,
    "#2563cc",
    "#92b8ee",
    8,
  );
  ridge(
    [
      [906, 428],
      [1062, 397],
      [1175, 386],
      [1327, 330],
      [1460, 316],
      [1568, 271],
      [1699, 282],
      [1800, 215],
    ],
    13,
    "#2859bc",
    "#719ff0",
    10,
  );
  c.fillStyle = fade(horizon, H, "#b3d9fe", "#386ae2");
  c.fillRect(0, horizon, W, H - horizon);
  const glint = c.createRadialGradient(920, 445, 0, 920, 445, 455);
  glint.addColorStop(0, "#fff2ce");
  glint.addColorStop(0.42, "#e0ebff8f");
  glint.addColorStop(1, "#accfff00");
  c.fillStyle = glint;
  c.fillRect(0, horizon, W, H - horizon);
  for (let i = 0; i < 1300; i++) {
    let y = horizon + rand() ** 2 * 240;
    c.fillStyle = rand() < 0.5 ? "#ffffff47" : "#305baa25";
    c.fillRect(rand() * W, y, 2 + rand() ** 3 * 58, 0.3 + rand() * 0.9);
  }
  // Pine-covered inlets and tapering reflections.
  function inlet(v, a, z, t, d) {
    c.save();
    c.translate(0, d * 2);
    c.scale(1, -1);
    c.globalAlpha = 0.25;
    ridge(v, 13, a, z, t * 0.6, d);
    c.restore();
    ridge(v, 15, a, z, t, d);
  }
  inlet(
    [
      [0, 259],
      [138, 280],
      [273, 354],
      [421, 371],
      [548, 414],
      [654, 427],
      [745, 450],
    ],
    "#1044b9",
    "#467fe4",
    24,
    450,
  );
  inlet(
    [
      [1048, 465],
      [1162, 426],
      [1304, 403],
      [1431, 377],
      [1599, 342],
      [1715, 276],
      [1800, 245],
    ],
    "#153fa6",
    "#4174da",
    23,
    465,
  );
  inlet(
    [
      [0, 309],
      [113, 350],
      [186, 402],
      [384, 448],
      [478, 451],
      [588, 485],
    ],
    "#0b318a",
    "#225acf",
    38,
    485,
  );
  inlet(
    [
      [1210, 508],
      [1350, 457],
      [1439, 449],
      [1536, 411],
      [1660, 388],
      [1800, 326],
    ],
    "#0f307e",
    "#1c56c3",
    44,
    508,
  );
  inlet(
    [
      [1367, 572],
      [1470, 513],
      [1595, 471],
      [1760, 396],
      [1800, 399],
    ],
    "#0a2567",
    "#143fa1",
    72,
    572,
  );
  inlet(
    [
      [0, 421],
      [55, 401],
      [166, 449],
      [302, 482],
      [403, 545],
      [506, 560],
    ],
    "#0b2672",
    "#0e3ca6",
    67,
    560,
  );
  for (let side = 0; side < 2; side++) {
    c.save();
    if (side) {
      c.translate(W, 0);
      c.scale(-1, 1);
    }
    ridge(
      [
        [0, 443],
        [110, 490],
        [260, 571],
        [352, 615],
        [501, 674],
      ],
      24,
      "#0a215e",
      "#0b3085",
      68,
      700,
    );
    for (let i = 0; i < 180; i++) {
      let x = rand() * 422,
        y = 465 + x * 0.48;
      pine(
        x,
        y + rand() * 70,
        22 + rand() ** 2 * 210 * (1 - x / 430),
        "#081f59",
      );
    }
    ridge(
      [
        [0, 467],
        [130, 581],
        [224, 618],
        [450, 680],
      ],
      19,
      "#081f59",
      "#061a46",
      50,
      700,
    );
    c.restore();
  }
  // Fine, stable paper texture.
  const data = c.getImageData(0, 0, base.width, base.height);
  for (let i = 0; i < data.data.length; i += 4) {
    let n = (rand() - 0.5) * 11;
    for (let k = 0; k < 3; k++) data.data[i + k] += n;
  }
  c.putImageData(data, 0, 0);
  const sparks = Array.from({ length: 130 }, () => [rand(), rand(), rand()]);
  const birds = [
    [430, 157, 1],
    [482, 115, 0.71],
    [529, 147, 0.59],
    [388, 100, 0.62],
    [1360, 190, 0.57],
    [1386, 151, 0.82],
  ];
  function frame(t) {
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(base, 0, 0, W, H);
    for (const [x, y, f] of sparks) {
      const w = 1 + f * 16;
      ctx.fillStyle =
        "rgba(255,255,246," + (0.46 + 0.42 * Math.sin(t * 1.45 + f * 77)) + ")";
      ctx.fillRect(
        937 + (x - 0.5) * (42 + y * 405) + Math.cos(t + f * 9) * 6,
        432 + y * 218,
        w,
        1 + f,
      );
    }
    for (const [u, v, s] of birds) {
      const x = u + Math.sin(t * 0.084 + v) * 80,
        y = v + Math.sin(t * 0.4 + u) * 10;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(s, s);
      const q = 7 * Math.cos(t * 2.1 + u);
      ctx.beginPath();
      ctx.moveTo(-14, -q);
      ctx.quadraticCurveTo(-4, -q, 0, 2);
      ctx.quadraticCurveTo(6, -q - 2, 13, -q - 2);
      ctx.quadraticCurveTo(6, -q + 1, 0, 5);
      ctx.quadraticCurveTo(-6, -q + 2, -14, -q);
      ctx.fillStyle = "#274f9b";
      ctx.fill();
      ctx.restore();
    }
    let x = 849 + Math.sin(t * 0.082) * 105;
    ctx.save();
    ctx.translate(x, 521 + Math.sin(t * 2) * 0.8);
    ctx.fillStyle = "#2e60ae55";
    for (let i = 1; i < 18; i++)
      ctx.fillRect(
        Math.sin(t + i * 4) * 5 - 18 + i * 0.85,
        i * 2,
        35 - i * 1.65,
        1.3,
      );
    ctx.rotate(0.02 * Math.sin(t * 1.2));
    shape(
      ctx,
      [
        [-26, -7],
        [24, -7],
        [16, 0],
        [-19, 0],
      ],
      "#102e6c",
    );
    shape(
      ctx,
      [
        [-2, -66],
        [-2, -10],
        [-24, -10],
      ],
      "#ffffff",
    );
    shape(
      ctx,
      [
        [1, -56],
        [1, -10],
        [20, -10],
      ],
      "#fdf4cf",
    );
    ctx.fillStyle = "#16346a";
    ctx.fillRect(-2, -70, 1.3, 64);
    shape(
      ctx,
      [
        [-2, -69],
        [-14, -66],
        [-2, -63],
      ],
      "#ed7343",
    );
    ctx.restore();
  }
  const toggle = document.querySelector("#motion");
  const media = matchMedia("(prefers-reduced-motion: reduce)");
  let active = false,
    visible = true,
    elapsed = 0,
    last = 0,
    raf;
  function tick(now) {
    if (last && now - last < 32) {
      raf = requestAnimationFrame(tick);
      return;
    }
    if (last) elapsed += Math.min(now - last, 80) * 0.001;
    last = now;
    frame(elapsed);
    raf = requestAnimationFrame(tick);
  }
  function play() {
    cancelAnimationFrame(raf);
    last = 0;
    if (active && visible && !document.hidden)
      raf = requestAnimationFrame(tick);
    document.body.classList.toggle("still", !active);
    toggle.setAttribute(
      "aria-label",
      active ? "Pause animation" : "Play animation",
    );
    toggle.title = toggle.getAttribute("aria-label");
  }
  function size() {
    const ratio = Math.min(devicePixelRatio || 1, 1.5);
    canvas.width = Math.floor(canvas.offsetWidth * ratio);
    canvas.height = Math.floor(canvas.offsetHeight * ratio);
    ctx.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
    frame(elapsed);
  }
  new ResizeObserver(size).observe(canvas);
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    play();
  }).observe(canvas);
  document.addEventListener("visibilitychange", play);
  toggle.onclick = () => {
    active = !active;
    play();
  };
  media.onchange = () => {
    active = !media.matches;
    play();
  };
  size();
  media.onchange();
})();
