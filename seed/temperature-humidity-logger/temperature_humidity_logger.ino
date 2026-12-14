/*
  Temperature and Humidity Logger
  Curioniz STEM Project Dashboard

  Reads a DHT11 sensor on digital pin 2 and prints the temperature and
  humidity to the Serial Monitor every 2 seconds.
*/

const uint8_t DHT_PIN = 2;
const unsigned long READ_INTERVAL_MS = 2000;

void setup() {
  Serial.begin(9600);
  pinMode(DHT_PIN, INPUT_PULLUP);
  Serial.println(F("Curioniz Temperature and Humidity Logger"));
  Serial.println(F("Reading DHT11 on digital pin 2 every 2 seconds."));
}

void loop() {
  uint8_t data[5] = {0, 0, 0, 0, 0};

  if (readDht11(data)) {
    Serial.print(F("Humidity: "));
    Serial.print(data[0]);
    Serial.print(F(" %  Temperature: "));
    Serial.print(data[2]);
    Serial.println(F(" C"));
  } else {
    Serial.println(F("DHT11 read failed - check the wiring."));
  }

  delay(READ_INTERVAL_MS);
}

bool readDht11(uint8_t *data) {
  for (uint8_t i = 0; i < 5; i++) {
    data[i] = 0;
  }

  pinMode(DHT_PIN, OUTPUT);
  digitalWrite(DHT_PIN, LOW);
  delay(18);
  digitalWrite(DHT_PIN, HIGH);
  delayMicroseconds(40);
  pinMode(DHT_PIN, INPUT_PULLUP);

  uint16_t timeout = 0;
  while (digitalRead(DHT_PIN) == HIGH) {
    if (++timeout > 80) return false;
    delayMicroseconds(1);
  }

  timeout = 0;
  while (digitalRead(DHT_PIN) == LOW) {
    if (++timeout > 80) return false;
    delayMicroseconds(1);
  }

  timeout = 0;
  while (digitalRead(DHT_PIN) == HIGH) {
    if (++timeout > 80) return false;
    delayMicroseconds(1);
  }

  for (uint8_t i = 0; i < 40; i++) {
    timeout = 0;
    while (digitalRead(DHT_PIN) == LOW) {
      if (++timeout > 70) return false;
      delayMicroseconds(1);
    }

    delayMicroseconds(30);
    if (digitalRead(DHT_PIN) == HIGH) {
      data[i / 8] |= (1 << (7 - (i % 8)));
      timeout = 0;
      while (digitalRead(DHT_PIN) == HIGH) {
        if (++timeout > 70) return false;
        delayMicroseconds(1);
      }
    }
  }

  return data[4] == ((data[0] + data[1] + data[2] + data[3]) & 0xFF);
}
