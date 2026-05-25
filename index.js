const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 5000;

// Coordinates representing a driving loop in Bangalore, India (Channasandra / Whitefield)
const BANGALORE_ROUTE = [
  { lat: 12.983995, lng: 77.761012, name: "MVJ College of Engineering" },
  { lat: 12.988012, lng: 77.765034, name: "Channasandra Main Road" },
  { lat: 12.993021, lng: 77.771043, name: "Tirumala Layout Entrance" },
  { lat: 12.981045, lng: 77.779032, name: "Channasandra Metro Depot" },
  { lat: 12.972034, lng: 77.758043, name: "Hope Farm Junction Metro" },
  { lat: 12.983021, lng: 77.747012, name: "ITPL / GR Tech Park" },
  { lat: 12.986043, lng: 77.752043, name: "Whitefield Main Road" },
  { lat: 12.983995, lng: 77.761012, name: "MVJ College of Engineering" }
];

// Current State variables
let vehicleState = {
  id: "MH-12-SF-4882",
  driverName: "Sharat S Y",
  status: "PARKED", // PARKED, DRIVING, IDLING, REFUELING, THEFT_ALERT
  speed: 0,
  latitude: BANGALORE_ROUTE[0].lat,
  longitude: BANGALORE_ROUTE[0].lng,
  currentLocationName: BANGALORE_ROUTE[0].name,
  fuelCapacity: 80.0, // Liters
  fuelLevel: 62.4,    // Liters
  fuelPercentage: 78,
  totalDistance: 12450.6, // km
  tripDistance: 0.0,      // km
  averageConsumption: 8.5, // Liters / 100km
  instantConsumption: 0.0, // Liters / Hour
  engineTemp: 82, // C
  theftAlertSensitivity: 1.5, // threshold in Liters for sudden drop
  isSirenActive: false
};

// Logs lists
let telemetryHistory = [];
let fuelAddedHistory = [
  { id: "refuel-1", timestamp: new Date(Date.now() - 86400000 * 2).toISOString(), litersAdded: 45.2, cost: 4200, location: "Bharat Petroleum, Channasandra" },
  { id: "refuel-2", timestamp: new Date(Date.now() - 86400000).toISOString(), litersAdded: 38.0, cost: 3550, location: "HP Hope Farm, Whitefield" }
];
let alerts = [
  { id: "alert-init", timestamp: new Date(Date.now() - 3600000 * 4).toISOString(), type: "INFO", message: "Vehicle ignition ON", fuelLevel: 62.4, location: "Channasandra" }
];

// Simulation Controls
let routeIndex = 0;
let interpolatingProgress = 0;
let simulationInterval = null;
let theftInterval = null;
let refuelInterval = null;

// Send telemetry to all connected clients
function broadcastTelemetry() {
  const payload = JSON.stringify({
    type: "TELEMETRY",
    data: vehicleState,
    historyCount: telemetryHistory.length,
    alertsCount: alerts.length
  });
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

// Send alerts to all connected clients
function broadcastAlert(alert) {
  const payload = JSON.stringify({
    type: "ALERT",
    data: alert
  });
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

// Real-Time Theft Detection Logic
let lastFuelReading = vehicleState.fuelLevel;
let fuelDropWindow = [];

function checkTheftThreat(newLevel) {
  const timestamp = Date.now();
  fuelDropWindow.push({ timestamp, fuelLevel: newLevel });
  
  // Keep only last 10 seconds of data
  fuelDropWindow = fuelDropWindow.filter(item => timestamp - item.timestamp <= 10000);
  
  if (fuelDropWindow.length > 2) {
    const earliest = fuelDropWindow[0];
    const latest = fuelDropWindow[fuelDropWindow.length - 1];
    const fuelLoss = earliest.fuelLevel - latest.fuelLevel;
    
    // Theft Trigger Condition: Rapid drop when parked or idling
    if (fuelLoss >= vehicleState.theftAlertSensitivity && (vehicleState.status === "PARKED" || vehicleState.status === "IDLING")) {
      if (vehicleState.status !== "THEFT_ALERT") {
        vehicleState.status = "THEFT_ALERT";
        vehicleState.isSirenActive = true;
        
        const theftAlert = {
          id: "theft-" + Date.now(),
          timestamp: new Date().toISOString(),
          type: "CRITICAL",
          message: `FUEL THEFT DETECTED! Lost ${fuelLoss.toFixed(1)}L in 10s`,
          fuelLevel: newLevel,
          location: vehicleState.currentLocationName,
          coordinates: { lat: vehicleState.latitude, lng: vehicleState.longitude }
        };
        
        alerts.unshift(theftAlert);
        broadcastAlert(theftAlert);
        console.warn("⚠️ THEFT DETECTED:", theftAlert.message);
      }
    }
  }
}

// Setup background simulation tick (Runs every 1 second)
function startSimulation() {
  if (simulationInterval) return;

  simulationInterval = setInterval(() => {
    // If not driving or idling, do nothing or tick battery
    if (vehicleState.status === "THEFT_ALERT") {
      // Alarm is active, fuel is dropping if theft is active
      broadcastTelemetry();
      return;
    }

    if (vehicleState.status === "PARKED") {
      vehicleState.speed = 0;
      vehicleState.instantConsumption = 0;
      broadcastTelemetry();
      return;
    }

    if (vehicleState.status === "IDLING") {
      vehicleState.speed = 0;
      vehicleState.instantConsumption = 0.8; // Liters/Hour
      vehicleState.fuelLevel = Math.max(0, vehicleState.fuelLevel - (0.8 / 3600));
      vehicleState.fuelPercentage = Math.round((vehicleState.fuelLevel / vehicleState.fuelCapacity) * 100);
      checkTheftThreat(vehicleState.fuelLevel);
      broadcastTelemetry();
      return;
    }

    if (vehicleState.status === "DRIVING") {
      // Simulate Driving Mechanics
      vehicleState.speed = Math.floor(45 + Math.random() * 25); // 45 - 70 km/h
      
      // Calculate realistic dynamic consumption (dependent on speed)
      // Base usage + speed drag component
      const dragFactor = (vehicleState.speed * vehicleState.speed) / 2500;
      vehicleState.instantConsumption = (4.2 + 3.8 * dragFactor); // Liters/Hour
      
      // Reduce fuel level based on consumption per second
      // Instant consumption is per hour, so divide by 3600
      const fuelConsumedSec = (vehicleState.instantConsumption / 3600);
      vehicleState.fuelLevel = Math.max(0, vehicleState.fuelLevel - fuelConsumedSec);
      vehicleState.fuelPercentage = Math.round((vehicleState.fuelLevel / vehicleState.fuelCapacity) * 100);
      
      // Calculate distances
      const distanceSec = (vehicleState.speed / 3600); // km per second
      vehicleState.tripDistance += distanceSec;
      vehicleState.totalDistance += distanceSec;
      
      // Check for low fuel alert
      if (vehicleState.fuelLevel < 10.0 && !alerts.some(a => a.type === "WARNING" && Date.now() - new Date(a.timestamp).getTime() < 300000)) {
        const lowFuelAlert = {
          id: "low-fuel-" + Date.now(),
          timestamp: new Date().toISOString(),
          type: "WARNING",
          message: "Critical Warning: Fuel Level Low (< 10L)",
          fuelLevel: vehicleState.fuelLevel,
          location: vehicleState.currentLocationName
        };
        alerts.unshift(lowFuelAlert);
        broadcastAlert(lowFuelAlert);
      }

      // Interpolate GPS coordinates along the route
      interpolatingProgress += 0.05; // speed along route nodes
      if (interpolatingProgress >= 1) {
        interpolatingProgress = 0;
        routeIndex = (routeIndex + 1) % BANGALORE_ROUTE.length;
      }
      
      const currentNode = BANGALORE_ROUTE[routeIndex];
      const nextNode = BANGALORE_ROUTE[(routeIndex + 1) % BANGALORE_ROUTE.length];
      
      vehicleState.latitude = currentNode.lat + (nextNode.lat - currentNode.lat) * interpolatingProgress;
      vehicleState.longitude = currentNode.lng + (nextNode.lng - currentNode.lng) * interpolatingProgress;
      vehicleState.currentLocationName = currentNode.name;

      // Add to telemetry log (keep max 100 elements for charts)
      telemetryHistory.push({
        timestamp: new Date().toLocaleTimeString(),
        fuelLevel: parseFloat(vehicleState.fuelLevel.toFixed(2)),
        speed: vehicleState.speed,
        instantConsumption: parseFloat(vehicleState.instantConsumption.toFixed(2))
      });
      if (telemetryHistory.length > 60) telemetryHistory.shift();

      broadcastTelemetry();
    }
  }, 1000);
}

// REST Endpoints
app.get('/api/telemetry', (req, res) => {
  res.json(vehicleState);
});

app.get('/api/history', (req, res) => {
  res.json({
    telemetry: telemetryHistory,
    refuels: fuelAddedHistory
  });
});

app.get('/api/alerts', (req, res) => {
  res.json(alerts);
});

app.post('/api/config', (req, res) => {
  const { theftSensitivity, driverName } = req.body;
  if (theftSensitivity !== undefined) vehicleState.theftAlertSensitivity = parseFloat(theftSensitivity);
  if (driverName !== undefined) vehicleState.driverName = driverName;
  res.json({ success: true, vehicleState });
});

app.post('/api/simulate/drive', (req, res) => {
  const { status } = req.body; // PARKED, DRIVING, IDLING
  if (["PARKED", "DRIVING", "IDLING"].includes(status)) {
    vehicleState.status = status;
    
    // Clear sirens and reset theft states if moving out of theft alert
    if (status === "DRIVING" && vehicleState.isSirenActive) {
      vehicleState.isSirenActive = false;
    }

    // Add info log
    const alert = {
      id: "ignition-" + Date.now(),
      timestamp: new Date().toISOString(),
      type: "INFO",
      message: `Vehicle changed status to: ${status}`,
      fuelLevel: vehicleState.fuelLevel,
      location: vehicleState.currentLocationName
    };
    alerts.unshift(alert);
    broadcastAlert(alert);
    broadcastTelemetry();
    res.json({ success: true, status });
  } else {
    res.status(400).json({ error: "Invalid status" });
  }
});

// Trigger Simulated Fuel Refilling Event
app.post('/api/simulate/refuel', (req, res) => {
  if (refuelInterval || theftInterval) {
    return res.status(400).json({ error: "Another simulation is active" });
  }

  const prevStatus = vehicleState.status;
  vehicleState.status = "REFUELING";
  vehicleState.speed = 0;
  vehicleState.instantConsumption = 0;

  const fuelToFill = 30; // Fill up 30 Liters
  const targetFuel = Math.min(vehicleState.fuelCapacity, vehicleState.fuelLevel + fuelToFill);
  const startFuel = vehicleState.fuelLevel;
  let filled = 0;

  console.log(`⚡ Simulation: Fuel refilling started. Target: ${targetFuel.toFixed(1)}L`);

  refuelInterval = setInterval(() => {
    const refillStep = 3.0; // Liters per second refill speed
    vehicleState.fuelLevel = Math.min(targetFuel, vehicleState.fuelLevel + refillStep);
    vehicleState.fuelPercentage = Math.round((vehicleState.fuelLevel / vehicleState.fuelCapacity) * 100);
    
    broadcastTelemetry();

    if (vehicleState.fuelLevel >= targetFuel) {
      clearInterval(refuelInterval);
      refuelInterval = null;
      vehicleState.status = prevStatus === "REFUELING" ? "PARKED" : prevStatus;
      
      const realFilledAmount = targetFuel - startFuel;
      
      const refuelRecord = {
        id: "refuel-" + Date.now(),
        timestamp: new Date().toISOString(),
        litersAdded: parseFloat(realFilledAmount.toFixed(1)),
        cost: Math.round(realFilledAmount * 93.5), // Rs 93.5 per Liter
        location: vehicleState.currentLocationName
      };

      fuelAddedHistory.unshift(refuelRecord);
      
      const alert = {
        id: "refuel-alert-" + Date.now(),
        timestamp: new Date().toISOString(),
        type: "SUCCESS",
        message: `Successfully refueled: added ${realFilledAmount.toFixed(1)} Liters`,
        fuelLevel: vehicleState.fuelLevel,
        location: vehicleState.currentLocationName
      };
      
      alerts.unshift(alert);
      broadcastAlert(alert);
      broadcastTelemetry();
      console.log("⚡ Simulation: Refueling complete.");
    }
  }, 1000);

  res.json({ success: true, message: "Refueling simulation started" });
});

// Trigger Simulated Fuel Theft Event
app.post('/api/simulate/theft', (req, res) => {
  if (theftInterval || refuelInterval) {
    return res.status(400).json({ error: "Another simulation is active" });
  }

  // Force vehicle to be PARKED for theft simulation
  vehicleState.status = "PARKED";
  vehicleState.speed = 0;
  vehicleState.instantConsumption = 0;
  broadcastTelemetry();

  let elapsedSec = 0;
  const siphonSpeed = 2.5; // Liters drained per second

  console.log("⚡ Simulation: Fuel theft siphoning started...");

  theftInterval = setInterval(() => {
    elapsedSec++;
    vehicleState.fuelLevel = Math.max(0, vehicleState.fuelLevel - siphonSpeed);
    vehicleState.fuelPercentage = Math.round((vehicleState.fuelLevel / vehicleState.fuelCapacity) * 100);
    
    // Evaluate theft conditions inside the main detector
    checkTheftThreat(vehicleState.fuelLevel);
    broadcastTelemetry();

    if (elapsedSec >= 8 || vehicleState.fuelLevel <= 0) {
      clearInterval(theftInterval);
      theftInterval = null;
      console.log("⚡ Simulation: Fuel theft siphoning ended.");
    }
  }, 1000);

  res.json({ success: true, message: "Theft simulation siphoning started" });
});

// Reset Alerts / Silencer
app.post('/api/alerts/silence', (req, res) => {
  vehicleState.isSirenActive = false;
  if (vehicleState.status === "THEFT_ALERT") {
    vehicleState.status = "PARKED";
  }
  broadcastTelemetry();
  res.json({ success: true, vehicleState });
});

// Start IoT simulator thread
startSimulation();

wss.on('connection', (ws) => {
  console.log("🔌 Dashboard frontend connected via WebSockets");
  // Send initial state upon connection
  ws.send(JSON.stringify({
    type: "INIT",
    data: vehicleState,
    history: telemetryHistory,
    refuels: fuelAddedHistory,
    alerts: alerts
  }));
});

server.listen(PORT, () => {
  console.log(`🚀 Smart Fuel Dashboard API Server running on port ${PORT}`);
});
