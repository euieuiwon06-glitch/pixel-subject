/*!
 * Pixel Subject — Arduino UNO R3 + DFRobot SEN0626 (I2C)
 * 얼굴 감지 + 손동작 번호를 USB 시리얼(115200)로 줄 단위 전송한다.
 *
 * 전송 형식 (줄바꿈 단위)
 *   FACE_ON / FACE_OFF
 *   GESTURE:0  미감지
 *   GESTURE:1  LIKE  엄지 척     (파란 LED)
 *   GESTURE:2  OK                (초록 LED)
 *   GESTURE:3  STOP  손바닥      (빨간 LED)
 *   GESTURE:4  YES   브이        (노란 LED)
 *   GESTURE:5  SIX   전화 모양   (보라 LED)
 *   SENSOR_ERROR  센서 통신 실패
 *
 * 번호 매핑·함수는 DFRobot_GestureFaceDetection 공식 라이브러리(V1.0) 기준:
 *   getFaceNumber(), getGestureType() — 읽기 실패 시 0xFFFF 반환
 * I2C 주소·초기화 순서는 공식 예제(examples/I2C/detectGesture)와 동일하다.
 */

#include "DFRobot_GestureFaceDetection.h"

#define DEVICE_ID 0x72

DFRobot_GestureFaceDetection_I2C gfd(DEVICE_ID);

const unsigned long POLL_MS = 100;        // 센서 읽기 주기
const unsigned long HEARTBEAT_MS = 1000;  // 상태가 같아도 1초마다 다시 전송 (웹이 늦게 연결돼도 현재 상태를 알 수 있게)
const uint8_t ERROR_LIMIT = 5;            // 연속 읽기 실패가 이만큼 쌓이면 SENSOR_ERROR

int lastFace = -1;       // -1 = 아직 전송 안 함
int lastGesture = -1;
uint8_t errorCount = 0;
bool sensorError = false;
unsigned long lastPoll = 0;
unsigned long lastBeat = 0;

void sendFace(int face) {
  if (face) Serial.println(F("FACE_ON"));
  else Serial.println(F("FACE_OFF"));
}

void sendGesture(int gesture) {
  Serial.print(F("GESTURE:"));
  Serial.println(gesture);
}

void handleReadError() {
  if (errorCount < 255) errorCount++;
  if (errorCount >= ERROR_LIMIT && !sensorError) {
    sensorError = true;
    Serial.println(F("SENSOR_ERROR"));
  }
}

void setup() {
  // Wait for the sensor to start. (공식 예제와 동일)
  delay(5000);

  // Initialize I2C communication
  gfd.begin(&Wire);

  Serial.begin(115200);

  while (!gfd.begin()) {
    Serial.println(F("SENSOR_ERROR"));
    delay(1000);
  }
}

void loop() {
  unsigned long now = millis();
  if (now - lastPoll < POLL_MS) return;
  lastPoll = now;

  uint16_t faces = gfd.getFaceNumber();
  if (faces == 0xFFFF) { handleReadError(); return; }

  int face = faces > 0 ? 1 : 0;
  int gesture = 0;
  // 공식 예제처럼 얼굴(사람)이 잡혔을 때만 손동작을 읽는다
  if (face) {
    uint16_t g = gfd.getGestureType();
    if (g == 0xFFFF) { handleReadError(); return; }
    gesture = (g >= 1 && g <= 5) ? (int)g : 0;
  }

  errorCount = 0;
  if (sensorError) {           // 복구되면 현재 상태를 다시 보낸다
    sensorError = false;
    lastFace = -1;
    lastGesture = -1;
  }

  bool beat = now - lastBeat >= HEARTBEAT_MS;
  if (face != lastFace || beat) sendFace(face);
  if (gesture != lastGesture || beat) sendGesture(gesture);
  if (beat) lastBeat = now;
  lastFace = face;
  lastGesture = gesture;
}
