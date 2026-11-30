import { CameraError, openCamera, stopStream } from './camera';
import { DebugPanel } from './debug';
import { Field } from './field';
import { DEFAULTS, type Params } from './params';
import { Particles, STRIDE } from './particles';
import { createRenderer, type Renderer } from './renderer';
import { PersonSegmenter } from './segmenter';
import { GESTURES, HandLayer, type GestureId } from './gesture';
import { FaceSensor, type SensorState } from './serial';
import { createSimulator } from './sim';
import { clamp } from './util';

const STEP_MS = 1000 / 60;
const MAX_DPR = 1.5;
// 얼굴 센서 신호에 따른 인물 그래픽 페이드 시간
const FADE_IN_MS = 900;
const FADE_OUT_MS = 1600;
// 손동작 그래픽이 떠 있는 동안 인물은 이만큼 어둡게 물러난다
const PERSON_DIM_WITH_HAND = 0.3;

const PRIVACY = '영상은 이 브라우저 안에서만 처리되며 저장하거나 전송하지 않습니다.';
const CAMERA_MESSAGES: Record<CameraError['kind'], string> = {
  denied: `카메라 권한이 필요합니다.\n화면 앞의 사람을 픽셀로 옮기려면 카메라 영상이 있어야 합니다.\n${PRIVACY}\n주소창의 카메라 아이콘에서 허용한 뒤 다시 시도하세요.`,
  notfound: '카메라를 찾을 수 없습니다.\n카메라를 연결한 뒤 다시 시도하세요.',
  busy: '카메라를 열 수 없습니다.\n다른 앱이 카메라를 쓰고 있는지 확인하세요.',
  unsupported: '이 환경에서는 카메라를 쓸 수 없습니다.\nlocalhost 또는 HTTPS 주소에서 최신 브라우저로 열어 주세요.',
  unknown: '카메라를 시작하지 못했습니다.',
};

export class PixelMirror {
  readonly params: Params = { ...DEFAULTS };
  private canvas = document.createElement('canvas');
  private video = document.createElement('video');
  private status = document.createElement('div');
  private renderer: Renderer;
  private field = new Field();
  private particles = new Particles();
  private seg: PersonSegmenter | null = null;
  private segLoading: Promise<void> | null = null;
  private stream: MediaStream | null = null;
  private debug: DebugPanel | null = null;

  // 얼굴 센서(Arduino). 연결 전·오류 시에는 presence 목표가 1 → 기존 작동 그대로
  private sensor: FaceSensor;
  private sensorUi = document.createElement('div');
  private sensorBtn = document.createElement('button');
  private sensorNote = document.createElement('div');
  private noteTimer = 0;
  private sensorFace: boolean | null = null;
  private presence = 1;        // 0..1 선형 진행값 (그릴 때 smoothstep)
  private personDim = 1;
  // 손동작(SEN0626) → 화면 중앙의 손 픽셀 그래픽
  private hand = new HandLayer();
  private hp: Params = { ...DEFAULTS };   // 손 레이어용 파라미터 (스프링만 조금 부드럽게)
  private sensorGesture: GestureId = 0;
  private lastLine = '';
  private readout = document.createElement('pre');
  private simOn = false;
  private simDestroy: (() => void) | null = null;

  private analysis = document.createElement('canvas');
  private actx = this.analysis.getContext('2d', { willReadFrequently: true })!;
  private buf = new Float32Array(0);

  private raf = 0;
  private destroyed = false;
  private dpr = 1;
  private autoScale = 1;     // 성능이 부족하면 픽셀 크기를 키운다
  private fps = 60;
  private lowMs = 0;
  private lastFrame = 0;
  private acc = 0;
  private lastTick = 0;
  private lastVT = -1;
  private segInterval = 1000 / 30;
  private motionS = 0;
  private rm = 1;            // prefers-reduced-motion 이면 0.4
  private layoutVW = 0;
  private resizeTimer = 0;
  private mql = matchMedia('(prefers-reduced-motion: reduce)');

  constructor(root: HTMLElement) {
    this.video.setAttribute('aria-hidden', 'true');
    this.status.className = 'status';
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');
    this.canvas.setAttribute('aria-label', '카메라 앞 사람을 흑백 픽셀로 보여 주는 화면');
    root.append(this.canvas, this.video, this.status);
    this.sensor = new FaceSensor({
      onFace: this.onFace,
      onGesture: this.onGesture,
      onLine: line => { this.lastLine = line; this.renderSensorUi(); },
      onState: this.onSensorState,
    });
    this.renderer = createRenderer(this.canvas);

    this.rm = this.mql.matches ? 0.4 : 1;
    this.mql.addEventListener('change', this.onMotionPref);
    addEventListener('resize', this.onResize);

    const q = new URLSearchParams(location.search);
    this.simOn = q.get('sim') === '1';
    if (q.get('debug') === '1') {
      this.debug = new DebugPanel(root, this.params, key => {
        if (key === 'pixelSize') { this.autoScale = 1; this.relayout(); }
      });
    }
    this.buildSensorUi(root);
  }

  async start() {
    this.loadModel();
    // 카메라가 없어도 손동작 그래픽은 그려야 하므로 렌더 루프는 먼저 돌린다
    this.relayout();
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
    await this.startCamera();
  }

  private async startCamera() {
    this.setStatus('카메라 연결 중…');
    try {
      this.stream = await openCamera(this.video);
    } catch (err) {
      if (this.destroyed) return;
      const kind = err instanceof CameraError ? err.kind : 'unknown';
      this.setStatus(CAMERA_MESSAGES[kind], () => this.startCamera());
      return;
    }
    if (this.destroyed) { stopStream(this.stream); return; }
    this.stream.getVideoTracks()[0]?.addEventListener('ended', () => {
      if (!this.destroyed) this.setStatus(CAMERA_MESSAGES.notfound, () => this.startCamera());
    });
    this.relayout();
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
    if (this.seg) this.setStatus(null);
    else if (this.segLoading) this.setStatus('인물 인식 모델 불러오는 중…');
  }

  private loadModel() {
    if (this.segLoading) return;
    this.segLoading = PersonSegmenter.create().then(
      seg => {
        this.segLoading = null;
        if (this.destroyed) { seg.close(); return; }
        this.seg = seg;
        if (this.stream) this.setStatus(null);
      },
      err => {
        this.segLoading = null;
        if (this.destroyed) return;
        console.error(err);
        this.setStatus('인물 인식 모델을 불러오지 못했습니다.\n네트워크 상태를 확인한 뒤 다시 시도하세요.', () => {
          this.setStatus('인물 인식 모델 불러오는 중…');
          this.loadModel();
        });
      },
    );
  }

  private setStatus(text: string | null, retry?: () => void) {
    const el = this.status;
    el.replaceChildren();
    el.hidden = !text;
    if (!text) return;
    el.append(text);
    if (retry) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = '다시 시도';
      b.addEventListener('click', retry, { once: true });
      el.append(document.createElement('br'), b);
      b.focus();
    }
  }

  private buildSensorUi(root: HTMLElement) {
    const ui = this.sensorUi, btn = this.sensorBtn, note = this.sensorNote;
    ui.className = 'sensor';
    if (this.debug) ui.classList.add('with-debug');
    btn.type = 'button';
    note.className = 'sensor-note';
    note.setAttribute('role', 'status');
    note.setAttribute('aria-live', 'polite');
    note.hidden = true;
    btn.addEventListener('click', () => {
      if (this.sensor.connected) void this.sensor.disconnect();
      else void this.sensor.connect();
    });
    this.readout.className = 'sensor-readout';
    this.readout.setAttribute('aria-label', '센서 수신 상태');
    ui.append(btn, this.readout, note);
    if (this.simOn) this.simDestroy = createSimulator(ui, line => this.sensor.inject(line));
    // Web Serial 미지원 브라우저(Firefox·Safari 등)에서는 버튼을 숨기고 기존 작동만 한다
    if (this.sensor.state === 'unsupported') { btn.hidden = true; ui.hidden = !this.simOn; }
    root.append(ui);
    this.renderSensorUi();
  }

  private renderSensorUi() {
    const s = this.sensor.state, btn = this.sensorBtn;
    btn.disabled = s === 'connecting';
    btn.setAttribute('aria-pressed', String(this.sensor.connected));
    btn.dataset.state = s;
    btn.textContent =
      s === 'connecting' ? 'Connecting…'
      : s === 'error' ? 'Sensor Error'
      : s === 'connected' ? (this.sensorFace === null ? 'Arduino · waiting' : this.sensorFace ? 'Arduino · face' : 'Arduino · no face')
      : 'Arduino Connect';
    btn.title = this.sensor.connected ? '눌러서 아두이노 연결 해제' : 'USB로 연결된 아두이노의 COM 포트 선택';

    // 작은 디버그 표시: 연결 중이거나 시뮬레이터를 켰을 때만
    const ro = this.readout;
    ro.hidden = !(this.sensor.connected || this.simOn);
    if (!ro.hidden) {
      const g = this.sensorGesture;
      const face = this.sensorFace === null ? '-' : this.sensorFace ? 'ON' : 'OFF';
      ro.textContent =
        `face    ${face}
` +
        `gesture ${g ? `${g} ${GESTURES[g].name} · ${GESTURES[g].label}` : '0 none'}
` +
        `rx      ${this.lastLine || '-'}`;
    }
  }

  private showSensorNote(text: string) {
    clearTimeout(this.noteTimer);
    this.sensorNote.textContent = text;
    this.sensorNote.hidden = false;
    this.noteTimer = window.setTimeout(() => { this.sensorNote.hidden = true; }, 5000);
  }

  private onFace = (present: boolean) => {
    this.sensorFace = present;
    this.renderSensorUi();
  };

  private onGesture = (id: GestureId) => {
    this.sensorGesture = id;
    this.hand.set(id, this.syncHandParams(), this.rm);
    this.renderSensorUi();
  };

  private syncHandParams() {
    Object.assign(this.hp, this.params);
    this.hp.spring = this.params.spring * 1.1; // 손은 조금 빨리 모이게
    return this.hp;
  }

  private onSensorState = (state: SensorState, detail?: string) => {
    // 연결 해제·통신 오류면 센서 신호를 버리고 기존 작동(항상 표시)으로 돌아간다. 손 그래픽은 흩어진다.
    if (state !== 'connected') {
      this.sensorFace = null;
      if (state !== 'connecting') this.onGesture(0);
    }
    if (detail) this.showSensorNote(detail);
    else if (state === 'connected') { clearTimeout(this.noteTimer); this.sensorNote.hidden = true; }
    this.renderSensorUi();
  };

  /** 센서가 FACE_OFF면 0, 그 외(FACE_ON·미연결·오류)는 1을 향해 부드럽게 움직인다. */
  private updatePresence(dt: number) {
    // 센서가 연결돼 있으면(또는 시뮬레이터) 웹캠 인물 픽셀은 끄고 손 그래픽만 보인다.
    // 연결 전에는 기존처럼 인물을 보여 준다.
    const target = this.sensor.connected || this.simOn || this.sensorFace === false ? 0 : 1;
    if (this.presence < target) this.presence = Math.min(target, this.presence + dt / FADE_IN_MS);
    else if (this.presence > target) this.presence = Math.max(target, this.presence - dt / FADE_OUT_MS);
    const p = this.presence;
    // 손동작이 떠 있으면 인물은 서서히 어둡게 (손이 잘 보이도록)
    const dimT = this.hand.id ? PERSON_DIM_WITH_HAND : 1;
    this.personDim += (dimT - this.personDim) * Math.min(1, dt / 350);
    return p * p * (3 - 2 * p) * this.personDim;
  }

  private onMotionPref = () => { this.rm = this.mql.matches ? 0.4 : 1; };

  private onResize = () => {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => this.relayout(), 120);
  };

  /** 화면 크기·픽셀 크기가 바뀌면 그리드와 목표 좌표를 다시 계산한다. */
  private relayout() {
    if (this.destroyed) return;
    const vw = this.video.videoWidth || 1280, vh = this.video.videoHeight || 720;
    this.dpr = Math.min(devicePixelRatio || 1, MAX_DPR);
    const W = Math.round(innerWidth * this.dpr), H = Math.round(innerHeight * this.dpr);
    const base = this.params.pixelSize || clamp(Math.round(Math.min(innerWidth, innerHeight) / 58), 10, 20);
    const cs = Math.max(4, Math.round(base * this.autoScale * this.dpr));

    this.renderer.resize(W, H);
    this.field.layout(W, H, cs, vw, vh);
    this.particles.reset(this.field, this.params, this.rm);
    this.hand.layout(W, H, cs, this.syncHandParams(), this.rm);
    const need = (this.particles.cap + this.hand.cap) * STRIDE;
    if (this.buf.length < need) this.buf = new Float32Array(need);

    // 분석 해상도: 화면에 보이는 영역에서 셀 하나당 약 1샘플
    const aw = Math.round(clamp(this.field.cols / this.field.visibleU, 160, Math.min(512, vw)));
    this.analysis.width = aw;
    this.analysis.height = Math.max(1, Math.round((aw * vh) / vw));
    this.layoutVW = vw;
  }

  private frame = (now: number) => {
    if (this.destroyed) return;
    this.raf = requestAnimationFrame(this.frame);
    const dt = this.lastFrame ? now - this.lastFrame : STEP_MS;
    this.lastFrame = now;
    if (this.video.videoWidth && this.video.videoWidth !== this.layoutVW) this.relayout();
    this.monitor(dt);

    const v = this.video;
    // 인물이 완전히 꺼져 있으면 인물 인식도 쉬어서 손 그래픽을 더 매끄럽게
    if (this.seg && this.presence > 0 && v.readyState >= 2 && now - this.lastTick >= this.segInterval && v.currentTime !== this.lastVT)
      this.tick(now);

    const f = this.field;
    const hp = this.syncHandParams();
    this.hand.update(now, hp, this.rm, this.dpr);
    const m = clamp(Math.hypot(f.velX, f.velY) / (this.params.motionThreshold * this.dpr), 0, 1);
    this.acc = Math.min(this.acc + dt, STEP_MS * 4);
    while (this.acc >= STEP_MS) {
      // 움직임은 빠르게 올라가고 천천히 가라앉는다 → 멈춘 뒤 서서히 다시 모임
      this.motionS += (m - this.motionS) * (m > this.motionS ? 0.25 : 0.035);
      this.particles.step(f, this.params, this.motionS);
      this.hand.step(hp);
      this.acc -= STEP_MS;
    }

    // 화면 주사율이 60Hz보다 높아도 매 프레임 부드럽게 움직이도록 스텝 사이를 보간
    let count = this.particles.fill(this.buf, f, this.params, now, this.acc / STEP_MS);
    // 얼굴 센서 페이드: 시뮬레이션은 계속 돌리고 그리는 알파만 줄인다 (0이면 검은 화면)
    const vis = this.updatePresence(Math.min(dt, 100));
    if (vis <= 0) count = 0;
    else if (vis < 1) for (let i = 0, k = 4; i < count; i++, k += STRIDE) this.buf[k] *= vis;
    const personCount = count;
    // 손동작 픽셀은 인물 위에 그린다 (같은 버퍼 뒤쪽)
    count += this.hand.fill(this.buf.subarray(count * STRIDE), hp, now, this.acc / STEP_MS);
    if (this.debug) {
      // 디버그: 렌더된 픽셀 무게중심 기록 (흔들림 측정용)
      let sx = 0, sy = 0, sw = 0;
      for (let i = 0, k = 0; i < personCount; i++, k += STRIDE) { const w = this.buf[k + 4]; sx += this.buf[k] * w; sy += this.buf[k + 1] * w; sw += w; }
      const tr = ((window as unknown as { __trace?: number[][] }).__trace ??= []);
      if (sw) tr.push([now, sx / sw, sy / sw, f.cx, f.dx, f.shiftX, count]);
      if (tr.length > 2000) tr.shift();
    }
    this.renderer.draw(this.buf, count);

    this.debug?.update(now, {
      fps: this.fps.toFixed(0),
      pixels: `${personCount} + hand ${count - personCount}`,
      pool: `${this.particles.live}/${this.particles.cap}`,
      grid: `${f.cols}x${f.rows} @${f.cs}px`,
      analysis: `${this.analysis.width}x${this.analysis.height}`,
      seg: this.seg ? `${this.seg.delegate} ${this.seg.ms.toFixed(1)}ms` : 'loading',
      motion: this.motionS.toFixed(2),
      renderer: this.renderer.kind,
      reduced: this.rm < 1 ? 'yes' : 'no',
      gesture: `${this.hand.id}${this.hand.id ? ' ' + GESTURES[this.hand.id].name : ''} pool ${this.hand.particles.live}/${this.hand.cap}`,
      sensor: `${this.sensor.state} ${this.sensorFace === null ? '-' : this.sensorFace ? 'FACE_ON' : 'FACE_OFF'} ${this.presence.toFixed(2)}`,
    });
  };

  private tick(now: number) {
    const seg = this.seg!;
    const dt = this.lastTick ? Math.min(now - this.lastTick, 200) : this.segInterval;
    this.lastTick = now;
    this.lastVT = this.video.currentTime;
    const { width: aw, height: ah } = this.analysis;
    this.actx.drawImage(this.video, 0, 0, aw, ah);
    if (!seg.run(this.analysis, now)) return;
    const img = this.actx.getImageData(0, 0, aw, ah);
    this.field.ingest(img.data, aw, ah, seg.mask, seg.width, seg.height, dt, this.params);
    this.particles.assign(this.field, this.params, this.rm, now, this.dpr);
    // 추론이 느리면 분할 주기를 15fps까지 늦춘다
    this.segInterval = clamp(seg.ms * 1.5, 1000 / 30, 1000 / 15);
  }

  /** 평균 45fps 미만이 2.5초 이어지면 픽셀을 키워 파티클 수를 줄인다. */
  private monitor(dt: number) {
    if (dt > 250 || document.hidden) return;
    this.fps = this.fps * 0.94 + (1000 / dt) * 0.06;
    this.lowMs = this.fps < 45 ? this.lowMs + dt : Math.max(0, this.lowMs - dt);
    if (this.lowMs > 2500 && this.autoScale < 2.2) {
      this.autoScale *= 1.15;
      this.lowMs = 0;
      this.fps = 60;
      this.relayout();
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.resizeTimer);
    removeEventListener('resize', this.onResize);
    this.mql.removeEventListener('change', this.onMotionPref);
    clearTimeout(this.noteTimer);
    this.sensor.destroy();
    this.simDestroy?.();
    this.sensorUi.remove();
    stopStream(this.stream);
    this.stream = null;
    this.video.srcObject = null;
    this.seg?.close();
    this.seg = null;
    this.renderer.destroy();
    this.debug?.destroy();
    this.canvas.remove(); this.video.remove(); this.status.remove();
  }
}
