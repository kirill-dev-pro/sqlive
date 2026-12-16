// What the bots draw: pictures made of a few objects each, every object a few strokes of SVG path data.
// Coordinates are board units from the middle, y down. A picture is drawn SCALE times as big as written
// here, and each thing moved by its `dy` after that: the ground down, the sky up, to fill the square.

import type { ColorName } from "./public/world.ts";

export interface Stroke {
  color: ColorName;
  width: number;
  /** SVG path data; each M starts a stroke of its own. */
  d: string;
  /** How far the stroke moves down once scaled, in board units. */
  dy?: number;
}
/** One thing in a picture, drawn by one bot from start to end. */
export type Thing = Stroke[];
export interface Scene {
  name: string;
  things: Thing[];
}

/** How much bigger than written a picture is drawn. */
export const SCALE = 1.15;
const lift = (dy: number, ...things: Thing[]): Thing[] => things.map((t) => t.map((st) => ({ ...st, dy: (st.dy ?? 0) + dy })));

const r1 = (n: number) => Math.round(n * 10) / 10;
const s = (color: ColorName, width: number, d: string): Stroke => ({ color, width, d });

const circle = (cx: number, cy: number, r: number) => `M ${cx + r} ${cy} A ${r} ${r} 0 1 1 ${cx - r} ${cy} A ${r} ${r} 0 1 1 ${cx + r} ${cy}`;
const ellipse = (cx: number, cy: number, rx: number, ry: number) =>
  `M ${cx + rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx - rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx + rx} ${cy}`;
/** Short lines around a centre, from radius a to b. */
const rays = (cx: number, cy: number, a: number, b: number, n: number, phase = 0) =>
  Array.from({ length: n }, (_, i) => {
    const t = phase + (i * 2 * Math.PI) / n;
    return `M ${r1(cx + a * Math.cos(t))} ${r1(cy + a * Math.sin(t))} L ${r1(cx + b * Math.cos(t))} ${r1(cy + b * Math.sin(t))}`;
  }).join(" ");
/** A five-pointed star, closed. */
const star = (cx: number, cy: number, r: number) =>
  Array.from({ length: 10 }, (_, i) => {
    const t = -Math.PI / 2 + (i * Math.PI) / 5;
    const k = i % 2 ? r * 0.42 : r;
    return `${i ? "L" : "M"} ${r1(cx + k * Math.cos(t))} ${r1(cy + k * Math.sin(t))}`;
  }).join(" ") + " Z";
/** Waves along y from x0 to x1, each `w` wide. */
const waves = (x0: number, x1: number, y: number, w: number, h: number) =>
  `M ${x0} ${y} ` + Array.from({ length: Math.round((x1 - x0) / w) }, (_, i) => (i ? `t ${w} 0` : `q ${w / 2} ${-h} ${w} 0`)).join(" ");

const sun = (cx: number, cy: number, r: number): Thing => [s("orange", 8, circle(cx, cy, r)), s("orange", 3, rays(cx, cy, r + 10, r + 24, 8, Math.PI / 8))];
const cloud = (x: number, y: number, k = 1): Thing => [
  s("blue", 3, `M ${x} ${y} a ${20 * k} ${20 * k} 0 0 1 ${10 * k} ${-36 * k} a ${30 * k} ${30 * k} 0 0 1 ${55 * k} ${-10 * k} a ${22 * k} ${22 * k} 0 0 1 ${35 * k} ${28 * k} a ${16 * k} ${16 * k} 0 0 1 ${-5 * k} ${18 * k} Z`),
];
const birds = (x: number, y: number): Thing => [
  s("ink", 3, `M ${x} ${y} q 10 -12 20 0 q 10 -12 20 0`),
  s("ink", 3, `M ${x + 45} ${y - 22} q 8 -10 16 0 q 8 -10 16 0`),
];
const flower = (x: number, y: number, ground: number, petals: ColorName): Thing => [
  s("green", 8, `M ${x} ${ground} C ${x - 6} ${(ground + y) / 2} ${x + 6} ${(ground + y) / 2} ${x} ${y + 14}`),
  s("green", 3, `M ${x} ${ground - 30} q 22 -22 40 -8 q -18 18 -40 8`),
  ...Array.from({ length: 5 }, (_, i) => {
    const t = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
    return s(petals, 3, circle(r1(x + 17 * Math.cos(t)), r1(y + 17 * Math.sin(t)), 11));
  }),
  s("orange", 8, circle(x, y, 4)),
];
const pine = (x: number, ground: number, h: number): Thing => [
  s("green", 8, `M ${x} ${ground - h} L ${x - h * 0.32} ${ground - h * 0.45} L ${x - h * 0.15} ${ground - h * 0.48} L ${x - h * 0.38} ${ground - 14} L ${x + h * 0.38} ${ground - 14} L ${x + h * 0.15} ${ground - h * 0.48} L ${x + h * 0.32} ${ground - h * 0.45} Z`),
  s("ink", 8, `M ${x} ${ground - 14} V ${ground}`),
];

export const SCENES: Scene[] = [
  {
    name: "village",
    things: [
      ...lift(60, [s("green", 8, "M -330 150 Q -165 128 0 150 T 330 150")]),
      ...lift(60, [
        s("ink", 8, "M -230 148 V 30 H -80 V 148"),
        s("red", 8, "M -250 40 L -155 -50 L -60 40"),
        s("orange", 8, "M -175 148 V 92 H -140 V 148"),
        s("blue", 3, "M -122 62 h 28 v 28 h -28 Z M -108 62 v 28 M -122 76 h 28"),
      ]),
      ...lift(60, [
        s("ink", 8, "M 130 150 V 62"),
        s("green", 8, "M 85 62 a 30 30 0 0 1 12 -46 a 36 36 0 0 1 66 0 a 30 30 0 0 1 12 46 a 24 24 0 0 1 -45 6 a 24 24 0 0 1 -45 -6 Z"),
        s("red", 8, `${circle(110, 20, 4)} ${circle(150, 35, 4)} ${circle(122, 48, 4)}`),
      ]),
      ...lift(-70, sun(245, -150, 32)),
      ...lift(-60, cloud(-60, -120)),
      ...lift(-60, birds(20, -60)),
    ],
  },
  {
    name: "sea",
    things: [
      ...lift(70, [s("blue", 8, waves(-330, 330, 120, 55, 16)), s("blue", 3, waves(-300, 300, 165, 50, 12))]),
      ...lift(70, [
        s("ink", 8, "M -200 98 L -175 128 H -50 L -25 98 Z"),
        s("ink", 3, "M -112 98 V -50"),
        s("red", 8, "M -105 -42 Q -45 20 -100 88 L -30 88 Q -50 20 -105 -42"),
        s("orange", 3, "M -112 -50 l 24 9 l -24 9"),
      ]),
      ...lift(70, [
        s("orange", 8, "M 150 112 Q 230 64 310 112"),
        s("ink", 8, "M 232 88 Q 224 40 242 -4"),
        s("green", 8, "M 242 -4 q -38 -14 -66 10 M 242 -4 q 40 -18 68 8 M 242 -4 q -12 -36 -46 -42 M 242 -4 q 18 -38 52 -34"),
      ]),
      ...lift(-80, sun(40, -150, 30)),
      ...lift(-80, birds(-260, -150)),
      ...lift(70, [s("orange", 3, "M 60 178 q 30 -22 60 0 q -30 22 -60 0 Z M 120 178 l 16 -12 v 24 Z"), s("ink", 3, circle(76, 175, 2))]),
    ],
  },
  {
    name: "space",
    things: [
      ...lift(-60, [s("purple", 8, circle(-190, -40, 58)), s("orange", 3, ellipse(-190, -40, 100, 22))]),
      ...lift(40, [
        s("ink", 8, "M 150 -150 C 190 -110 190 -20 178 30 H 122 C 110 -20 110 -110 150 -150 Z"),
        s("blue", 8, circle(150, -70, 16)),
        s("red", 8, "M 124 0 L 96 52 L 126 36 M 176 0 L 204 52 L 174 36"),
        s("orange", 8, "M 130 36 Q 150 120 170 36"),
        s("red", 3, "M 140 40 Q 150 84 160 40"),
      ]),
      ...lift(-60, [s("blue", 8, "M 300 -190 A 46 46 0 1 0 300 -100 A 36 36 0 1 1 300 -190 Z")]),
      ...lift(0, [s("orange", 3, star(-40, -170, 16)), s("orange", 3, star(30, 120, 12)), s("orange", 3, star(-280, 150, 14)), s("orange", 3, star(290, 40, 10))]),
      ...lift(80, [s("green", 3, "M -300 170 L -150 100 M -300 150 L -160 92"), s("green", 8, circle(-140, 94, 10))]),
      ...lift(0, [s("purple", 3, `${circle(-60, 60, 3)} ${circle(60, -10, 3)} ${circle(240, 170, 3)} ${circle(-300, -180, 3)} ${circle(0, 200, 3)}`)]),
    ],
  },
  {
    name: "garden",
    things: [
      ...lift(50, [s("green", 3, "M -330 170 " + Array.from({ length: 66 }, (_, i) => `l 10 ${i % 2 ? 22 : -22}`).join(" "))]),
      ...lift(50, flower(-200, 10, 170, "red")),
      ...lift(50, flower(-40, -30, 170, "purple")),
      ...lift(50, flower(120, 30, 170, "blue")),
      ...lift(-80, [
        s("purple", 3, "M 250 -100 c -40 -50 -70 -10 -40 15 c -30 25 0 55 40 0 c 40 55 70 25 40 0 c 30 -25 0 -65 -40 -15"),
        s("ink", 8, "M 250 -120 V -70"),
        s("ink", 3, "M 250 -120 q -8 -16 -18 -18 M 250 -120 q 8 -16 18 -18"),
      ]),
      ...lift(-80, sun(-250, -160, 28)),
    ],
  },
  {
    name: "cat",
    things: [
      ...lift(20, [
        s("ink", 8, circle(-40, -40, 72)),
        s("ink", 8, "M -100 -78 L -92 -150 L -50 -110 M 20 -78 L 12 -150 L -30 -110"),
      ]),
      ...lift(20, [
        s("green", 8, `${circle(-68, -52, 10)} ${circle(-12, -52, 10)}`),
        s("red", 8, "M -48 -24 h 16 l -8 9 Z"),
        s("ink", 3, "M -40 -15 q -10 14 -22 4 M -40 -15 q 10 14 22 4"),
        s("ink", 3, "M -80 -20 h -60 M -80 -8 l -58 12 M 0 -20 h 60 M 0 -8 l 58 12"),
      ]),
      ...lift(20, [s("ink", 8, "M -98 2 C -150 100 -120 180 -40 180 C 40 180 70 100 18 2"), s("ink", 8, "M 40 160 C 120 170 140 100 100 60")]),
      ...lift(20, [s("red", 8, circle(210, 140, 36)), s("red", 3, "M 182 120 Q 210 150 240 118 M 180 150 Q 214 160 236 160 M 200 106 Q 196 140 214 174"), s("red", 3, "M 176 160 C 140 200 90 196 60 178")]),
      ...lift(-60, [s("orange", 3, `${star(160, -150, 14)} ${star(250, -90, 10)}`)]),
    ],
  },
  {
    name: "mountains",
    things: [
      ...lift(50, [s("ink", 8, "M -330 150 L -205 -60 L -125 40 L -20 -130 L 110 90 L 190 -10 L 330 150")]),
      ...lift(50, [s("blue", 3, "M -232 -14 L -205 -36 L -182 -18 M -52 -78 L -20 -106 L 8 -82 L -6 -86")]),
      ...lift(50, [s("blue", 8, "M -170 186 Q 0 214 170 186"), s("blue", 3, "M -110 196 h 50 M 20 200 h 60")]),
      ...lift(50, pine(250, 205, 90)),
      ...lift(50, pine(296, 210, 60)),
      ...lift(-60, sun(150, -160, 30)),
      ...lift(-60, birds(-260, -170)),
    ],
  },
  {
    name: "rainbow",
    things: [
      ...lift(60, [
        s("red", 8, "M -210 130 A 210 210 0 0 1 210 130"),
        s("orange", 8, "M -195 130 A 195 195 0 0 1 195 130"),
        s("green", 8, "M -180 130 A 180 180 0 0 1 180 130"),
        s("blue", 8, "M -165 130 A 165 165 0 0 1 165 130"),
        s("purple", 8, "M -150 130 A 150 150 0 0 1 150 130"),
      ]),
      ...lift(60, cloud(-270, 160, 1.1)),
      ...lift(60, cloud(160, 160, 1.1)),
      ...lift(-70, sun(250, -160, 28)),
      ...lift(60, [s("red", 8, "M 0 110 C -40 80 -60 40 -30 20 C -12 8 0 20 0 30 C 0 20 12 8 30 20 C 60 40 40 80 0 110 Z")]),
      ...lift(-60, [...cloud(-320, -150, 0.8), s("blue", 3, "M -292 -128 l -6 16 M -266 -120 l -6 16 M -240 -128 l -6 16 M -280 -96 l -6 16 M -254 -90 l -6 16")]),
    ],
  },
];

/** Small things a bot draws next to a person who has just started to draw: each about the origin, within ±70. */
export const DOODLES: Thing[] = [
  sun(0, 0, 30),
  flower(0, -30, 62, "red"),
  flower(0, -30, 62, "purple"),
  [s("red", 8, "M 0 45 C -40 15 -60 -25 -30 -45 C -12 -57 0 -45 0 -35 C 0 -45 12 -57 30 -45 C 60 -25 40 15 0 45 Z")],
  [s("orange", 8, star(0, 0, 50))],
  [
    s("purple", 3, "M 0 0 c -40 -50 -70 -10 -40 15 c -30 25 0 55 40 0 c 40 55 70 25 40 0 c 30 -25 0 -65 -40 -15"),
    s("ink", 8, "M 0 -20 V 30"),
    s("ink", 3, "M 0 -20 q -8 -16 -18 -18 M 0 -20 q 8 -16 18 -18"),
  ],
  [s("blue", 8, "M -50 0 q 40 -40 80 0 q -40 40 -80 0 Z M 30 0 l 24 -18 v 36 Z"), s("ink", 3, circle(-28, -4, 3))],
  [...cloud(-50, -10), s("blue", 3, "M -32 6 l -6 16 M -6 10 l -6 16 M 20 6 l -6 16")],
  pine(0, 60, 120),
  [s("orange", 8, circle(0, 0, 45)), s("ink", 8, `${circle(-15, -12, 3)} ${circle(15, -12, 3)}`), s("ink", 3, "M -22 10 Q 0 32 22 10")],
  [
    s("ink", 8, `${circle(0, 0, 40)}`),
    s("ink", 8, "M -34 -22 L -30 -62 L -8 -38 M 34 -22 L 30 -62 L 8 -38"),
    s("green", 6, `${circle(-15, -6, 6)} ${circle(15, -6, 6)}`),
    s("red", 6, "M -6 10 h 12 l -6 7 Z"),
    s("ink", 3, "M -20 14 h -34 M -20 22 l -32 8 M 20 14 h 34 M 20 22 l 32 8"),
  ],
];
