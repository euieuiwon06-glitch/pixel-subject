import { Field } from './field';
import type { Params } from './params';
import { Particles } from './particles';

// SEN0626 손동작 번호 (DFRobot_GestureFaceDetection 공식 라이브러리 getGestureType() 기준)
//   1 LIKE 👍 파랑 · 2 OK 👌 초록 · 3 STOP 🤚 빨강 · 4 YES ✌ 노랑 · 5 SIX 🤙 보라 · 0 = 미감지
export type GestureId = 0 | 1 | 2 | 3 | 4 | 5;

export const GESTURES: Record<Exclude<GestureId, 0>, { name: string; label: string; led: string }> = {
  1: { name: 'LIKE', label: '엄지 척', led: 'blue' },
  2: { name: 'OK', label: 'OK', led: 'green' },
  3: { name: 'STOP', label: '손바닥', led: 'red' },
  4: { name: 'YES', label: '브이', led: 'yellow' },
  5: { name: 'SIX', label: '전화', led: 'purple' },
};

export const isGesture = (n: number): n is GestureId => Number.isInteger(n) && n >= 0 && n <= 5;

// ── 손 그림 ─────────────────────────────────────────────────────────────
// 손을 단위 좌표(x: 왼쪽 -1 → 오른쪽 1, y: 위 -1 → 아래 1)에서 캡슐·둥근 사각형·고리로 조립하고
// 화면 셀 그리드에 그대로 찍는다. 결과는 셀 하나 = 픽셀 하나인 픽셀아트 실루엣.
// sep 가 켜진 부품끼리 맞닿는 곳에는 어두운 선을 넣어 손가락을 구분한다.

// detail: 부품 안쪽 밝기 배율(마디 주름 등). 1이면 그대로.
type Part = { sd: (x: number, y: number) => number; tone: number; z: number; sep: boolean; detail?: (x: number, y: number) => number };

const SKIN = 0.86, THUMB = 0.9, PALM = 0.74, CURL = 0.62, WRIST = 0.52, LINE = 0.2, CREASE = 0.5, NAIL = 1;

// 손 레이어 픽셀 크기 = 인물 픽셀 크기 × 이 값. 작을수록 촘촘하고 디테일이 산다.
export const HAND_PIXEL_SCALE = 0.5;

/** 캡슐(a=손가락 뿌리 → b=끝). joints = 마디 주름 위치(뿌리 0 → 끝 1). */
function cap(ax: number, ay: number, bx: number, by: number, r: number, tone = SKIN, z = 2, sep = true, joints: number[] = []): Part {
  const bax = bx - ax, bay = by - ay, bb = bax * bax + bay * bay, len = Math.sqrt(bb);
  const hOf = (x: number, y: number) => Math.max(0, Math.min(1, ((x - ax) * bax + (y - ay) * bay) / bb));
  return {
    tone, z, sep,
    sd: (x, y) => {
      const h = hOf(x, y);
      return Math.hypot(x - ax - bax * h, y - ay - bay * h) - r;
    },
    detail: joints.length
      ? (x, y) => {
          const h = hOf(x, y);
          for (const j of joints) if (Math.abs(h - j) * len < 0.02) return 0.72;
          return 1;
        }
      : undefined,
  };
}

const FINGER = [0.4, 0.68];   // 펼친 손가락 마디 주름
const finger = (ax: number, ay: number, bx: number, by: number, r: number) => cap(ax, ay, bx, by, r, SKIN, 2, true, FINGER);
/** 손바닥 손금·손톱 같은 그림 요소: 실루엣 안쪽에만 둔다. */
const mark = (ax: number, ay: number, bx: number, by: number, w: number, tone = CREASE, z = 1.5) => cap(ax, ay, bx, by, w, tone, z, false);
const palmLines = () => [
  mark(-0.02, 0.16, 0.36, 0.1, 0.016),            // 감정선
  mark(-0.34, 0.2, 0.1, 0.26, 0.016),             // 두뇌선
  mark(-0.2, 0.06, -0.24, 0.34, 0.016), mark(-0.24, 0.34, -0.14, 0.6, 0.016), // 생명선
];

function box(cx: number, cy: number, hw: number, hh: number, r: number, tone: number, z: number, sep = false): Part {
  return {
    tone, z, sep,
    sd: (x, y) => {
      const qx = Math.abs(x - cx) - (hw - r), qy = Math.abs(y - cy) - (hh - r);
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
    },
  };
}

function ring(cx: number, cy: number, R: number, t: number, tone = SKIN, z = 2): Part {
  return { tone, z, sep: true, sd: (x, y) => Math.abs(Math.hypot(x - cx, y - cy) - R) - t };
}

const palm = () => box(0, 0.32, 0.4, 0.37, 0.16, PALM, 1);
const wrist = (x = 0.02) => box(x, 0.88, 0.28, 0.24, 0.06, WRIST, 0);

const SHAPES: Record<Exclude<GestureId, 0>, () => Part[]> = {
  // 1 LIKE 👍 — 옆으로 쥔 주먹(접힌 손가락 4개가 가로 줄) + 위로 세운 엄지
  1: () => [
    wrist(0.12),
    box(0.12, 0.22, 0.4, 0.42, 0.16, PALM, 1),
    cap(-0.08, -0.1, 0.44, -0.1, 0.105),
    cap(-0.08, 0.11, 0.45, 0.11, 0.105),
    cap(-0.06, 0.32, 0.44, 0.32, 0.1),
    cap(-0.02, 0.52, 0.4, 0.52, 0.095),
    cap(-0.25, 0.16, -0.22, -0.84, 0.16, THUMB, 3, true, [0.5]),
    box(-0.205, -0.78, 0.085, 0.1, 0.06, NAIL, 4),    // 엄지 손톱
    mark(-0.29, -0.68, -0.13, -0.68, 0.014, CREASE, 4.5),
  ],
  // 2 OK 👌 — 엄지·검지 고리 + 나머지 세 손가락 펼침
  2: () => [
    wrist(), palm(),
    ...palmLines(),
    ring(-0.42, -0.24, 0.25, 0.095),
    cap(-0.3, 0.5, -0.5, 0.04, 0.12, THUMB, 3),
    finger(-0.05, 0.0, -0.04, -0.92, 0.1),
    finger(0.15, 0.02, 0.24, -0.82, 0.095),
    finger(0.33, 0.1, 0.5, -0.58, 0.085),
  ],
  // 3 STOP 🤚 — 다섯 손가락을 모두 펼친 손바닥
  3: () => [
    wrist(), palm(),
    ...palmLines(),
    finger(-0.27, 0.0, -0.44, -0.78, 0.1),
    finger(-0.06, -0.02, -0.08, -0.94, 0.1),
    finger(0.14, 0.0, 0.23, -0.86, 0.095),
    finger(0.32, 0.08, 0.52, -0.6, 0.085),
    cap(-0.3, 0.46, -0.82, 0.0, 0.115, THUMB, 2, true, [0.62]),
  ],
  // 4 YES ✌ — 검지·중지 V, 약지·새끼는 접고 엄지가 그 위를 누름
  4: () => [
    wrist(), palm(),
    finger(-0.24, 0.0, -0.52, -0.86, 0.1),
    finger(-0.03, -0.02, 0.14, -0.92, 0.1),
    box(0.16, 0.05, 0.11, 0.14, 0.08, CURL, 2, true),
    box(0.35, 0.11, 0.095, 0.12, 0.07, CURL, 2, true),
    cap(-0.36, 0.5, 0.16, 0.26, 0.105, THUMB, 3),
  ],
  // 5 SIX 🤙 — 엄지와 새끼만 펴고 가운데 세 손가락은 접음
  5: () => [
    wrist(), palm(),
    box(-0.25, 0.02, 0.11, 0.14, 0.08, CURL, 2, true),
    box(-0.03, 0.0, 0.11, 0.15, 0.08, CURL, 2, true),
    box(0.17, 0.02, 0.1, 0.14, 0.08, CURL, 2, true),
    finger(0.32, 0.12, 0.58, -0.5, 0.095),
    cap(-0.26, 0.34, -0.9, 0.06, 0.125, THUMB, 2, true, [0.62]),
  ],
};

export type HandRaster = { on: Uint8Array; lum: Float32Array };

/** 손 그림을 cols×rows 셀 그리드 한가운데에 크게 찍는다. */
export function rasterizeHand(id: Exclude<GestureId, 0>, cols: number, rows: number): HandRaster {
  const parts = SHAPES[id]();
  const n = cols * rows;
  const owner = new Int8Array(n).fill(-1);
  const on = new Uint8Array(n), lum = new Float32Array(n);
  // 1 단위 = 몇 셀인지. 손 전체가 세로 약 2 단위(화면 높이의 66%), 가로는 화면 폭을 넘지 않게
  const scale = Math.max(4, Math.min(rows * 0.33, cols * 0.36));
  const ccx = cols / 2, ccy = rows * 0.47;
  for (let y = 0; y < rows; y++) {
    const uy = (y + 0.5 - ccy) / scale;
    if (uy < -1.2 || uy > 1.2) continue;
    for (let x = 0; x < cols; x++) {
      const ux = (x + 0.5 - ccx) / scale;
      if (ux < -1.2 || ux > 1.2) continue;
      let best = -1;
      for (let k = 0; k < parts.length; k++) {
        if (parts[k].sd(ux, uy) > 0) continue;
        if (best < 0 || parts[k].z >= parts[best].z) best = k;
      }
      if (best < 0) continue;
      const i = y * cols + x;
      owner[i] = best;
      on[i] = 1;
      const P = parts[best];
      lum[i] = P.tone * (P.detail ? P.detail(ux, uy) : 1) * (1.04 - 0.08 * (uy + 1) * 0.5); // 위쪽이 조금 밝게
    }
  }
  // 부품 경계선(손가락 구분)과 바깥 테두리 음영
  const out = lum.slice();
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const i = y * cols + x, a = owner[i];
    if (a < 0) continue;
    const A = parts[a];
    let line = false, rim = false;
    const nb = [x > 0 ? i - 1 : -1, x < cols - 1 ? i + 1 : -1, y > 0 ? i - cols : -1, y < rows - 1 ? i + cols : -1];
    for (const j of nb) {
      const b = j < 0 ? -1 : owner[j];
      if (b < 0) { rim = true; continue; }
      if (b === a) continue;
      const B = parts[b];
      if (A.sep && B.sep && (A.z > B.z || (A.z === B.z && a > b))) line = true;
    }
    if (line) out[i] = LINE;
    else if (rim) out[i] = lum[i] * 0.9;
  }
  return { on, lum: out };
}

// ── 손 픽셀 레이어 ─────────────────────────────────────────────────────
// 인물과 같은 셀 그리드·회색 단계·파티클 물리를 쓰는 두 번째 레이어.
export class HandLayer {
  readonly field = new Field();
  readonly particles = new Particles();
  id: GestureId = 0;
  private raster: HandRaster | null = null;
  private lastAssign = -1e9;

  constructor() {
    this.particles.birthSpread = 2.6; // 흩어진 픽셀들이 모인다 (셀 단위라 작은 픽셀에선 조금 키움)
  }

  get cap() { return this.particles.cap; }

  layout(W: number, H: number, cs: number, p: Params, rm: number) {
    // 손은 인물보다 작은 픽셀로 촘촘하게 그린다
    this.field.layout(W, H, Math.max(3, Math.round(cs * HAND_PIXEL_SCALE)), 1, 1);
    this.particles.reset(this.field, p, rm);
    this.raster = this.id ? rasterizeHand(this.id, this.field.cols, this.field.rows) : null;
    this.paint(p);
    this.lastAssign = -1e9;
  }

  /** 디바운스를 통과한 손동작. 같은 번호가 다시 와도 아무 일도 하지 않는다. */
  set(id: GestureId, p: Params, rm: number) {
    if (id === this.id) return;
    const prev = this.id;
    this.id = id;
    const f = this.field;
    if (!id) {
      this.particles.disperse(f.cx, f.cy, f.cs, p, rm);
      this.raster = null;
      this.paint(p);
      return;
    }
    this.raster = rasterizeHand(id, f.cols, f.rows);
    this.paint(p);
    if (prev) this.particles.morph(f, p, rm); // 다른 손동작 → 기존 픽셀이 이동하며 변형
    this.lastAssign = -1e9;
  }

  private paint(p: Params) {
    const f = this.field;
    if (this.raster) f.paint(this.raster.on, this.raster.lum, p);
    else f.paint(new Uint8Array(f.n), new Float32Array(f.n), p);
  }

  /** 30Hz로 목표 셀 배정(새 픽셀 생성 포함). 디버그 패널의 톤 값 변경도 여기서 반영된다. */
  update(now: number, p: Params, rm: number, dpr: number) {
    if (now - this.lastAssign < 1000 / 30) return;
    this.lastAssign = now;
    if (this.raster) this.paint(p);
    this.particles.assign(this.field, p, rm, now, dpr);
  }

  step(p: Params) { this.particles.step(this.field, p, 0); }

  fill(buf: Float32Array, p: Params, now: number, alpha: number) {
    return this.particles.fill(buf, this.field, p, now, alpha);
  }
}
