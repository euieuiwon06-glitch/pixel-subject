import { GESTURES } from './gesture';

// 개발용 센서 시뮬레이터 (?sim=1 일 때만).
// 실제 아두이노가 보내는 것과 같은 줄을 FaceSensor.inject()로 넣으므로 파싱·디바운스까지 똑같이 거친다.
// 키보드: 0–5 = GESTURE:n, F = FACE_ON/FACE_OFF 전환
export function createSimulator(parent: HTMLElement, send: (line: string) => void) {
  const el = document.createElement('div');
  el.className = 'sensor-sim';
  el.setAttribute('aria-label', '센서 시뮬레이터');
  let face = true;

  const mk = (text: string, title: string, line: () => string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.title = title;
    b.addEventListener('click', () => send(line()));
    el.append(b);
    return b;
  };
  mk('0', 'GESTURE:0 (미감지)', () => 'GESTURE:0');
  for (const [id, g] of Object.entries(GESTURES)) mk(id, `GESTURE:${id} ${g.name} (${g.label})`, () => `GESTURE:${id}`);
  const faceBtn = mk('FACE', 'FACE_ON / FACE_OFF 전환', () => {
    face = !face;
    faceBtn.textContent = face ? 'FACE' : 'NO FACE';
    return face ? 'FACE_ON' : 'FACE_OFF';
  });

  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement)?.tagName === 'INPUT') return;
    if (e.key >= '0' && e.key <= '5') send(`GESTURE:${e.key}`);
    else if (e.key === 'f' || e.key === 'F') faceBtn.click();
  };
  addEventListener('keydown', onKey);
  parent.append(el);
  return () => { removeEventListener('keydown', onKey); el.remove(); };
}
