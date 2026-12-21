# syntax=docker/dockerfile:1
FROM node:20-bookworm-slim

# Pinned so image builds are reproducible. Override with --build-arg if needed.
ARG ARDUINO_CLI_VERSION=1.6.0

ENV STORAGE_DIR=/data \
    ARDUINO_DIRECTORIES_DATA=/root/.arduino15 \
    ARDUINO_DIRECTORIES_USER=/root/Arduino \
    ARDUINO_UPDATER_ENABLE_NOTIFICATION=false

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# Install arduino-cli for the image architecture.
RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) cli_arch="64bit" ;; \
      arm64) cli_arch="ARM64" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL \
      "https://downloads.arduino.cc/arduino-cli/arduino-cli_${ARDUINO_CLI_VERSION}_Linux_${cli_arch}.tar.gz" \
      | tar -xz -C /usr/local/bin arduino-cli; \
    arduino-cli version

# Bake the AVR core (and its toolchain) into the image so Verify/Compile works offline.
RUN arduino-cli core update-index \
 && arduino-cli core install arduino:avr

# Pre-install standard Curioniz workshop libraries, then print the installed list in the build log.
RUN arduino-cli lib update-index && arduino-cli lib install "Servo" "DHT sensor library" "LiquidCrystal I2C" "Adafruit SSD1306" "OneWire" "DallasTemperature" "MFRC522" "Keypad" "Adafruit NeoPixel" \
 && arduino-cli lib install "Adafruit BMP280 Library" "Adafruit MPU6050" "NewPing" "MQUnifiedsensor" "U8g2" "FastLED" "AccelStepper" "PID" "IRremote" "RF24" "RadioHead" "PubSubClient" "ArduinoJson" "Blynk" "SparkFun MAX3010x Pulse and Proximity Sensor Library" "PulseSensor Playground" "HX711 Arduino Library" "arduinoFFT" && arduino-cli lib list

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY public ./public
COPY seed ./seed
COPY samples ./samples

# Mutable project index and uploads live here; mount a volume in production.
RUN mkdir -p /data/data /data/uploads

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["npm", "start"]
