// URVILO SolarDrive — Web Bluetooth (BLE) & Web Serial (9600 baud) Controller
// Matches Arduino Uno sketch:
// Commands: F, B, L, R, S, and speed presets '0'..'9'
// Telemetry: V:<volts>,I:<amps> or Battery: <volts> V | Current: <amps> A

const PWM_MAP = [0, 90, 110, 130, 150, 170, 190, 210, 235, 255];

const BATTERY_PROFILES = [
  { name: "2S Li-ion", minV: 6.4, maxV: 8.4 },
  { name: "9V / 6xAA", minV: 6.5, maxV: 9.2 }
];

let activeProfileIdx = 0;
let zeroOffsetAmps = 0.0;
let lastVolts = 0.0;
let lastRawAmps = 0.0;

// Connection handles
let bleDevice = null;
let bleTxChar = null;
let serialPort = null;
let serialWriter = null;
let rxBuffer = "";

// DOM elements
const btnBleConnect = document.getElementById("btnBleConnect");
const btnSerialConnect = document.getElementById("btnSerialConnect");
const connStatus = document.getElementById("connStatus");

const btnBattProfile = document.getElementById("btnBattProfile");
const battVoltageEl = document.getElementById("battVoltage");
const battPercentEl = document.getElementById("battPercent");
const battBarEl = document.getElementById("battBar");

const btnZeroCurrent = document.getElementById("btnZeroCurrent");
const solarStatusEl = document.getElementById("solarStatus");
const currentValEl = document.getElementById("currentVal");
const powerValEl = document.getElementById("powerVal");

const speedSlider = document.getElementById("speedSlider");
const speedLabel = document.getElementById("speedLabel");
const gearButtons = document.querySelectorAll(".gear-btn");
const chkHoldMode = document.getElementById("chkHoldMode");
const btnStop = document.getElementById("btnStop");
const driveButtons = document.querySelectorAll(".drive-btn");
const serialLog = document.getElementById("serialLog");

function logMessage(text, type = "") {
  const line = document.createElement("div");
  line.className = `log-line ${type}`;
  line.textContent = text;
  serialLog.appendChild(line);
  while (serialLog.children.length > 4) {
    serialLog.removeChild(serialLog.firstChild);
  }
}

function setConnectedState(label, isConnected) {
  connStatus.textContent = label;
  connStatus.classList.toggle("online", isConnected);
  connStatus.classList.toggle("offline", !isConnected);
}

// ---------------- Send Command Byte ----------------
async function sendCommand(charCmd) {
  logMessage(`TX -> ${charCmd}`, "tx");
  const data = new TextEncoder().encode(charCmd);

  if (bleTxChar) {
    try {
      if (bleTxChar.properties.writeWithoutResponse) {
        await bleTxChar.writeValueWithoutResponse(data);
      } else {
        await bleTxChar.writeValue(data);
      }
    } catch (err) {
      logMessage(`BLE TX error: ${err.message}`);
    }
  }

  if (serialWriter) {
    try {
      await serialWriter.write(data);
    } catch (err) {
      logMessage(`Serial TX error: ${err.message}`);
    }
  }
}

// ---------------- Telemetry Parsing ----------------
function processIncomingChunk(chunkText) {
  rxBuffer += chunkText;
  const lines = rxBuffer.split(/\r?\n/);
  rxBuffer = lines.pop();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    logMessage(`RX <- ${line}`, "rx");

    // Format 1 (Bluetooth): V:7.85,I:0.42
    const btMatch = line.match(/V:\s*([+-]?\d+(?:\.\d+)?)\s*,\s*I:\s*([+-]?\d+(?:\.\d+)?)/i);
    if (btMatch) {
      updateTelemetry(parseFloat(btMatch[1]), parseFloat(btMatch[2]));
      continue;
    }

    // Format 2 (USB Serial): Battery: 7.85 V | Current: 0.42 A
    const usbMatch = line.match(/Battery:\s*([+-]?\d+(?:\.\d+)?)\s*V\s*\|\s*Current:\s*([+-]?\d+(?:\.\d+)?)\s*A/i);
    if (usbMatch) {
      updateTelemetry(parseFloat(usbMatch[1]), parseFloat(usbMatch[2]));
    }
  }
}

function updateTelemetry(volts, rawAmps) {
  lastVolts = volts;
  lastRawAmps = rawAmps;

  // Battery Voltage & Percentage
  const profile = BATTERY_PROFILES[activeProfileIdx];
  battVoltageEl.textContent = `${volts.toFixed(2)} V`;

  let pct = 0;
  if (volts > 0.2) {
    pct = Math.round(((volts - profile.minV) / (profile.maxV - profile.minV)) * 100);
    pct = Math.max(0, Math.min(100, pct));
  }

  battPercentEl.textContent = `${pct}%`;
  battBarEl.style.width = `${pct}%`;

  let barColor = "#10b981";
  if (pct < 20) barColor = "#ef4444";
  else if (pct <= 50) barColor = "#f59e0b";

  battPercentEl.style.color = barColor;
  battBarEl.style.backgroundColor = barColor;

  // Calibrated Current & Solar Status
  const amps = rawAmps - zeroOffsetAmps;
  const watts = volts * amps;
  currentValEl.textContent = `I: ${amps.toFixed(2)} A`;
  powerValEl.textContent = `P: ${watts.toFixed(2)} W`;

  solarStatusEl.className = "solar-badge";
  if (amps < -0.02) {
    solarStatusEl.textContent = "SOLAR CHARGING ⚡";
    solarStatusEl.classList.add("charging");
  } else if (amps > 0.05) {
    solarStatusEl.textContent = "DISCHARGING (LOAD)";
    solarStatusEl.classList.add("discharging");
  } else {
    solarStatusEl.textContent = "SOLAR: STANDBY";
    solarStatusEl.classList.add("standby");
  }
}

// ---------------- Web Bluetooth (BLE / HM-10 / JDY-31) ----------------
btnBleConnect.addEventListener("click", async () => {
  if (!navigator.bluetooth) {
    alert("Web Bluetooth is not supported in this browser. Use Chrome/Edge or BT COM (9600).");
    return;
  }

  try {
    logMessage("Scanning for Bluetooth modules...");
    bleDevice = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: [
        "0000ffe0-0000-1000-8000-00805f9b34fb", // HM-10 / JDY-31 / AT-09 UART
        "6e400001-b5a3-f393-e0a9-e50e24dcca9e"  // Nordic UART Service
      ]
    });

    bleDevice.addEventListener("gattserverdisconnected", () => {
      bleTxChar = null;
      setConnectedState("DISCONNECTED", false);
      logMessage("Bluetooth disconnected");
    });

    const server = await bleDevice.gatt.connect();
    const services = await server.getPrimaryServices();

    let notifyChar = null;
    for (const service of services) {
      const chars = await service.getCharacteristics();
      for (const ch of chars) {
        if (!bleTxChar && (ch.properties.write || ch.properties.writeWithoutResponse)) {
          bleTxChar = ch;
        }
        if (!notifyChar && ch.properties.notify) {
          notifyChar = ch;
        }
      }
    }

    if (!bleTxChar) {
      throw new Error("No writable UART characteristic found on device");
    }

    if (notifyChar) {
      await notifyChar.startNotifications();
      notifyChar.addEventListener("characteristicvaluechanged", (e) => {
        const text = new TextDecoder().decode(e.target.value);
        processIncomingChunk(text);
      });
    }

    setConnectedState(`BLE: ${bleDevice.name || "Connected"}`, true);
    logMessage(`Connected to ${bleDevice.name || "BLE Device"}`);
  } catch (err) {
    logMessage(`BLE error: ${err.message}`);
  }
});

// ---------------- Web Serial (BT COM / USB 9600 baud) ----------------
btnSerialConnect.addEventListener("click", async () => {
  if (!("serial" in navigator)) {
    alert("Web Serial is not supported in this browser. Use Chrome/Edge on Desktop or Android OTG.");
    return;
  }

  try {
    serialPort = await navigator.serial.requestPort();
    await serialPort.open({ baudRate: 9600 });
    serialWriter = serialPort.writable.getWriter();
    setConnectedState("SERIAL 9600 CONNECTED", true);
    logMessage("Serial port opened at 9600 baud");

    const decoder = new TextDecoderStream();
    serialPort.readable.pipeTo(decoder.writable);
    const reader = decoder.readable.getReader();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) processIncomingChunk(value);
    }
  } catch (err) {
    setConnectedState("DISCONNECTED", false);
    logMessage(`Serial closed: ${err.message}`);
  }
});

// ---------------- Controls & Speed ----------------
function setSpeedGear(gear) {
  const g = Math.max(0, Math.min(9, parseInt(gear, 10)));
  speedSlider.value = g;
  speedLabel.innerHTML = `SPEED: <strong>${g}</strong> (PWM ${PWM_MAP[g]})`;
  gearButtons.forEach((btn) => {
    btn.classList.toggle("active", parseInt(btn.dataset.gear, 10) === g);
  });
  sendCommand(String(g));
}

speedSlider.addEventListener("input", (e) => {
  setSpeedGear(e.target.value);
});

gearButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    setSpeedGear(btn.dataset.gear);
  });
});

driveButtons.forEach((btn) => {
  const cmd = btn.dataset.cmd;

  btn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    btn.setPointerCapture(e.pointerId);
    btn.classList.add("active");
    if (navigator.vibrate) navigator.vibrate(25);
    sendCommand(cmd);
  });

  const releaseHandler = (e) => {
    if (!btn.classList.contains("active")) return;
    btn.classList.remove("active");
    if (chkHoldMode.checked) {
      sendCommand("S");
    }
  };

  btn.addEventListener("pointerup", releaseHandler);
  btn.addEventListener("pointercancel", releaseHandler);
});

btnStop.addEventListener("click", () => {
  driveButtons.forEach((b) => b.classList.remove("active"));
  if (navigator.vibrate) navigator.vibrate(40);
  sendCommand("S");
});

// Battery Profile & Zero A1 Offset
btnBattProfile.addEventListener("click", () => {
  activeProfileIdx = (activeProfileIdx + 1) % BATTERY_PROFILES.length;
  btnBattProfile.textContent = BATTERY_PROFILES[activeProfileIdx].name;
  updateTelemetry(lastVolts, lastRawAmps);
});

btnZeroCurrent.addEventListener("click", () => {
  zeroOffsetAmps = lastRawAmps;
  updateTelemetry(lastVolts, lastRawAmps);
  logMessage(`Zero offset calibrated: ${zeroOffsetAmps.toFixed(2)} A`);
});

// Keyboard WASD / Arrow Support
const activeKeys = new Set();
window.addEventListener("keydown", (e) => {
  if (activeKeys.has(e.code)) return;
  activeKeys.add(e.code);

  const key = e.key.toLowerCase();
  if (key === "w" || e.key === "ArrowUp") sendCommand("F");
  else if (key === "s" || e.key === "ArrowDown") sendCommand("B");
  else if (key === "a" || e.key === "ArrowLeft") sendCommand("L");
  else if (key === "d" || e.key === "ArrowRight") sendCommand("R");
  else if (e.code === "Space") {
    e.preventDefault();
    sendCommand("S");
  } else if (key >= "0" && key <= "9") {
    setSpeedGear(key);
  }
});

window.addEventListener("keyup", (e) => {
  activeKeys.delete(e.code);
  const key = e.key.toLowerCase();
  if (["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(key)) {
    if (chkHoldMode.checked) sendCommand("S");
  }
});
