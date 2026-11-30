// Arduino UNO + SEN0626 얼굴·손동작 감지 센서를 Web Serial API로 읽는다.
// 아두이노는 줄 단위로 FACE_ON / FACE_OFF / GESTURE:0~5 / SENSOR_ERROR 를 보낸다.
// (arduino/pixel_subject_sensor/pixel_subject_sensor.ino)

import { isGesture, type GestureId } from './gesture';

export const BAUD_RATE = 115200;
export const DEBOUNCE_MS = 500;          // 얼굴 신호
export const GESTURE_DEBOUNCE_MS = 250;  // 손동작이 나타나거나 다른 손동작으로 바뀔 때
export const ERROR_GRACE_MS = 1500;      // SENSOR_ERROR 뒤 이 시간 안에 정상 데이터가 오면 오류로 보지 않는다
export const GESTURE_OFF_MS = 700;       // 손동작이 사라질 때 — 한두 번 놓쳐도 깜빡이지 않게 더 길게

export type SensorState = 'unsupported' | 'idle' | 'connecting' | 'connected' | 'error';

export type SensorEvents = {
  /** 500ms 동안 유지된 얼굴 상태가 바뀔 때만 호출된다 (같은 신호 반복은 무시). */
  onFace: (present: boolean) => void;
  /** 디바운스를 통과한 손동작 번호가 바뀔 때만 호출된다. 0 = 미감지. */
  onGesture: (id: GestureId) => void;
  /** 받은 줄 그대로 (디버그 표시용) */
  onLine?: (line: string) => void;
  onState: (state: SensorState, detail?: string) => void;
};

// lib.dom 버전에 따라 Web Serial 타입이 없을 수 있어 필요한 부분만 직접 정의한다.
type WSPort = {
  readonly readable: ReadableStream<Uint8Array> | null;
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
};
type WSerial = EventTarget & {
  requestPort(options?: object): Promise<WSPort>;
};

/**
 * 같은 값이 delay(ms) 동안 유지돼야 확정한다. 이미 확정된 값이 반복되면 무시하고,
 * 확정 대기 중인 값이 반복돼도 타이머를 다시 걸지 않는다.
 */
class Debounced<T> {
  stable: T | null = null;
  private pending: T | null = null;
  private timer = 0;
  constructor(private delay: (next: T) => number, private emit: (v: T) => void) {}

  push(v: T) {
    if (v === this.stable) { this.cancel(); return; }
    if (v === this.pending) return;
    this.cancel();
    this.pending = v;
    this.timer = window.setTimeout(() => {
      this.pending = null;
      this.stable = v;
      this.emit(v);
    }, this.delay(v));
  }

  private cancel() { clearTimeout(this.timer); this.pending = null; }
  reset() { this.cancel(); this.stable = null; }
}

const serialApi = (): WSerial | null =>
  'serial' in navigator ? (navigator as unknown as { serial: WSerial }).serial : null;

export const serialSupported = () => window.isSecureContext && !!serialApi();

export class FaceSensor {
  private port: WSPort | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private closing = false;
  private face = new Debounced<boolean>(() => DEBOUNCE_MS, v => this.ev.onFace(v));
  private errorTimer = 0;
  private gesture = new Debounced<GestureId>(v => (v ? GESTURE_DEBOUNCE_MS : GESTURE_OFF_MS), v => this.ev.onGesture(v));
  private _state: SensorState;

  constructor(private ev: SensorEvents) {
    this._state = serialSupported() ? 'idle' : 'unsupported';
    serialApi()?.addEventListener('disconnect', this.onUnplug);
  }

  get state() { return this._state; }
  get connected() { return this._state === 'connected' || this._state === 'error'; }

  /** 사용자 클릭 안에서 호출해야 COM 포트 선택 창이 뜬다. */
  async connect() {
    const api = serialApi();
    if (!api || this.port || this._state === 'connecting') return;
    let port: WSPort;
    try {
      port = await api.requestPort();
    } catch {
      return; // 선택 창을 닫음
    }
    this.setState('connecting');
    try {
      await port.open({ baudRate: BAUD_RATE });
    } catch (err) {
      console.error(err);
      this.setState('idle', '포트를 열 수 없습니다. 다른 프로그램(시리얼 모니터 등)이 쓰고 있는지 확인하세요.');
      return;
    }
    this.port = port;
    this.closing = false;
    this.resetDebounce();
    this.setState('connected');
    void this.readLoop(port);
  }

  async disconnect() {
    if (!this.port) return;
    this.closing = true;
    const port = this.port, reader = this.reader;
    this.port = null;
    this.reader = null;
    this.resetDebounce();
    try { await reader?.cancel(); } catch { /* 이미 닫힘 */ }
    try { reader?.releaseLock(); } catch { /* 무시 */ }
    try { await port.close(); } catch { /* 무시 */ }
    this.setState('idle');
  }

  destroy() {
    serialApi()?.removeEventListener('disconnect', this.onUnplug);
    void this.disconnect();
  }

  private async readLoop(port: WSPort) {
    const decoder = new TextDecoder();
    let line = '';
    try {
      while (port === this.port && port.readable) {
        const reader = port.readable.getReader();
        this.reader = reader;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            line += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = line.indexOf('\n')) >= 0) {
              this.handleLine(line.slice(0, nl).trim());
              line = line.slice(nl + 1);
            }
            if (line.length > 256) line = ''; // 줄바꿈 없는 쓰레기 데이터 방지
          }
        } finally {
          try { reader.releaseLock(); } catch { /* 무시 */ }
        }
        if (this.closing) break;
      }
    } catch (err) {
      if (!this.closing) console.error('serial read', err);
    }
    // 사용자가 끊은 게 아닌데 읽기가 끝났다 = 케이블 분리·통신 오류
    if (!this.closing && port === this.port) {
      this.port = null;
      this.reader = null;
      this.resetDebounce();
      try { await port.close(); } catch { /* 무시 */ }
      this.setState('idle', '아두이노 연결이 끊어졌습니다.');
    }
  }

  private onUnplug = (e: Event) => {
    const port: unknown = this.port;
    if (port && (e.target === port || (e as unknown as { port?: unknown }).port === port)) {
      this.closing = false;
      void this.reader?.cancel().catch(() => {});
    }
  };

  /** 개발용 시뮬레이터도 이 경로로 넣는다 → 실제 센서와 같은 파싱·디바운스를 거친다. */
  inject(line: string) { this.handleLine(line.trim()); }

  private handleLine(msg: string) {
    if (!msg) return;
    if (msg === 'SENSOR_ERROR') {
      // 한두 번 섞인 오류로 판정을 리셋하면 손 그래픽이 늦게 뜨거나 깜빡인다.
      // 오류 뒤 ERROR_GRACE_MS 동안 정상 데이터가 안 올 때만 오류 상태로 바꾼다.
      this.ev.onLine?.(msg);
      if (!this.errorTimer) this.errorTimer = window.setTimeout(() => {
        this.errorTimer = 0;
        this.resetDebounce();
        this.setState('error', '센서 통신 오류');
      }, ERROR_GRACE_MS);
      return;
    }
    clearTimeout(this.errorTimer); this.errorTimer = 0;
    if (msg === 'FACE_ON' || msg === 'FACE_OFF') this.face.push(msg === 'FACE_ON');
    else if (msg.startsWith('GESTURE:')) {
      const g = Number(msg.slice(8));
      if (!isGesture(g)) return;
      this.gesture.push(g);
    } else return; // 알 수 없는 줄(부팅 메시지 등)은 무시
    this.ev.onLine?.(msg);
    if (this._state === 'error' && this.port) this.setState('connected');
  }

  private resetDebounce() {
    clearTimeout(this.errorTimer); this.errorTimer = 0;
    this.face.reset();
    this.gesture.reset();
  }

  private setState(s: SensorState, detail?: string) {
    this._state = s;
    this.ev.onState(s, detail);
  }
}
