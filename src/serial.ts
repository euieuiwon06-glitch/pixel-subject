// Arduino UNO + SEN0626 얼굴 감지 센서를 Web Serial API로 읽는다.
// 아두이노는 줄 단위로 FACE_ON / FACE_OFF / SENSOR_ERROR 를 보낸다.

export const BAUD_RATE = 115200;
export const DEBOUNCE_MS = 500;

export type SensorState = 'unsupported' | 'idle' | 'connecting' | 'connected' | 'error';

export type SensorEvents = {
  /** 500ms 동안 유지된 얼굴 상태가 바뀔 때만 호출된다 (같은 신호 반복은 무시). */
  onFace: (present: boolean) => void;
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

const serialApi = (): WSerial | null =>
  'serial' in navigator ? (navigator as unknown as { serial: WSerial }).serial : null;

export const serialSupported = () => window.isSecureContext && !!serialApi();

export class FaceSensor {
  private port: WSPort | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private closing = false;
  private stable: boolean | null = null;   // 디바운스를 통과한 상태
  private pending: boolean | null = null;  // 확정 대기 중인 상태
  private timer = 0;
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

  private handleLine(msg: string) {
    switch (msg) {
      case 'FACE_ON': this.signal(true); break;
      case 'FACE_OFF': this.signal(false); break;
      case 'SENSOR_ERROR':
        this.resetDebounce();
        this.setState('error', '센서 통신 오류');
        break;
      default: return; // 알 수 없는 줄(부팅 메시지 등)은 무시
    }
    if (msg !== 'SENSOR_ERROR' && this._state === 'error') this.setState('connected');
  }

  /** 신호가 500ms 동안 유지돼야 상태를 바꾼다. 같은 신호가 반복돼도 타이머를 다시 걸지 않는다. */
  private signal(face: boolean) {
    if (face === this.stable) {
      if (this.pending !== null) { clearTimeout(this.timer); this.pending = null; }
      return;
    }
    if (face === this.pending) return;
    clearTimeout(this.timer);
    this.pending = face;
    this.timer = window.setTimeout(() => {
      this.pending = null;
      this.stable = face;
      this.ev.onFace(face);
    }, DEBOUNCE_MS);
  }

  private resetDebounce() {
    clearTimeout(this.timer);
    this.pending = null;
    this.stable = null;
  }

  private setState(s: SensorState, detail?: string) {
    this._state = s;
    this.ev.onState(s, detail);
  }
}
