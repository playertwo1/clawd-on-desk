"use strict";
// Gera as animações originais "momentos dev" em assets/svg/clawd-dev-*.svg.
// Uso: node generate.js [dir-saida] [segundo-congelado]
const fs = require("fs");
const path = require("path");

const BODY = "#DE886D",
  INK = "#000000",
  LINE = "#3B3B46",
  STEEL = "#8D93A3",
  WHITE = "#F7F4EC";
const GREEN = "#3FAE5A",
  RED = "#E2504A",
  BLUE = "#5AA9E6",
  GOLD = "#F4B740",
  WOOD = "#9A6A3C",
  GREY = "#C9C5BC",
  MUG = "#5B7FD1";
let css, uid, freeze;

const r = (x, y, w, h, fill, extra = "") =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" ${extra}/>`;
const g = (cls, ...kids) => `<g class="${cls}">${kids.join("")}</g>`;
const at = (x, y, ...kids) => `<g transform="translate(${x} ${y})">${kids.join("")}</g>`;
const px = (rows, x, y, pal, s = 1) =>
  rows
    .map((row, j) =>
      [...row].map((c, i) => (pal[c] ? r(x + i * s, y + j * s, s, s, pal[c]) : "")).join("")
    )
    .join("");

// Cria uma animação e devolve o nome da classe. frames: { "0,100": "transform:..." }
function anim(dur, frames, { origin = "7.5px 15px", ease = "ease-in-out", delay = 0 } = {}) {
  const n = `a${uid++}`;
  const time = freeze == null ? `${delay}s infinite` : `${delay - freeze}s infinite paused`;
  css.push(
    `.${n}{transform-origin:${origin};animation:${n} ${dur}s ${ease} ${time}}@keyframes ${n}{` +
      Object.entries(frames)
        .map(
          ([k, v]) =>
            `${k
              .split(",")
              .map((p) => `${p}%`)
              .join(",")}{${v}}`
        )
        .join("") +
      "}"
  );
  return n;
}
const T = (s) => `transform:${s}`;
// Visível só entre os pares [início, fim] (em %).
function show(dur, ...spans) {
  const f = {};
  if (spans[0][0] > 0) f[0] = "opacity:0";
  for (const [a, b] of spans) {
    f[a] = "opacity:1";
    if (b < 100) f[b] = "opacity:0";
  }
  const last = spans[spans.length - 1][1];
  f[100] = last >= 100 ? "opacity:1" : "opacity:0";
  return anim(dur, f, { ease: "step-end" });
}

const shadow = (cls = "") => g(cls, r(3, 15, 9, 1, INK, 'opacity=".5"'));
const legs = () => [3, 5, 9, 11].map((x) => r(x, 13, 1, 2, BODY)).join("");
const run = (d) =>
  [3, 5, 9, 11]
    .map((x, i) =>
      g(
        anim(
          d,
          { "0,100": T("translateY(0)"), 50: T("translateY(-1.2px)") },
          { delay: i % 2 ? -d / 2 : 0 }
        ),
        r(x, 12, 1, 3, BODY)
      )
    )
    .join("");
const torso = () => r(2, 6, 11, 7, BODY);
const armL = (cls = "") => g(cls, r(0, 9, 2.2, 2, BODY));
const armR = (cls = "") => g(cls, r(12.8, 9, 2.2, 2, BODY));
const blink = (d = 4) =>
  anim(d, { "0,44,50,100": T("scaleY(1)"), 47: T("scaleY(.1)") }, { origin: "7.5px 9px" });
const open = () => r(4, 8, 1, 2, INK) + r(10, 8, 1, 2, INK);
const happy = () =>
  [4, 10].map((x) => r(x - 1, 9, 1, 1, INK) + r(x, 8, 1, 1, INK) + r(x + 1, 9, 1, 1, INK)).join("");
const squint = () =>
  r(3.5, 7.5, 1, 1, INK) +
  r(4.5, 8.5, 1, 1, INK) +
  r(3.5, 9.5, 1, 1, INK) +
  r(10.5, 7.5, 1, 1, INK) +
  r(9.5, 8.5, 1, 1, INK) +
  r(10.5, 9.5, 1, 1, INK);
const breathe = () => anim(3.2, { "0,100": T("scale(1,1)"), 50: T("scale(1.02,.97)") });
// Marca invisível que o app segue para posicionar chapéu e cigarro. Fica dentro
// do grupo que move o corpo; os acessórios são pintados por cima da cena toda.
const anchor = (id = "accessory-anchor") => `<g id="${id}"></g>`;
// Converte uma pose ("ease-in-out" entre chaves) em outra derivada dela, quadro a quadro.
function track(dur, keys, toFrame) {
  const ease = (t) => {
    let a = 0,
      b = 1;
    for (let i = 0; i < 30; i++) {
      const m = (a + b) / 2,
        x = 3 * m * (1 - m) ** 2 * 0.42 + 3 * m * m * (1 - m) * 0.58 + m ** 3;
      if (x < t) a = m;
      else b = m;
    }
    return 3 * a * a * (1 - a) + a ** 3;
  };
  const f = {};
  for (let i = 1; i < keys.length; i++) {
    const [p, v] = keys[i - 1],
      [q, w] = keys[i],
      n = v === w ? 1 : 10;
    for (let k = 0; k <= n; k++)
      f[+(p + ((q - p) * k) / n).toFixed(2)] = toFrame(v + (w - v) * ease(k / n));
  }
  return anim(dur, f, { ease: "linear" });
}
const pet = (eyes, o = {}) =>
  (o.anchor === false ? "" : anchor()) +
  (o.legs || legs()) +
  torso() +
  armL(o.l) +
  armR(o.r) +
  eyes;
const HEART = [".H.H.", "HHHHH", "HHHHH", ".HHH.", "..H.."];
const star = (x, y, c = GOLD) => px([".s.", "sss", ".s."], x, y, { s: c });

const scenes = {
  duck: [
    "Pato de borracha",
    8,
    () => {
      const d = 8,
        talk = show(d, [4, 50]),
        idea = show(d, [56, 94]);
      const dot = (i) =>
        g(
          anim(
            1.2,
            { "0,60,100": T("translateY(0)"), 30: T("translateY(-1px)") },
            { delay: i * 0.2 }
          ),
          r(1 + i * 3, -4, 1.5, 1.5, LINE)
        );
      return (
        shadow() +
        r(17, 15, 8, 1, INK, 'opacity=".4"') +
        g(
          breathe(),
          pet(g(show(d, [0, 56], [94, 100]), g(blink(), at(0.7, 0, open()))) + g(idea, happy()), {
            r: anim(
              d,
              {
                "0,6,50,100": T("rotate(0)"),
                "14,30,44": T("rotate(-28deg)"),
                "22,37": T("rotate(8deg)"),
              },
              { origin: "13px 10px" }
            ),
          })
        ) +
        g(
          talk,
          at(
            -13,
            0,
            r(-1, -6, 11, 6, LINE) +
              r(-0.3, -5.3, 9.6, 4.6, WHITE) +
              r(7, 0, 2, 1, LINE) +
              r(8, 1, 1, 1, LINE) +
              dot(0) +
              dot(1) +
              dot(2)
          )
        ) +
        g(
          idea,
          at(
            -14,
            0,
            g(
              anim(0.9, { "0,100": T("translateY(0)"), 50: T("translateY(-.7px)") }),
              px(
                ["..YYY..", ".YYWYY.", ".YWYYY.", ".YYYYY.", "..YYY..", "..SSS..", "...S..."],
                4,
                -4,
                { Y: "#FFD84D", W: "#FFF6C9", S: STEEL }
              ) +
                r(1.5, -2, 1.5, 1, GOLD) +
                r(12, -2, 1.5, 1, GOLD) +
                r(7, -7, 1, 1.6, GOLD)
            )
          )
        ) +
        g(
          anim(
            d,
            {
              "0,54,68,100": T("rotate(0)"),
              "57,63": T("rotate(-10deg)"),
              "60,66": T("rotate(8deg)"),
            },
            { origin: "21px 15px" }
          ),
          px(
            [
              "..YYY....",
              ".YYYYY...",
              ".YKYYY...",
              "OOYYYY..Y",
              "..YYYYYYY",
              ".YYYYDDYY",
              ".YYYDDYYY",
              "..YYYYYY.",
            ],
            16,
            7,
            { Y: "#FFD23F", O: "#F08A24", K: INK, D: "#E5B21F" }
          )
        )
      );
    },
  ],
  treadmill: [
    "Loop infinito na esteira",
    4,
    () => {
      const s = anim(0.5, {
        "0,100": T("translateY(0) rotate(4deg)"),
        50: T("translateY(-1px) rotate(4deg)"),
      });
      const belt = anim(
        0.4,
        { 0: T("translateX(0)"), 100: T("translateX(-4px)") },
        { ease: "linear" }
      );
      const sweat = (y, dl) =>
        g(
          anim(
            1,
            {
              0: "opacity:1;transform:translate(0,0)",
              "80,100": "opacity:0;transform:translate(-6px,-3px)",
            },
            { delay: dl }
          ),
          r(0, y, 1, 1.4, BLUE)
        );
      return (
        r(20, 2, 1.5, 14, STEEL) +
        r(16, 5, 5, 1.2, STEEL) +
        r(15.5, -5, 10, 7, LINE) +
        r(16.3, -4.2, 8.4, 5.4, "#17332A") +
        g(
          anim(2, { "0,100": "opacity:1", 50: "opacity:.35" }),
          px([".gg.gg.", "g..g..g", ".gg.gg."], 17, -3, { g: "#5BE08A" })
        ) +
        g(
          s,
          pet(g(show(4, [0, 60]), open()) + g(show(4, [60, 100]), squint()), {
            legs: run(0.5),
            l: anim(
              0.5,
              { "0,100": T("rotate(-20deg)"), 50: T("rotate(25deg)") },
              { origin: "2px 10px" }
            ),
            r: anim(
              0.5,
              { "0,100": T("rotate(20deg)"), 50: T("rotate(-25deg)") },
              { origin: "13px 10px" }
            ),
          })
        ) +
        sweat(5, 0) +
        sweat(7, -0.5) +
        r(-5, 15, 27, 3, LINE) +
        `<clipPath id="belt"><rect x="-4" y="15.5" width="25" height="1"/></clipPath><g clip-path="url(#belt)">${g(belt, Array.from({ length: 9 }, (_, i) => r(-4 + i * 4, 15.5, 2, 1, STEEL)).join(""))}</g>` +
        r(-4, 18, 2, 1, INK) +
        r(19, 18, 2, 1, INK)
      );
    },
  ],
  tug: [
    "Cabo de guerra do merge",
    6,
    () => {
      const d = 6;
      const sway = anim(d, {
        "0,100": T("translateX(0)"),
        12: T("translateX(-2px)"),
        26: T("translateX(2px)"),
        40: T("translateX(-2.5px)"),
        54: T("translateX(2px)"),
        "66,99": T("translateX(0)"),
      });
      const one = (band, flip) =>
        `<g transform="translate(${flip ? 27.5 : -12.5} 3) scale(${flip ? -0.8 : 0.8} .8)">` +
        shadow() +
        g(
          anim(
            d,
            {
              "0,66": T(`rotate(-6deg)`),
              "72,86": T("rotate(-22deg)"),
              "95,100": T("rotate(-6deg)"),
            },
            { origin: "3px 15px" }
          ),
          pet(g(show(d, [0, 68], [92, 100]), squint()) + g(show(d, [68, 92]), open()), {
            l: "",
            anchor: !flip,
          }) + r(2, 6, 11, 1.3, band)
        ) +
        "</g>";
      return (
        g(
          sway,
          one(GREEN, false),
          one(BLUE, true),
          g(
            show(d, [0, 67], [95, 100]),
            r(-1, 10.6, 17, 1, "#D8B27A") + r(6.8, 10.2, 1.5, 3.6, RED)
          ),
          g(
            show(d, [67, 95]),
            r(-2, 10.6, 4, 1, "#D8B27A") +
              r(2, 11.6, 1, 2.6, "#D8B27A") +
              r(13, 10.6, 4, 1, "#D8B27A") +
              r(12, 11.6, 1, 2.6, "#D8B27A")
          )
        ) + g(show(d, [67, 78]), star(6, 5) + star(3, 2, WHITE) + star(9.5, 1.5, RED))
      );
    },
  ],
  checklist: [
    "Riscando a lista",
    8,
    () => {
      const d = 8,
        row = (i) => {
          const s = 14 + i * 18,
            y = -8 + i * 4;
          return (
            r(-12, y, 2.4, 2.4, LINE) +
            r(-11.5, y + 0.5, 1.4, 1.4, WHITE) +
            r(-8.5, y + 0.7, i % 2 ? 4 : 5, 1, GREY) +
            g(
              show(d, [s, 97]),
              r(-12, y, 2.4, 2.4, WHITE) +
                px(["....g", "g..g.", ".gg.."], -12.3, y, { g: GREEN }, 0.8)
            )
          );
        };
      const nod = { "0,100": T("translateY(0)") };
      for (let i = 0; i < 4; i++) {
        const s = 14 + i * 18;
        nod[`${s - 3},${s + 4}`] = T("translateY(0)");
        nod[s] = T("translateY(.8px)");
      }
      return (
        shadow() +
        r(-14, -11, 12, 21, WOOD) +
        r(-13, -9.5, 10, 18.5, WHITE) +
        r(-10, -12, 4, 2.2, STEEL) +
        [0, 1, 2, 3].map(row).join("") +
        g(
          anim(d, nod),
          pet(
            g(show(d, [0, 74], [97, 100]), g(blink(), at(-1, 0, open()))) +
              g(show(d, [74, 97]), happy()),
            {
              l: anim(
                d,
                { "0,100": T("rotate(12deg)"), 50: T("rotate(18deg)") },
                { origin: "2px 10px" }
              ),
            }
          ) +
            `<g transform="rotate(20 15 8)">${r(14.2, 3, 1.4, 6, GOLD)}${r(14.2, 2, 1.4, 1, "#F2A0A0")}${r(14.5, 9, 0.8, 1, LINE)}</g>`
        )
      );
    },
  ],
  confetti: [
    "Testes verdes",
    4,
    () => {
      const d = 4,
        cols = [GREEN, RED, BLUE, GOLD, "#A979E8"];
      const jump = anim(d, {
        "0,22,44,66,100": T("translateY(0) scale(1.05,.93)"),
        "11,33,55": T("translateY(-5px) scale(.97,1.04)"),
        "75,92": T("translateY(0) scale(1,1)"),
      });
      const bits = Array.from({ length: 22 }, (_, i) => {
        const x = -11 + ((i * 17) % 37),
          y = -14 + ((i * 5) % 7);
        return g(
          anim(
            d,
            {
              0: "opacity:0;transform:translate(0,0)",
              8: "opacity:1;transform:translate(0,0)",
              80: `opacity:1;transform:translate(${(i % 5) - 2}px,${28 - ((i * 5) % 7)}px)`,
              "92,100": `opacity:0;transform:translate(${(i % 5) - 2}px,${28 - ((i * 5) % 7)}px)`,
            },
            { ease: "linear", delay: (-((i * 7) % 11) / 11) * d }
          ),
          r(x, y, 1, i % 3 ? 1 : 1.8, cols[i % 5])
        );
      }).join("");
      return (
        shadow(anim(d, { "0,22,44,66,100": T("scaleX(1)"), "11,33,55": T("scaleX(.7)") })) +
        g(
          anim(
            d,
            {
              0: "opacity:0;transform:scale(.2)",
              8: "opacity:1;transform:scale(1.2)",
              "13,90": "opacity:1;transform:scale(1)",
              100: "opacity:0;transform:scale(1)",
            },
            { origin: "7.5px -14px" }
          ),
          px(
            [".......gG", "......gG.", "g....gG..", "gG..gG...", ".gGgG....", "..gG....."],
            1,
            -22,
            { g: "#5CCB76", G: GREEN },
            1.4
          )
        ) +
        bits +
        g(
          jump,
          pet(happy(), {
            l: anim(
              0.5,
              { "0,100": T("rotate(35deg)"), 50: T("rotate(60deg)") },
              { origin: "2px 10px" }
            ),
            r: anim(
              0.5,
              { "0,100": T("rotate(-35deg)"), 50: T("rotate(-60deg)") },
              { origin: "13px 10px" }
            ),
          })
        )
      );
    },
  ],
  rocket: [
    "Deploy no ar",
    4,
    () => {
      const d = 4;
      const fly = anim(
        d,
        {
          "0,12": T("translate(0,0)"),
          15: T("translate(.4px,0)"),
          18: T("translate(-.4px,0)"),
          21: T("translate(.4px,0)"),
          24: T("translate(-.4px,0)"),
          28: T("translate(0,-1px)"),
          52: "opacity:1;transform:translate(0,-44px)",
          53: "opacity:0;transform:translate(0,-44px)",
          92: "opacity:0;transform:translate(0,0)",
          100: "opacity:1;transform:translate(0,0)",
        },
        { ease: "ease-in" }
      );
      const puff = (x, dx, dl) =>
        g(
          anim(d, {
            "0,14": "opacity:0;transform:translate(0,0)",
            [20 + dl]: "opacity:.95;transform:translate(0,0)",
            [52 + dl]: `opacity:0;transform:translate(${dx}px,-4px)`,
            100: `opacity:0;transform:translate(${dx}px,-4px)`,
          }),
          r(x, 12.5, 3, 3, GREY) + r(x + 1, 11.5, 2, 1, GREY)
        );
      return (
        shadow() +
        r(18, 15, 9, 1, STEEL) +
        g(
          fly,
          g(
            show(d, [14, 53]),
            g(
              anim(
                0.25,
                { "0,100": T("scaleY(1)"), 50: T("scaleY(1.5)") },
                { origin: "22.5px 14px" }
              ),
              r(21, 14, 3, 2, GOLD) + r(21.5, 16, 2, 1.4, RED)
            )
          ),
          px(
            [
              "...R...",
              "..RRR..",
              "..WWW..",
              ".WWWWW.",
              ".WBBBW.",
              ".WBCBW.",
              ".WBBBW.",
              ".WWWWW.",
              "RWWWWWR",
              "RWWWWWR",
              "RRGGGRR",
              "R.GGG.R",
            ],
            19,
            3,
            { R: RED, W: "#DDDAD2", B: BLUE, C: "#BFE3FB", G: STEEL }
          )
        ) +
        puff(17, -3, 0) +
        puff(20, 0, 3) +
        puff(24, 3, 1) +
        puff(26, 2, 4) +
        g(
          show(d, [56, 90]),
          g(
            anim(
              0.8,
              { "0,100": T("scale(1)"), 50: T("scale(1.5)") },
              { origin: "22.5px -16.5px" }
            ),
            star(21, -18)
          )
        ) +
        g(
          anim(d, { "0,28,56,64,72,100": T("translateY(0)"), "60,68": T("translateY(-3px)") }),
          pet(
            g(show(d, [0, 28], [92, 100]), at(0.8, 0, open())) +
              g(show(d, [28, 56]), at(1, -1.2, open())) +
              g(show(d, [56, 92]), happy()),
            {
              r: anim(
                d,
                { "0,8,56,100": T("rotate(0)"), "12,50": T("rotate(-40deg)") },
                { origin: "13px 10px" }
              ),
            }
          )
        )
      );
    },
  ],
  fire: [
    "Está tudo sob controle",
    5,
    () => {
      const d = 5,
        A = [
          "...R....",
          "..RR..R.",
          "..ROR.R.",
          ".RROORR.",
          ".ROOYOR.",
          "RROYYOOR",
          "ROYYYYOR",
          "ROYWWYOR",
        ],
        B = [
          "....R...",
          ".R.RR...",
          ".R.ROR..",
          ".RROORR.",
          ".ROYOOR.",
          "ROOYYORR",
          "ROYYYYOR",
          "ROYWWYOR",
        ];
      const pal = { R: RED, O: "#F28A2E", Y: GOLD, W: "#FFF0B3" };
      const flame = (x, y, s, dl) => {
        const o = (on) =>
          anim(
            0.5,
            on
              ? { 0: "opacity:1", 50: "opacity:0", 100: "opacity:0" }
              : { 0: "opacity:0", 50: "opacity:1", 100: "opacity:1" },
            { ease: "step-end", delay: dl }
          );
        return g(o(true), px(A, x, y, pal, s)) + g(o(false), px(B, x, y, pal, s));
      };
      const smoke = (x, dl) =>
        g(
          anim(
            3,
            {
              0: "opacity:0;transform:translateY(0)",
              20: "opacity:.7;transform:translateY(-3px)",
              100: "opacity:0;transform:translateY(-14px)",
            },
            { ease: "linear", delay: dl }
          ),
          r(x, -4, 2, 2, "#8B8B93")
        );
      const sip = anim(
        d,
        {
          "0,40,82,100": T("translate(0,0) rotate(0)"),
          "52,70": T("translate(-3px,-1.5px) rotate(-14deg)"),
        },
        { origin: "15px 10px" }
      );
      return (
        smoke(-5, 0) +
        smoke(4, -1.2) +
        smoke(17, -2.1) +
        flame(-4, 0, 1.2, 0) +
        flame(8, -1, 1.2, -0.2) +
        shadow() +
        g(
          breathe(),
          anchor() +
            legs() +
            torso() +
            armL() +
            g(show(d, [0, 48], [76, 100]), g(blink(5), open())) +
            g(show(d, [48, 76]), r(3.5, 9, 2, 0.8, INK) + r(9.5, 9, 2, 0.8, INK))
        ) +
        g(
          sip,
          r(12.8, 9, 2.2, 2, BODY) +
            r(15, 7, 4, 4.5, MUG) +
            r(19, 8, 1.3, 0.8, MUG) +
            r(19.6, 8, 0.8, 2.4, MUG) +
            r(19, 9.8, 1.3, 0.8, MUG) +
            r(15.5, 7, 3, 0.8, "#6B4226")
        ) +
        flame(-11, 7, 1.05, -0.1) +
        flame(20, 7, 1.05, -0.3)
      );
    },
  ],
  press: [
    "Compactando o contexto",
    5,
    () => {
      const d = 5;
      // A placa desce, amassa o chapéu contra a cabeça e sai de cena antes do pulo.
      // Chapéus altos encostam nela mais cedo, por isso têm marca própria.
      const plate = anim(
        d,
        {
          "0,10": T("translateY(-23px)"),
          "24,44": T("translateY(0)"),
          "70,84": T("translateY(-37px)"),
          "95,100": T("translateY(-23px)"),
        },
        { ease: "linear" }
      );
      const crush = (touch) =>
        anim(
          d,
          { [`0,${touch}`]: T("scaleY(1)"), "20.5,72": T("scaleY(.04)"), "78,100": T("scaleY(1)") },
          { origin: "7.5px 6.5px", ease: "linear" }
        );
      const body = anim(d, {
        "0,20": T("scale(1,1)"),
        "24,44": T("scale(1.45,.36)"),
        60: T("scale(1.3,.42)"),
        "66,72": T("scale(1.35,.36)"),
        78: T("scale(.85,1.25) translateY(-2px)"),
        84: T("scale(1.08,.92)"),
        "89,100": T("scale(1,1)"),
      });
      const puff = (x, dx) =>
        g(
          anim(d, {
            "0,22": "opacity:0;transform:translateX(0)",
            26: "opacity:1;transform:translateX(0)",
            "44,100": `opacity:0;transform:translateX(${dx}px)`,
          }),
          r(x, 12, 2, 2, GREY) + r(x + dx / 4, 10, 1.4, 1.4, GREY)
        );
      const page = (x, y) =>
        g(
          anim(d, {
            0: "opacity:0",
            "4,16": `opacity:1;transform:translateY(0)`,
            "22,100": "opacity:0;transform:translateY(8px)",
          }),
          r(x, y, 5, 6, WHITE) + r(x + 1, y + 1.4, 3, 0.7, GREY) + r(x + 1, y + 3, 2, 0.7, GREY)
        );
      return (
        shadow(anim(d, { "0,19,89,100": T("scaleX(1)"), "24,72": T("scaleX(1.5)") })) +
        page(-7, 1) +
        page(17, 0) +
        g(
          body,
          g(crush(15), anchor()),
          g(crush(11), anchor("tall-hat-anchor")),
          anchor("mouth-anchor"),
          pet(g(show(d, [0, 14], [86, 100]), open()) + g(show(d, [14, 86]), squint()), {
            anchor: false,
          })
        ) +
        g(
          plate,
          r(5.5, -26, 4, 35, STEEL) +
            r(6.3, -26, 1, 35, "#B9BECB") +
            r(-5, 8.8, 25, 3, LINE) +
            r(-5, 8.8, 25, 0.8, STEEL) +
            Array.from({ length: 6 }, (_, i) => r(-4 + i * 4, 10.4, 2, 1.4, GOLD)).join("")
        ) +
        puff(-6, -5) +
        puff(19, 5) +
        g(show(d, [76, 90]), star(-3, 1) + star(15, 0))
      );
    },
  ],
  fishing: [
    "Pescando na pausa",
    9,
    () => {
      const d = 9;
      const rod = anim(
        d,
        { "0,48,82,100": T("rotate(0)"), "51,55": T("rotate(7deg)"), "60,74": T("rotate(-22deg)") },
        { origin: "14px 10px" }
      );
      const bob = anim(1.8, { "0,100": T("translateY(0)"), 50: T("translateY(.6px)") });
      const fish = anim(
        d,
        {
          "0,54": "opacity:0;transform:translate(0,6px)",
          56: "opacity:1;transform:translate(0,2px) rotate(0)",
          64: "opacity:1;transform:translate(-1px,-15px) rotate(-60deg)",
          74: "opacity:1;transform:translate(1px,2px) rotate(-150deg)",
          "75,100": "opacity:0;transform:translate(1px,6px)",
        },
        { origin: "23.5px 11px" }
      );
      return (
        shadow() +
        g(fish, px([".FFFF.F", "FKFFFFF", "FFFFFFF", ".FFFF.F"], 20, 9, { F: "#58B8A8", K: INK })) +
        g(
          breathe(),
          pet(
            g(show(d, [0, 49], [80, 100]), g(blink(), at(0.8, 0.3, open()))) +
              g(show(d, [49, 60]), squint()) +
              g(show(d, [60, 80]), happy())
          )
        ) +
        g(
          rod,
          Array.from({ length: 11 }, (_, i) => r(13.5 + i, 9 - i * 1.1, 1.3, 1.4, WOOD)).join("") +
            g(show(d, [0, 57], [84, 100]), r(24.3, -2, 0.4, 15, GREY))
        ) +
        g(
          show(d, [0, 49], [84, 100]),
          g(bob, r(23.5, 12, 2, 1.2, RED) + r(23.5, 13.2, 2, 1, WHITE))
        ) +
        r(16, 14.5, 14, 4.5, BLUE) +
        r(16, 14.5, 14, 0.8, "#A9D6F5") +
        g(
          anim(2.4, { "0,100": T("translateX(0)"), 50: T("translateX(1.5px)") }),
          r(18, 16.3, 3, 0.6, "#A9D6F5") + r(24, 17.2, 3, 0.6, "#A9D6F5")
        ) +
        g(show(d, [49, 58]), r(-4, -1, 1.6, 4, RED) + r(-4, 4, 1.6, 1.5, RED)) +
        g(
          show(d, [55, 60], [73, 78]),
          r(20, 12, 1, 1.5, BLUE) +
            r(27, 12, 1, 1.5, BLUE) +
            r(18.5, 10.5, 1, 1, BLUE) +
            r(28, 10.5, 1, 1, BLUE)
        )
      );
    },
  ],
  umbrella: [
    "Vazamento de memória",
    4,
    () => {
      const drop = (x, y0, y1, dl) =>
        g(
          anim(
            1,
            {
              0: "opacity:1;transform:translateY(0)",
              90: `opacity:1;transform:translateY(${y1 - y0}px)`,
              "91,100": `opacity:0;transform:translateY(${y1 - y0}px)`,
            },
            { ease: "linear", delay: dl }
          ),
          r(x, y0, 0.9, 1.8, BLUE)
        );
      const cloud =
        [
          [-1, -23, 9, 3],
          [6, -24, 7, 4],
          [-5, -20, 25, 4],
          [-3, -21, 21, 2],
        ]
          .map(([x, y, w, h]) => r(x, y, w, h, STEEL))
          .join("") + r(-5, -17, 25, 1, "#6E7484");
      const top =
        [
          [5, -9, 6],
          [2, -8, 12],
          [0, -7, 16],
          [-2, -6, 20],
          [-4, -5, 24],
          [-5, -4, 26],
        ]
          .map(([x, y, w]) => r(x, y, w, 1, RED))
          .join("") +
        [-5, 3.7, 12.4].map((x) => r(x, -3, 8.6, 1, RED) + r(x + 1, -2, 6.6, 1, RED)).join("") +
        r(7.4, -10, 1.2, 1, LINE) +
        r(6, -8, 4, 5, "#F27C75");
      return (
        shadow() +
        g(anim(4, { "0,100": T("translateX(-1px)"), 50: T("translateX(1px)") }), cloud) +
        [
          [-9, 14, 0],
          [-7, 14, -0.45],
          [22, 14, -0.2],
          [24, 14, -0.7],
          [-2, -12, -0.3],
          [3, -14, -0.8],
          [9, -14, -0.1],
          [14, -13, -0.55],
          [18, -11, -0.9],
        ]
          .map(([x, y, dl]) => drop(x, -16, y, dl))
          .join("") +
        r(-11, 15, 6, 0.8, "#A9D6F5") +
        r(20, 15, 7, 0.8, "#A9D6F5") +
        g(
          anim(4, { "0,100": T("rotate(-2deg)"), 50: T("rotate(2deg)") }, { origin: "14px 11px" }),
          r(13.8, -9, 0.9, 20, LINE) + at(0, -5, top)
        ) +
        g(
          breathe(),
          pet(
            g(show(4, [0, 55], [90, 100]), g(blink(), open())) +
              g(show(4, [55, 90]), at(0.6, -0.9, open())),
            { r: "" }
          )
        )
      );
    },
  ],
  plant: [
    "Cuidando da plantinha",
    9,
    () => {
      const d = 9;
      const can = anim(
        d,
        { "0,6,46,100": T("rotate(0)"), "12,40": T("rotate(28deg)") },
        { origin: "13px 10px" }
      );
      const stem = anim(
        d,
        {
          "0,16": T("scaleY(.25)"),
          30: T("scaleY(.6)"),
          "46,94": T("scaleY(1)"),
          100: T("scaleY(.25)"),
        },
        { origin: "24px 10px" }
      );
      const bloom = anim(
        d,
        {
          "0,48": "opacity:0;transform:scale(.2)",
          54: "opacity:1;transform:scale(1.25)",
          "58,93": "opacity:1;transform:scale(1)",
          "97,100": "opacity:0;transform:scale(.2)",
        },
        { origin: "24px -1px" }
      );
      const dropA = (x, dl) =>
        g(
          show(d, [12, 41]),
          g(
            anim(
              0.7,
              {
                0: "opacity:1;transform:translateY(0)",
                100: "opacity:.4;transform:translateY(5px)",
              },
              { ease: "linear", delay: dl }
            ),
            r(x, 5.5, 0.8, 1.4, BLUE)
          )
        );
      return (
        shadow() +
        r(19, 15, 10, 1, INK, 'opacity=".4"') +
        g(
          stem,
          r(23.6, 1, 0.9, 9, GREEN) +
            r(21, 6, 2.6, 1.3, GREEN) +
            r(20.4, 5, 1.6, 1.3, GREEN) +
            r(24.5, 4, 2.6, 1.3, GREEN) +
            r(26, 3, 1.6, 1.3, GREEN)
        ) +
        g(
          bloom,
          px(
            [".PP.PP.", "PPPPPPP", ".PYYYP.", "PPYYYPP", ".PYYYP.", "PPPPPPP", ".PP.PP."],
            20.5,
            -4.5,
            { P: "#F08BB4", Y: GOLD }
          )
        ) +
        r(19.5, 9.5, 9, 1.8, "#B5633F") +
        r(20.5, 11.3, 7, 3.7, "#C9754E") +
        g(
          breathe(),
          pet(
            g(show(d, [0, 48], [94, 100]), g(blink(), at(0.8, 0, open()))) +
              g(show(d, [48, 94]), happy()),
            { r: "" }
          )
        ) +
        g(
          can,
          r(12.8, 9, 2.2, 2, BODY) +
            r(13.5, 4.5, 5, 5, BLUE) +
            r(14.5, 3, 3, 0.8, "#3E7FB5") +
            r(14, 3, 0.8, 1.6, "#3E7FB5") +
            r(17.3, 3, 0.8, 1.6, "#3E7FB5") +
            r(18.5, 6, 1.5, 1, BLUE) +
            r(19.5, 5, 1.5, 1, BLUE) +
            r(20.5, 3.6, 1.2, 1.8, "#3E7FB5")
        ) +
        dropA(22, 0) +
        dropA(23.5, -0.35) +
        dropA(25, -0.2) +
        g(
          anim(d, {
            "0,58": "opacity:0;transform:translateY(0)",
            64: "opacity:1;transform:translateY(-1px)",
            "86,100": "opacity:0;transform:translateY(-6px)",
          }),
          px(HEART, -7, 3, { H: "#F2788F" })
        )
      );
    },
  ],
  clockout: [
    "Fim de expediente",
    8,
    () => {
      const d = 8;
      const sun = anim(d, {
        0: T("translateY(0)"),
        "45,92": T("translateY(17px)"),
        100: T("translateY(0)"),
      });
      const moon = anim(d, {
        "0,42": "opacity:0;transform:translateY(8px)",
        "60,90": "opacity:1;transform:translateY(0)",
        "96,100": "opacity:0;transform:translateY(0)",
      });
      const step = anim(0.7, {
        "0,100": T("translateY(0) rotate(-2deg)"),
        50: T("translateY(-1px) rotate(2deg)"),
      });
      const dash = anim(
        1.4,
        { 0: T("translateX(0)"), 100: T("translateX(-8px)") },
        { ease: "linear" }
      );
      return (
        `<clipPath id="sky"><rect x="-15" y="-25" width="45" height="37"/></clipPath><clipPath id="road"><rect x="-10" y="16" width="35" height="2"/></clipPath>` +
        `<g clip-path="url(#sky)">${g(sun, px(["...YYYY...", ".YYYYYYYY.", ".YYYYYYYY.", "YYYYYYYYYY", "YYYYYYYYYY", "YYYYYYYYYY", "YYYYYYYYYY", ".OOOOOOOO.", ".OOOOOOOO.", "...OOOO..."], 15, -5, { Y: GOLD, O: "#F28A2E" }))}</g>` +
        g(
          moon,
          px(["..MMM.", ".MM...", "MM....", "MM....", "MMM..M", ".MMMMM", "..MMM."], 17, -18, {
            M: "#F3E3A1",
          }) +
            star(-8, -13) +
            star(3, -19) +
            star(-3, -6, WHITE)
        ) +
        shadow() +
        `<g clip-path="url(#road)">${g(dash, Array.from({ length: 6 }, (_, i) => r(-10 + i * 8, 16.5, 4, 0.9, GREY)).join(""))}</g>` +
        g(
          step,
          pet(
            g(show(d, [0, 50], [94, 100]), g(blink(), at(1, 0, open()))) +
              g(show(d, [50, 94]), at(0.6, 0, happy())),
            { legs: run(0.7) }
          ) +
            g(
              anim(
                0.7,
                { "0,100": T("rotate(-8deg)"), 50: T("rotate(8deg)") },
                { origin: "14px 10px" }
              ),
              r(14.5, 10.6, 3, 0.8, LINE) + r(13, 11.4, 6, 4, WOOD) + r(15.5, 12.6, 1, 1, GOLD)
            )
        )
      );
    },
  ],
  headless: [
    "Cabeça desconectada",
    3.5,
    () => {
      const d = 3.5;
      const head = anim(
        d,
        {
          "0,10": T("translate(0,0)"),
          18: T("translate(0,-9px) rotate(-5deg)"),
          34: T("translate(3px,-8px) rotate(6deg)"),
          50: T("translate(-3px,-9px) rotate(-6deg)"),
          66: T("translate(0,-10px) rotate(0)"),
          76: T("translate(0,0)"),
          "80,100": T("translate(0,0)"),
        },
        { origin: "7.5px 8px" }
      );
      const base = anim(d, {
        "0,14": T("translateX(0)"),
        28: T("translateX(-6px)"),
        50: T("translateX(6px)"),
        "66,74": T("translateX(0)"),
        "82,100": T("translateX(0)"),
      });
      const flap = (s) =>
        anim(
          0.4,
          { "0,100": T(`rotate(${s * 20}deg)`), 50: T(`rotate(${s * -25}deg)`) },
          { origin: s > 0 ? "2px 9px" : "13px 9px" }
        );
      return (
        g(
          base,
          shadow(),
          run(0.6),
          r(2, 10, 11, 3, BODY),
          g(show(d, [12, 76]), r(3, 10, 9, 0.8, "#B9634A"))
        ) +
        g(
          head,
          anchor() +
            g(show(d, [0, 12], [76, 100]), armL() + armR()) +
            g(
              show(d, [12, 76]),
              g(flap(1), r(0, 8, 2.2, 2, BODY)) + g(flap(-1), r(12.8, 8, 2.2, 2, BODY))
            ) +
            r(2, 6, 11, 4.1, BODY) +
            g(show(d, [0, 12], [84, 100]), open()) +
            g(show(d, [12, 66]), at(0, -0.4, squint())) +
            g(show(d, [66, 84]), happy())
        ) +
        g(
          show(d, [14, 60]),
          r(6.8, 5, 0.8, 0.8, GOLD) + r(5, 4, 0.8, 0.8, GOLD) + r(9, 4, 0.8, 0.8, GOLD)
        ) +
        g(show(d, [76, 84]), star(-3, 5) + star(15, 5))
      );
    },
  ],
  subagents: [
    "Chamando os subagentes",
    10,
    () => {
      const d = 10;
      // Cada mini sai de trás do Clawd num arco, trabalha, recebe o visto e volta.
      const mini = (i, x, color) => {
        const out = 8 + i * 5,
          done = 66 + i * 4,
          back = 88 + i * 1.5,
          home = 4.35 - x;
        const hop = anim(d, {
          [`0,${out}`]: `opacity:0;transform:translate(${home}px,-3px)`,
          [out + 0.5]: `opacity:1;transform:translate(${home}px,-3px)`,
          [out + 3]: `opacity:1;transform:translate(${home / 2}px,-9px)`,
          [`${out + 6},${back}`]: "opacity:1;transform:translate(0,0)",
          [back + 2.5]: `opacity:1;transform:translate(${home / 2}px,-8px)`,
          [back + 5]: `opacity:1;transform:translate(${home}px,-3px)`,
          [`${back + 5.5},100`]: `opacity:0;transform:translate(${home}px,-3px)`,
        });
        const type = anim(
          0.6,
          { "0,100": T("translateY(0)"), 50: T("translateY(-.5px)") },
          { delay: -i * 0.17 }
        );
        return g(
          hop,
          at(
            x,
            0,
            `<g transform="translate(0 8.7) scale(.42)">${shadow()}</g>`,
            g(
              type,
              `<g transform="translate(0 8.7) scale(.42)">${pet(g(show(d, [0, done], [98, 100]), open()) + g(show(d, [done, 98]), happy()), { anchor: false })}${r(1.4, 5, 12.2, 2, color)}${r(4, 3.2, 7, 2, color)}</g>`
            ),
            g(
              show(d, [out + 7, done]),
              r(1.1, 12.4, 4.2, 2.4, LINE) +
                r(2.8, 13.2, 0.8, 0.8, color) +
                r(0.6, 14.6, 5.2, 0.6, STEEL)
            ),
            g(show(d, [done, back]), px(["....g", "g..g.", ".gg.."], 0.9, 5.6, { g: GREEN }, 0.9))
          )
        );
      };
      const wave = (side) =>
        anim(
          d,
          {
            "0,3,86,100": T("rotate(0)"),
            "7,17,27": T(`rotate(${side * 45}deg)`),
            "12,22": T(`rotate(${side * 10}deg)`),
            "34,46,58": T(`rotate(${side * 18}deg)`),
            "40,52,64": T(`rotate(${side * -8}deg)`),
            "72,80": T(`rotate(${side * 50}deg)`),
          },
          { origin: side > 0 ? "2px 10px" : "13px 10px" }
        );
      const look = anim(d, {
        "0,30,64,100": T("translateX(0)"),
        "34,42": T("translateX(-1px)"),
        "46,56": T("translateX(1px)"),
      });
      const flash = show(d, [5, 12]);
      return (
        g(flash, star(-5, 1) + star(17, 1) + star(-2.5, -3, WHITE) + star(14.5, -3, WHITE)) +
        mini(0, -7, GREEN) +
        mini(1, 15.7, BLUE) +
        mini(2, -14, GOLD) +
        mini(3, 22.7, "#A979E8") +
        shadow() +
        g(
          breathe(),
          pet(
            g(show(d, [0, 66], [97, 100]), g(look, g(blink(5), open()))) +
              g(show(d, [66, 97]), happy()),
            { l: wave(1), r: wave(-1) }
          )
        )
      );
    },
  ],
  box: [
    "Escondido na caixa",
    7,
    () => {
      const d = 7;
      const height = [
        [0, 9],
        [8, 9],
        [14, -1.6],
        [42, -1.6],
        [47, 9],
        [56, 9],
        [62, -10],
        [66, -5],
        [84, -5],
        [92, 9],
        [100, 9],
      ];
      const pop = anim(d, Object.fromEntries(height.map(([p, y]) => [p, T(`translateY(${y}px)`)])));
      // Quando o corpo some na caixa, o chapéu fica para fora, apoiado na borda; o cigarro some.
      const hat = track(d, height, (y) => T(`translateY(${Math.min(y, 2.6).toFixed(2)}px)`));
      const cig = track(d, height, (y) =>
        T(`translateY(${y.toFixed(2)}px) scale(${y < -3 ? 1 : 0.001})`)
      );
      const look = anim(d, {
        "0,18": T("translateX(0)"),
        "21,28": T("translateX(-1.5px)"),
        "31,40": T("translateX(1.5px)"),
        "43,100": T("translateX(0)"),
      });
      const wob = anim(d, {
        "0,8,16,57,66,100": T("rotate(0)"),
        11: T("rotate(-2deg)"),
        13: T("rotate(2deg)"),
        60: T("rotate(-3deg)"),
        63: T("rotate(3deg)"),
      });
      return (
        r(-3, 15, 21, 1, INK, 'opacity=".5"') +
        r(-2, 6.5, 19, 3, "#7A5230") +
        `<clipPath id="in"><rect x="-15" y="-25" width="45" height="39"/></clipPath><g clip-path="url(#in)">` +
        g(hat, anchor()) +
        g(cig, anchor("mouth-anchor")) +
        g(
          pop,
          pet(
            g(show(d, [0, 58], [90, 100]), g(look, g(blink(3.5), open()))) +
              g(show(d, [58, 90]), happy()),
            {
              l: anim(
                d,
                {
                  "0,57,90,100": T("rotate(0)"),
                  "62,72,82": T("rotate(50deg)"),
                  "67,77": T("rotate(25deg)"),
                },
                { origin: "2px 10px" }
              ),
              r: anim(
                d,
                {
                  "0,57,90,100": T("rotate(0)"),
                  "62,72,82": T("rotate(-50deg)"),
                  "67,77": T("rotate(-25deg)"),
                },
                { origin: "13px 10px" }
              ),
              anchor: false,
            }
          )
        ) +
        "</g>" +
        g(
          wob,
          r(-2, 9, 19, 6, "#C08A52") +
            r(-2, 9, 19, 0.8, "#D9A66C") +
            r(-5, 9, 3, 1.4, "#D9A66C") +
            r(17, 9, 3, 1.4, "#D9A66C") +
            r(6, 9, 3, 6, "#D9BE8C") +
            r(12, 11, 2.4, 2.4, "#8A5E35")
        ) +
        g(show(d, [60, 74]), star(-5, -3) + star(17, -4) + star(6, -8))
      );
    },
  ],
};

function render(id, frozen = null) {
  css = [];
  uid = 0;
  freeze = frozen;
  const body = scenes[id][2]();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-15 -25 45 45" width="500" height="500" shape-rendering="crispEdges"><style>${css.join("\n")}</style>${body}</svg>\n`;
}

module.exports = { render, scenes };
if (require.main === module) {
  const out = path.resolve(process.argv[2] || path.join(__dirname, "../../svg"));
  fs.mkdirSync(out, { recursive: true });
  for (const id of Object.keys(scenes))
    fs.writeFileSync(
      path.join(out, `clawd-dev-${id}.svg`),
      render(id, process.argv[3] == null ? null : Number(process.argv[3]))
    );
}
