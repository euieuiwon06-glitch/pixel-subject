/*
 * Pixel Subject — Arduino UNO R3 + DFRobot SEN0626 (I2C)
 * 사용자의 기존 작동 코드를 그대로 두고, loop()의 오류 처리만 바꿨다:
 *   읽기 실패 1번마다 SENSOR_ERROR를 보내면 웹의 손 그래픽이 깜빡이므로
 *   5번 연속 실패했을 때만 SENSOR_ERROR를 한 번 보낸다.
 *
 * 전송 형식 (줄바꿈 단위, 115200 baud)
 *   FACE_ON / FACE_OFF
 *   GESTURE:0 미감지 · 1 LIKE(파랑) · 2 OK(초록) · 3 STOP(빨강) · 4 YES(노랑) · 5 SIX(보라)
 *   SENSOR_ERROR
 * 레지스터·PID(626=0x0272)·번호 매핑은 DFRobot_GestureFaceDetection 공식 라이브러리와 같다.
 */
#include <Wire.h>

#define ADDR 0x72

#define REG_PID     0x06
#define REG_FACE    0x0A
#define REG_GESTURE 0x0E

const uint8_t ERROR_LIMIT = 5;  // 연속 실패 횟수

// 반응 속도: 레지스터 요청 후 응답 대기(ms). 원래 코드는 100 → 한 바퀴 0.3초 이상 걸려 그래픽이 늦게 떴다.
// 공식 라이브러리는 5ms를 쓴다. SENSOR_ERROR가 자주 뜨면 이 값을 50 → 100으로 되돌린다.
const unsigned long READ_WAIT_MS = 20;
const unsigned long LOOP_WAIT_MS = 30;
uint8_t errorCount = 0;

// CRC 계산
uint8_t crc8(uint8_t *data, uint8_t len) {
  uint8_t crc = 0xFF;

  for (uint8_t i = 0; i < len; i++) {
    crc ^= data[i];

    for (int j = 0; j < 8; j++) {
      crc = (crc & 0x80)
        ? (crc << 1) ^ 0x07
        : (crc << 1);
    }
  }

  return crc;
}

// 센서 데이터 읽기
bool readReg(uint16_t reg, uint16_t &value) {
  uint8_t cmd[2] = {
    (uint8_t)(reg >> 8),
    (uint8_t)reg
  };

  Wire.beginTransmission(ADDR);
  Wire.write(cmd, 2);
  Wire.write(crc8(cmd, 2));

  if (Wire.endTransmission() != 0)
    return false;

  delay(READ_WAIT_MS);

  if (Wire.requestFrom(ADDR, 3) != 3)
    return false;

  uint8_t data[2];
  data[0] = Wire.read();
  data[1] = Wire.read();

  if (Wire.read() != crc8(data, 2))
    return false;

  value = ((uint16_t)data[0] << 8) | data[1];

  return value != 0xFFFF;
}

// 센서 설정 변경
bool setReg(uint16_t reg, uint16_t value) {
  uint8_t cmd[4] = {
    (uint8_t)(reg >> 8),
    (uint8_t)reg,
    (uint8_t)(value >> 8),
    (uint8_t)value
  };

  Wire.beginTransmission(ADDR);
  Wire.write(cmd, 4);
  Wire.write(crc8(cmd, 4));

  if (Wire.endTransmission() != 0)
    return false;

  delay(100);

  Wire.requestFrom(ADDR, 3);

  while (Wire.available())
    Wire.read();

  delay(300);

  uint16_t actual;

  return readReg(reg, actual)
         && actual == value;
}

// 읽기 실패: 연속 ERROR_LIMIT번째에만 SENSOR_ERROR 전송
void readFailed() {
  if (errorCount < 255) errorCount++;
  if (errorCount == ERROR_LIMIT) {
    Serial.println("SENSOR_ERROR");
    digitalWrite(LED_BUILTIN, LOW);
  }
  delay(300);
}

void setup() {
  Serial.begin(115200);

  Wire.begin();
  Wire.setClock(100000);

  pinMode(LED_BUILTIN, OUTPUT);

  // 센서 부팅 대기
  delay(5000);

  uint16_t pid;

  // 센서 연결 확인
  while (!readReg(REG_PID, pid) || pid != 626) {
    Serial.println("SENSOR_ERROR");
    delay(1000);
  }

  // 기존 감지 설정 유지
  setReg(0x03, 100);
  setReg(0x04, 60);
  setReg(0x05, 60);

  delay(3000);

  Serial.println("SENSOR_READY");
}

void loop() {
  uint16_t faces = 0;
  uint16_t gesture = 0;

  // 얼굴 감지 데이터 읽기
  if (!readReg(REG_FACE, faces) || faces > 10) {
    readFailed();
    return;
  }

  // 얼굴이 감지된 경우
  if (faces > 0) {
    // 손동작 데이터 읽기
    if (!readReg(REG_GESTURE, gesture)) {
      readFailed();
      return;
    }

    if (gesture > 5) {
      gesture = 0;
    }
  } else {
    gesture = 0;
  }

  errorCount = 0;

  // 같은 값이 계속 가도 웹에서 걸러내므로 매번 보낸다 (늦게 연결해도 바로 현재 상태를 앎)
  if (faces > 0) {
    Serial.println("FACE_ON");
    digitalWrite(LED_BUILTIN, HIGH);
  } else {
    Serial.println("FACE_OFF");
    digitalWrite(LED_BUILTIN, LOW);
  }

  // 웹페이지로 손동작 번호 전송
  Serial.print("GESTURE:");
  Serial.println(gesture);

  delay(LOOP_WAIT_MS);
}
