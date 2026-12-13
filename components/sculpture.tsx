"use client";

import { useEffect, useRef, useState } from "react";

import type { PracticeAsset } from "@/features/buffer/practice.ts";
import { xStockMonogram } from "./coin.tsx";

type Context = CanvasRenderingContext2D;
type Metal = PracticeAsset["symbol"];
const { PI, sin, cos } = Math;
const TAU = PI * 2;
const WIDTH = 620;
const HEIGHT = 600;

function gradient(ctx: Context, x: number, y: number, x2: number, y2: number, colors: string[]) {
  const g = ctx.createLinearGradient(x, y, x2, y2);
  colors.forEach((color, index) => g.addColorStop(index / (colors.length - 1), color));
  return g;
}

function glow(ctx: Context, x: number, y: number, rx: number, ry: number, color: string) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(rx, ry);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  g.addColorStop(0, color);
  g.addColorStop(1, color.slice(0, 7) + "00");
  ctx.fillStyle = g;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

function paint(ctx: Context, path: Path2D, fill: string | CanvasGradient, outline?: string | CanvasGradient, width = 1) {
  ctx.fillStyle = fill;
  ctx.fill(path);
  if (outline) {
    ctx.strokeStyle = outline;
    ctx.lineWidth = width;
    ctx.stroke(path);
  }
}

// Orthographic projection of a rounded square in the XZ plane. The visible
// half of its perimeter is extruded vertically to form the polished edges.
function glass(ctx: Context, center: number, yaw: number, incline: number, layer: number) {
  const half = 181, radius = 39, inset = half - radius;
  const thickness = 25 * cos(incline);
  const c = cos(yaw), s = sin(yaw), depth = sin(incline);
  const middle = inset * (c - s);
  const extent = inset * (c + s) + radius;
  const top = new Path2D();
  const side = new Path2D();
  const bevel = new Path2D();
  const glass = new Path2D();
  const project = new DOMMatrix([c, s * depth, -s, c * depth, 0, 0]);
  glass.roundRect(-half, -half, half * 2, half * 2, radius);
  top.addPath(glass, project);
  glass.closePath();
  const polish = new Path2D();
  polish.roundRect(5 - half, 5 - half, 2 * half - 10, 2 * half - 10, radius - 4);
  bevel.addPath(polish, project);
  // Tangency at x=±extent. Use exact circular arcs for the rounded corners.
  const trace = (offset: number, bottom: boolean) => {
    const arc = (x: number, z: number, a: number, b: number) =>
      side.ellipse(c * x - s * z, offset + depth * (s * x + c * z), radius, radius * depth, 0, a, b, !bottom);
    if (!bottom) {
      arc(-inset, inset, PI, yaw + PI / 2);
      arc(inset, inset, yaw + PI / 2, yaw);
      arc(inset, -inset, yaw, 0);
    } else {
      arc(inset, -inset, 0, yaw);
      arc(inset, inset, yaw, yaw + PI / 2);
      arc(-inset, inset, yaw + PI / 2, PI);
    }
  };
  trace(0, false);
  trace(thickness, true);
  side.closePath();
  ctx.save();
  ctx.translate(310, center);
  // Refraction across the three rounded corners shifts with the viewing angle.
  const rim = ctx.createLinearGradient(-extent, 0, extent, 0);
  const centerT = (middle + extent) / (2 * extent);
  const stops: [number, string][] = [
    [0, "#006b61"], [.004, "#67d9ca"], [.012, "#edfff9"], [.024, "#16b7a8"],
    [.042, "#047365"], [.115, "#50cfba"], [.24, "#b6fff1"], [centerT - .09, "#5ad4be"],
    [centerT - .05, "#0b9e88"], [centerT - .02, "#75e6d8"], [centerT, "#edffff"],
    [centerT + .021, "#74d7c4"], [centerT + .052, "#047768"], [centerT + .12, "#07a995"],
    [.79, "#66d7c8"], [.91, "#9ceede"], [.95, "#0b9c89"], [.974, "#016c5e"],
    [.989, "#e4ffff"], [.998, "#38c3b0"], [1, "#087366"],
  ];
  stops.forEach(([t, color]) => rim.addColorStop(t, color));
  ctx.globalAlpha = .94 - .09 * layer;
  paint(ctx, side, rim, "#05746766", 1.1);
  ctx.globalAlpha = 1;
  ctx.save();
  ctx.clip(side);
  ctx.strokeStyle = "#00534783";
  ctx.lineWidth = 3;
  ctx.translate(0, thickness - 3);
  ctx.stroke(top);
  ctx.translate(0, 2);
  ctx.strokeStyle = "#ecffffdc";
  ctx.lineWidth = 1.5;
  ctx.stroke(top);
  ctx.translate(0, -thickness + 4);
  ctx.strokeStyle = "#d1fff689";
  ctx.stroke(top);
  ctx.restore();
  const sheen = gradient(ctx, -218, 18, 218, -40, layer === 2
    ? ["#a9f4e9", "#eefffc", "#7ce2cfdd", "#92e6d9ba", "#e3fffdf5", "#6fd5c3"]
    : ["#61e9d4", "#e0fffcdd", "#149a8c8a", "#23a58fd6", "#82ebdaee", "#7ce6db"]);
  paint(ctx, top, sheen, "#f7fffe", 2);
  ctx.save();
  ctx.clip(top);
  // Soft internal reflections and the occlusion from the layer overhead.
  if (layer < 2) glow(ctx, 0, -10, 261, 121, "#005848e6");
  glow(ctx, -122, -1, 115, 70, "#faffffdd");
  glow(ctx, 122, 14, 75, 73, "#ffffff89");
  glow(ctx, middle, 70, 106, 58, "#31cbb888");
  ctx.lineWidth = 1;
  ctx.strokeStyle = "#03796757";
  ctx.stroke(bevel);
  ctx.translate(0, -1);
  ctx.strokeStyle = "#ffffffc9";
  ctx.stroke(bevel);
  if (layer === 2) {
    ctx.scale(1, depth);
    for (const r of [116, 123, 151]) {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, TAU);
      ctx.strokeStyle = "#eeffffc4";
      ctx.lineWidth = r === 123 ? 2 : 1;
      ctx.stroke();
    }
  }
  ctx.restore();
  ctx.restore();
}

const bars = "M-71 -33 L-47 -57 H71 L47 -33 Z M-71 -12 H47 L71 12 H-47 Z M-71 57 L-47 33 H71 L47 57 Z";
const bitcoin = "M-45 -50 H-25 V-69 H-14 V-50 H-4 V-69 H7 V-49 Q39 -49 39 -25 Q39 -10 25 -5 Q46 -1 46 21 Q46 49 7 51 V70 H-4 V52 H-14 V70 H-25 V52 H-45 V36 H-35 Q-30 36 -30 31 V-30 Q-30 -35 -35 -35 H-45 Z M-8 -34 V-9 Q16 -8 16 -22 Q16 -35 -8 -34 Z M-8 6 V35 Q21 36 21 20 Q21 5 -8 6 Z";
const silver = ["#718783", "#f9ffff", "#b4d0cf", "#315559", "#5d797d", "#f8fffe", "#5e8e8d", "#1b3e45", "#f1fffd", "#557279"];
const gold = ["#974313", "#ffffda", "#ffe281", "#af5412", "#ffb132", "#ffffc5", "#ec9726", "#884415", "#ffffca", "#ae530d"];

// A cylinder with a milled rim, raised lettering and a slowly moving studio
// reflection. Columns of the matrix are the projected radial and normal axes.
function coin(ctx: Context, metal: Metal, yaw: number, pitch: number, roll: number, light: number) {
  const btc = metal === "BTC";
  const stock = metal === "TSLA";
  const finish = btc ? gold : silver;
  const c = cos(yaw), s = sin(yaw), lift = sin(pitch);
  const front = new DOMMatrix([c, 0, s * lift, cos(pitch), 0, 0]);
  const dx = -s * cos(pitch) * 26, dy = lift * 26;
  ctx.save();
  ctx.rotate(roll);
  const ring = new Path2D();
  ring.arc(0, 0, 132, 0, TAU);
  const disk = new Path2D();
  disk.addPath(ring, front);
  const plate = gradient(ctx, -130, 110, 103, -99, finish);
  ctx.translate(dx / 2, dy / 2);
  paint(ctx, disk, plate, btc ? "#884415" : "#214242", 1);
  for (let i = 0; i < 14; i++) {
    ctx.translate(-dx / 14, -dy / 14);
    paint(ctx, disk, plate);
  }
  ctx.beginPath();
  for (let i = 0; i < 188; i++) {
    const t = i / 188 * TAU;
    const x = (c * cos(t) + s * lift * sin(t)) * 132;
    const y = cos(pitch) * sin(t) * 132;
    ctx.moveTo(x + dx * .1, y + dy * .1);
    ctx.lineTo(x + dx * .88, y + dy * .88);
  }
  ctx.strokeStyle = btc ? "#582503a1" : "#092729c9";
  ctx.lineWidth = 1.7;
  ctx.stroke();
  ctx.transform(c, 0, s * lift, cos(pitch), 0, 0);
  const disc = (radius: number, fill: CanvasGradient | string) => {
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, TAU);
    ctx.fillStyle = fill;
    ctx.fill();
  };
  const shift = light * 70;
  disc(132.5, gradient(ctx, -88, -110, 94, 99, finish));
  disc(130.5, gradient(ctx, shift - 93, 85, 112 + shift, -92, finish));
  disc(126, btc ? "#723808" : "#163336");
  disc(124, gradient(ctx, -22, -132, 85, 115, finish));
  disc(121, gradient(ctx, shift - 112, -83, shift + 97, 106, btc
    ? ["#ffdb72", "#ffb422", "#d27207", "#ec8b0d", "#ffcc4f"]
    : stock ? ["#e76971", "#bf223c", "#870d29", "#ab1935", "#eb5c6d"]
    : ["#456569", "#263b40", "#0e1c22", "#08151b", "#253e40"]));
  ctx.fillStyle = btc ? "#ffedb5aa" : stock ? "#ffecebc9" : "#98bab9a8";
  const inset = new Path2D();
  inset.arc(0, 0, 107, 0, TAU);
  ctx.strokeStyle = ctx.fillStyle;
  ctx.lineWidth = .8;
  ctx.stroke(inset);
  for (let i = 0; i < 120; i++) {
    ctx.rotate(TAU / 120);
    ctx.fillRect(-.6, -116, 1.2, i % 5 === 0 ? 6 : 3);
  }
  const emblem = new Path2D(btc ? bitcoin : stock ? xStockMonogram : bars);
  ctx.lineJoin = "round";
  ctx.translate(dx * .18, dy * .18);
  paint(ctx, emblem, btc ? "#803806" : "#071317", btc ? "#8c390c" : "#15282b", 2.5);
  ctx.translate(-dx * .09, -dy * .09);
  paint(ctx, emblem, gradient(ctx, -73, 0, 73, 4, btc ? gold : ["#7f96a6","#b6d9ff","#61767c","#78bcae"]));
  ctx.translate(-dx * .09, -dy * .09);
  paint(ctx, emblem, gradient(ctx, -48, 73, 55, -65, btc
    ? ["#fffed9", "#ffc767", "#ffffef", "#fff6ab"]
    : stock ? ["#f0cccc", "#fff5f2", "#ffffff", "#d9bfc2", "#ffffff"]
    : ["#9951ff", "#ac70ff", "#8facff", "#42f5cf", "#24ff9e"]), "#ffffffa8", 1.1);
  ctx.restore();
}

function draw(ctx: Context, metal: Metal, time: number, x: number, y: number, compression: number, spin: number) {
  ctx.clearRect(0, 0, WIDTH, HEIGHT);
  const breath = sin(time * 1.3);
  const pitch = .44 + y * .055;
  const height = 56 + breath * 2 - compression * 10;
  glow(ctx, 310, 478, 296, 121, "#339a8563");
  glow(ctx, 308, 483, 218, 78, "#0a5f5092");
  for (let i = 0; i < 3; i++) {
    glass(ctx, 440 - height * i, .75 + x * .19 + sin(time * .55 + i * .91) * .07 + i * .026, pitch, i);
  }
  const offset = 21 * x;
  glow(ctx, 310 + offset * .63, 444 - height * 2, 152, 42, "#00483e6e");
  glow(ctx, 310 + offset, 440 - height * 2, 97, 25, "#01191b80");
  ctx.save();
  ctx.translate(310 + offset, 440 - height * 2 - 160 + 9 * breath - y * 11);
  coin(ctx, metal, -.55 + x * .31 + .09 * cos(time * .81) + spin,
    .26 + y * .11 + breath * .045, -.22 + x * .1 + .05 * sin(time * .74), sin(time * .86) + x);
  ctx.restore();
}

export function Sculpture({ symbol, move }: { symbol: Metal; move: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [paused, setPaused] = useState(false);
  const latest = useRef({ symbol, move, paused });
  useEffect(() => { latest.current = { symbol, move, paused }; }, [symbol, move, paused]);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!ctx || !el) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let active = true, frame = 0, previous = 0, elapsed = 0;
    let targetX = 0, targetY = 0, x = 0, y = 0, squeeze = 0;
    let current = latest.current.symbol, turning = false, spin = 0;
    const render = (now: number) => {
      frame = 0;
      if (document.hidden || !active) return;
      const dt = previous ? Math.min((now - previous) / 1000, .05) : 0;
      previous = now;
      const still = reduced.matches || latest.current.paused;
      const damping = still ? 1 : 1 - Math.exp(-dt * 6);
      const { move, symbol } = latest.current;
      x += (targetX - x) * damping;
      y += (targetY - y) * damping;
      squeeze += ((100 - move) / 200 - squeeze) * damping;
      if (still) {
        current = symbol;
        spin = 0;
        turning = false;
      } else {
        elapsed += dt;
        if (symbol !== current && !turning) turning = true;
        if (turning) {
          spin -= dt * 5;
          // Show the opposite face as the coin passes edge-on.
          if (spin - .55 + x * .31 + .09 * cos(elapsed * .81) < -PI / 2) {
            spin += PI;
            current = symbol;
            turning = false;
          }
        } else {
          spin *= Math.exp(-dt * 7);
        }
      }
      draw(ctx, current, elapsed, x, y, squeeze, spin);
      if (!still) frame = requestAnimationFrame(render);
    };
    const refresh = () => {
      if (!frame) frame = requestAnimationFrame(render);
    };
    const size = new ResizeObserver(() => {
      const scale = Math.min(2, el.clientWidth * devicePixelRatio / WIDTH);
      el.width = Math.round(WIDTH * scale);
      el.height = Math.round(HEIGHT * scale);
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      // Resizing clears the bitmap. Restore it before paint, even when paused.
      draw(ctx, current, elapsed, x, y, squeeze, spin);
    });
    const visibility = new IntersectionObserver(([entry]) => { active = entry.isIntersecting; refresh(); });
    size.observe(el);
    visibility.observe(el);
    const aim = (e: PointerEvent) => {
      if (reduced.matches || latest.current.paused) return;
      const box = el.getBoundingClientRect();
      targetX = (e.clientX - box.left) / box.width * 2 - 1;
      targetY = (e.clientY - box.top) / box.height * 2 - 1;
    };
    const reset = () => { targetX = targetY = 0; };
    el.addEventListener("pointermove", aim);
    el.addEventListener("pointerleave", reset);
    el.addEventListener("pointercancel", reset);
    el.addEventListener("redraw", refresh);
    reduced.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => {
      cancelAnimationFrame(frame);
      visibility.disconnect();
      size.disconnect();
      el.removeEventListener("pointermove", aim);
      el.removeEventListener("pointerleave", reset);
      el.removeEventListener("pointercancel", reset);
      el.removeEventListener("redraw", refresh);
      reduced.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  useEffect(() => { canvas.current?.dispatchEvent(new Event("redraw")); }, [symbol, move, paused]);
  return <div className="sculpture">
    <canvas ref={canvas} width={WIDTH} height={HEIGHT} aria-hidden="true" />
    <button className="motion" type="button" onClick={() => setPaused(v => !v)} aria-label={paused ? "Play animation" : "Pause animation"}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d={paused ? "M4 2L14 8L4 14Z" : "M4 3H7V13H4Z M9 3H12V13H9Z"}/>
      </svg>
    </button>
  </div>;
}
