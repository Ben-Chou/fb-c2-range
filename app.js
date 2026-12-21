/* Funhang FB-C2 (EB-C2) 電動腳踏車續航估算 & 地圖整合 */

(() => {
  "use strict";

  // 13S 鋰電池 (NMC) 靜止開路電壓 (OCV) 與電量百分比對照表
  // Funhang FB-C2 原廠：48V 7.8Ah (374.4Wh)，滿電 54.6V，硬斷電 39.0V
  const OCV_TABLE_13S = [
    { soc: 0, v: 39.00 },
    { soc: 5, v: 41.86 },
    { soc: 10, v: 43.55 },
    { soc: 15, v: 44.59 },
    { soc: 20, v: 45.50 },
    { soc: 25, v: 46.15 },
    { soc: 30, v: 46.67 },
    { soc: 35, v: 47.06 },
    { soc: 40, v: 47.45 },
    { soc: 45, v: 47.84 },
    { soc: 50, v: 48.23 },
    { soc: 55, v: 48.62 },
    { soc: 60, v: 49.14 },
    { soc: 65, v: 49.66 },
    { soc: 70, v: 50.18 },
    { soc: 75, v: 50.83 },
    { soc: 80, v: 51.48 },
    { soc: 85, v: 52.13 },
    { soc: 90, v: 52.78 },
    { soc: 95, v: 53.69 },
    { soc: 100, v: 54.60 },
  ];

  // Funhang FB-C2 預設物理參數
  const BIKE_SPECS = {
    name: "Funhang FB-C2",
    nominalVoltage: 48,
    defaultAh: 7.8,
    defaultWh: 374.4,
    bikeWeightKg: 28.6, // 63 lbs
    baseTotalWeightKg: 103.6, // 28.6 + 75 kg
    climbEfficiency: 0.72, // 輪轂馬達爬坡綜合效率
    descentCredit: 0.35, // 下坡少出力的節能折抵（非動能回收）
  };

  // 不同騎乘模式的基準耗電 (Wh/km，以 103.6kg 總重、平路、20-30°C、無風計算)
  const RIDE_MODES = {
    throttle: { label: "純電門", short: "純電門", whPerKm: 12.5, speedKmh: 28 },
    pasHigh: { label: "PAS 4–5 高輔助", short: "PAS 4–5", whPerKm: 9.5, speedKmh: 25 },
    pasMid: { label: "PAS 2–3 中輔助", short: "PAS 2–3", whPerKm: 6.8, speedKmh: 21 },
    pasLow: { label: "PAS 1 省電", short: "PAS 1", whPerKm: 4.8, speedKmh: 17 },
  };

  const STORAGE_KEY = "funhang_fbc2_state_v1";
  const LOGS_KEY = "funhang_fbc2_logs_v1";
  const KM_TO_MI = 0.621371;
  const M_TO_FT = 3.28084;

  const state = {
    voltage: 49.2,
    sagMode: "0",
    sagCustom: 1.5,
    mode: "pasMid",
    riderWeightKg: 75,
    tempFactor: 1.0,
    windFactor: 1.0,
    reservePct: 10,
    batteryPreset: "7.8",
    customWh: 374.4,
    sohPct: 95,
    cutoffV: 40.0,
    calibrationFactor: 1.0,
    unit: "km",
    roundTrip: false,
    showRangeCircle: true,
    pickMode: "dest", // "origin" | "dest"
    mapEngine: "osm", // "osm" | "google"
    googleApiKey: "",
    origin: null, // { lat, lng, label }
    dest: null, // { lat, lng, label }
    route: null, // { distanceKm, climbM, descentM, durationMin, path: [{lat,lng}], source }
  };

  // Map runtime references
  let leafletMap = null;
  let leafletOriginMarker = null;
  let leafletDestMarker = null;
  let leafletRouteLine = null;
  let leafletRangeCircle = null;

  let googleMap = null;
  let googleLoaded = false;
  let googleOriginMarker = null;
  let googleDestMarker = null;
  let googleRouteRenderer = null;
  let googleRangeCircle = null;
  let googleOriginAuto = null;
  let googleDestAuto = null;

  // ---------- 電池與物理公式 ----------

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function voltageToSoc(voltage) {
    if (voltage <= OCV_TABLE_13S[0].v) return 0;
    const last = OCV_TABLE_13S[OCV_TABLE_13S.length - 1];
    if (voltage >= last.v) return 100;

    for (let i = 0; i < OCV_TABLE_13S.length - 1; i++) {
      const p1 = OCV_TABLE_13S[i];
      const p2 = OCV_TABLE_13S[i + 1];
      if (voltage >= p1.v && voltage <= p2.v) {
        const ratio = (voltage - p1.v) / (p2.v - p1.v);
        return p1.soc + ratio * (p2.soc - p1.soc);
      }
    }
    return 0;
  }

  function socToVoltage(soc) {
    const clamped = clamp(soc, 0, 100);
    for (let i = 0; i < OCV_TABLE_13S.length - 1; i++) {
      const p1 = OCV_TABLE_13S[i];
      const p2 = OCV_TABLE_13S[i + 1];
      if (clamped >= p1.soc && clamped <= p2.soc) {
        const ratio = (clamped - p1.soc) / (p2.soc - p1.soc);
        return p1.v + ratio * (p2.v - p1.v);
      }
    }
    return OCV_TABLE_13S[0].v;
  }

  function getBatteryWh() {
    if (state.batteryPreset === "custom") {
      return clamp(Number(state.customWh) || BIKE_SPECS.defaultWh, 100, 2000);
    }
    const ah = Number(state.batteryPreset) || BIKE_SPECS.defaultAh;
    return BIKE_SPECS.nominalVoltage * ah;
  }

  function getSagOffset() {
    if (state.sagMode === "custom") {
      return clamp(Number(state.sagCustom) || 0, 0, 6);
    }
    return Number(state.sagMode) || 0;
  }

  function getEffectiveWhPerKm(modeKey) {
    const mode = RIDE_MODES[modeKey] || RIDE_MODES.pasMid;
    const totalWeight = BIKE_SPECS.bikeWeightKg + clamp(state.riderWeightKg, 30, 160);
    const weightFactor = 0.5 + 0.5 * (totalWeight / BIKE_SPECS.baseTotalWeightKg);
    return mode.whPerKm * weightFactor * state.windFactor * state.calibrationFactor;
  }

  function getBatteryStatus() {
    const restingV = clamp(state.voltage + getSagOffset(), 38, 55);
    const rawSoc = voltageToSoc(restingV);
    const cutoffSoc = voltageToSoc(state.cutoffV);
    const effectiveMaxWh = getBatteryWh() * (state.sohPct / 100) * state.tempFactor;

    // 以保護斷電電壓以上的電量作為真正可用總能量
    const usableTotalWh = effectiveMaxWh * ((100 - cutoffSoc) / 100);
    const remainingAbsWh = effectiveMaxWh * (Math.max(0, rawSoc - cutoffSoc) / 100);
    const reserveWh = usableTotalWh * (state.reservePct / 100);
    const usableRemainingWh = Math.max(0, remainingAbsWh - reserveWh);

    const whPerKm = getEffectiveWhPerKm(state.mode);
    const estimatedRangeKm = whPerKm > 0 ? usableRemainingWh / whPerKm : 0;
    const maxRangeKm = whPerKm > 0 ? remainingAbsWh / whPerKm : 0;

    return {
      restingV,
      rawSoc,
      cutoffSoc,
      effectiveMaxWh,
      usableTotalWh,
      remainingAbsWh,
      reserveWh,
      usableRemainingWh,
      whPerKm,
      estimatedRangeKm,
      maxRangeKm,
      cellV: restingV / 13,
    };
  }

  function computeTripEnergy(modeKey, distanceKm, climbM, descentM) {
    const baseWhPerKm = getEffectiveWhPerKm(modeKey);
    const flatEnergy = distanceKm * baseWhPerKm;
    const totalMass = BIKE_SPECS.bikeWeightKg + clamp(state.riderWeightKg, 30, 160);
    // 爬升位能：m * g * h / 3600 / η
    const climbWh = (totalMass * 9.81 * Math.max(0, climbM)) / 3600 / BIKE_SPECS.climbEfficiency;
    // 下坡折抵：最多折抵平路耗電的 40%
    const descentRawWh = (totalMass * 9.81 * Math.max(0, descentM)) / 3600;
    const descentSavings = Math.min(flatEnergy * 0.4, descentRawWh * BIKE_SPECS.descentCredit);
    return Math.max(distanceKm * 1.2, flatEnergy + climbWh - descentSavings);
  }

  function evaluateModeForRoute(modeKey, batt, route) {
    const mult = state.roundTrip ? 2 : 1;
    const distKm = route.distanceKm * mult;
    // 來回時爬升與下降皆為去程總和
    const climbM = state.roundTrip ? route.climbM + route.descentM : route.climbM;
    const descentM = state.roundTrip ? route.descentM + route.climbM : route.descentM;

    const neededWh = computeTripEnergy(modeKey, distKm, climbM, descentM);
    const remainAbsAfter = batt.remainingAbsWh - neededWh;
    const remainUsableAfter = batt.usableRemainingWh - neededWh;
    const arrivalSoc = clamp(
      batt.cutoffSoc + (remainAbsAfter / batt.effectiveMaxWh) * 100,
      0,
      100
    );
    const arrivalV = socToVoltage(arrivalSoc);
    const whPerKm = getEffectiveWhPerKm(modeKey);
    const rangeKm = whPerKm > 0 ? batt.usableRemainingWh / whPerKm : 0;

    let status = "ok";
    if (remainAbsAfter < 0) status = "bad";
    else if (remainUsableAfter < 0 || arrivalV < state.cutoffV + 1.5) status = "warn";

    return {
      modeKey,
      mode: RIDE_MODES[modeKey],
      distKm,
      climbM,
      descentM,
      neededWh,
      remainAbsAfter,
      remainUsableAfter,
      arrivalSoc,
      arrivalV,
      rangeKm,
      status,
    };
  }

  // ---------- 格式化 ----------

  function fmtDist(km, decimals = 1) {
    if (state.unit === "mi") {
      return `${(km * KM_TO_MI).toFixed(decimals)} mi`;
    }
    return `${km.toFixed(decimals)} km`;
  }

  function fmtElev(m) {
    if (state.unit === "mi") {
      return `${Math.round(m * M_TO_FT)} ft`;
    }
    return `${Math.round(m)} m`;
  }

  function fmtEff(whPerKm) {
    if (state.unit === "mi") {
      return `${(whPerKm / KM_TO_MI).toFixed(1)} Wh/mi`;
    }
    return `${whPerKm.toFixed(1)} Wh/km`;
  }

  function fmtDuration(min) {
    if (!Number.isFinite(min) || min <= 0) return "--";
    const rounded = Math.round(min);
    if (rounded < 60) return `${rounded} 分`;
    const h = Math.floor(rounded / 60);
    const m = rounded % 60;
    return m > 0 ? `${h} 小時 ${m} 分` : `${h} 小時`;
  }

  // ---------- 狀態持久化 ----------

  function saveState() {
    try {
      const toSave = { ...state };
      // 不將暫時大型路徑陣列存入 localStorage
      if (toSave.route) {
        toSave.route = { ...toSave.route, path: [] };
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave));
    } catch (_) {
      // 忽略空間限制錯誤
    }
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      Object.assign(state, parsed);
      if (state.route && state.route.distanceKm == null) {
        state.route = null;
      }
    } catch (_) {
      // 忽略解析錯誤
    }
  }

  // ---------- DOM 元素 ----------

  const el = {
    unitKmBtn: document.getElementById("unitKmBtn"),
    unitMiBtn: document.getElementById("unitMiBtn"),
    openSettingsBtn: document.getElementById("openSettingsBtn"),
    mapModeDot: document.getElementById("mapModeDot"),
    mapModeLabel: document.getElementById("mapModeLabel"),
    mapEnginePill: document.getElementById("mapEnginePill"),

    bikeSpecBadge: document.getElementById("bikeSpecBadge"),
    voltageInput: document.getElementById("voltageInput"),
    voltageSlider: document.getElementById("voltageSlider"),
    sagSelect: document.getElementById("sagSelect"),
    sagCustomInput: document.getElementById("sagCustomInput"),
    socValue: document.getElementById("socValue"),
    cellVoltageText: document.getElementById("cellVoltageText"),
    usableWhValue: document.getElementById("usableWhValue"),
    reserveNote: document.getElementById("reserveNote"),
    rangeValue: document.getElementById("rangeValue"),
    efficiencyText: document.getElementById("efficiencyText"),
    batteryBarFill: document.getElementById("batteryBarFill"),
    batteryBarReserve: document.getElementById("batteryBarReserve"),
    voltageHint: document.getElementById("voltageHint"),

    resetParamsBtn: document.getElementById("resetParamsBtn"),
    riderWeightInput: document.getElementById("riderWeightInput"),
    tempSelect: document.getElementById("tempSelect"),
    windSelect: document.getElementById("windSelect"),
    reserveInput: document.getElementById("reserveInput"),
    batteryPresetSelect: document.getElementById("batteryPresetSelect"),
    customWhField: document.getElementById("customWhField"),
    customWhInput: document.getElementById("customWhInput"),
    sohInput: document.getElementById("sohInput"),
    cutoffInput: document.getElementById("cutoffInput"),
    calibrationFactorInput: document.getElementById("calibrationFactorInput"),

    logStartV: document.getElementById("logStartV"),
    logEndV: document.getElementById("logEndV"),
    logDist: document.getElementById("logDist"),
    addLogBtn: document.getElementById("addLogBtn"),
    clearLogsBtn: document.getElementById("clearLogsBtn"),
    logSummary: document.getElementById("logSummary"),
    logList: document.getElementById("logList"),

    originInput: document.getElementById("originInput"),
    destInput: document.getElementById("destInput"),
    useGpsBtn: document.getElementById("useGpsBtn"),
    swapBtn: document.getElementById("swapBtn"),
    roundTripCheck: document.getElementById("roundTripCheck"),
    calcRouteBtn: document.getElementById("calcRouteBtn"),
    openGmapsLink: document.getElementById("openGmapsLink"),
    manualDistInput: document.getElementById("manualDistInput"),
    manualClimbInput: document.getElementById("manualClimbInput"),
    manualDescentInput: document.getElementById("manualDescentInput"),
    applyManualBtn: document.getElementById("applyManualBtn"),
    routeStatus: document.getElementById("routeStatus"),

    verdictCard: document.getElementById("verdictCard"),
    verdictIcon: document.getElementById("verdictIcon"),
    verdictTitle: document.getElementById("verdictTitle"),
    verdictDetail: document.getElementById("verdictDetail"),
    routeMetrics: document.getElementById("routeMetrics"),
    mDist: document.getElementById("mDist"),
    mElev: document.getElementById("mElev"),
    mEnergy: document.getElementById("mEnergy"),
    mRemain: document.getElementById("mRemain"),
    mArrivalV: document.getElementById("mArrivalV"),
    mDuration: document.getElementById("mDuration"),
    modeCompareWrap: document.getElementById("modeCompareWrap"),
    modeCompareBody: document.getElementById("modeCompareBody"),

    pickOriginBtn: document.getElementById("pickOriginBtn"),
    pickDestBtn: document.getElementById("pickDestBtn"),
    toggleRangeCircleBtn: document.getElementById("toggleRangeCircleBtn"),
    leafletMap: document.getElementById("leafletMap"),
    googleMap: document.getElementById("googleMap"),

    voltageChart: document.getElementById("voltageChart"),

    settingsModal: document.getElementById("settingsModal"),
    closeSettingsBtn: document.getElementById("closeSettingsBtn"),
    gmapsKeyInput: document.getElementById("gmapsKeyInput"),
    showKeyCheck: document.getElementById("showKeyCheck"),
    clearGmapsKeyBtn: document.getElementById("clearGmapsKeyBtn"),
    saveSettingsBtn: document.getElementById("saveSettingsBtn"),
  };

  // ---------- UI 更新 ----------

  function syncInputsFromState() {
    el.voltageInput.value = state.voltage.toFixed(1);
    el.voltageSlider.value = clamp(state.voltage, 39.0, 54.6).toFixed(1);
    el.sagSelect.value = state.sagMode;
    el.sagCustomInput.classList.toggle("hidden", state.sagMode !== "custom");
    el.sagCustomInput.value = state.sagCustom;

    el.riderWeightInput.value = state.riderWeightKg;
    el.tempSelect.value = String(state.tempFactor);
    el.windSelect.value = String(state.windFactor);
    el.reserveInput.value = state.reservePct;
    el.batteryPresetSelect.value = state.batteryPreset;
    el.customWhField.classList.toggle("hidden", state.batteryPreset !== "custom");
    el.customWhInput.value = state.customWh;
    el.sohInput.value = state.sohPct;
    el.cutoffInput.value = state.cutoffV;
    el.calibrationFactorInput.value = state.calibrationFactor;
    el.roundTripCheck.checked = state.roundTrip;

    el.unitKmBtn.classList.toggle("active", state.unit === "km");
    el.unitMiBtn.classList.toggle("active", state.unit === "mi");

    document.querySelectorAll(".mode-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === state.mode);
    });

    if (state.origin && state.origin.label) el.originInput.value = state.origin.label;
    if (state.dest && state.dest.label) el.destInput.value = state.dest.label;

    el.pickOriginBtn.classList.toggle("active", state.pickMode === "origin");
    el.pickDestBtn.classList.toggle("active", state.pickMode === "dest");
    el.toggleRangeCircleBtn.classList.toggle("active", state.showRangeCircle);

    const isGoogle = state.mapEngine === "google" && Boolean(state.googleApiKey);
    el.mapModeDot.classList.toggle("google", isGoogle);
    el.mapModeLabel.textContent = isGoogle ? "Google Maps 已啟用" : "地圖與 API 設定";
    el.mapEnginePill.textContent = isGoogle
      ? "Google Maps 原生模式"
      : "OSM / OSRM 免金鑰模式";
  }

  function renderVoltageChart(restingV) {
    const svg = el.voltageChart;
    const W = 640;
    const H = 210;
    const pad = { top: 20, right: 24, bottom: 34, left: 48 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const minV = 39;
    const maxV = 55;
    const xOf = (soc) => pad.left + (soc / 100) * plotW;
    const yOf = (v) => pad.top + ((maxV - v) / (maxV - minV)) * plotH;

    let grid = "";
    [40, 42, 44, 46, 48, 50, 52, 54].forEach((v) => {
      const y = yOf(v);
      grid += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#334155" stroke-dasharray="3,4" />`;
      grid += `<text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" fill="#94a3b8" font-size="11">${v}V</text>`;
    });
    [0, 20, 40, 60, 80, 100].forEach((s) => {
      const x = xOf(s);
      grid += `<line x1="${x}" y1="${pad.top}" x2="${x}" y2="${H - pad.bottom}" stroke="#263348" />`;
      grid += `<text x="${x}" y="${H - 12}" text-anchor="middle" fill="#94a3b8" font-size="11">${s}%</text>`;
    });

    const pts = OCV_TABLE_13S.map((p) => `${xOf(p.soc).toFixed(1)},${yOf(p.v).toFixed(1)}`);
    const areaPts = [
      `${xOf(0).toFixed(1)},${yOf(minV).toFixed(1)}`,
      ...pts,
      `${xOf(100).toFixed(1)},${yOf(minV).toFixed(1)}`,
    ].join(" ");

    const cutoffY = yOf(state.cutoffV);
    const curSoc = voltageToSoc(restingV);
    const curX = xOf(curSoc);
    const curY = yOf(clamp(restingV, minV, maxV));

    svg.innerHTML = `
      <defs>
        <linearGradient id="curveGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.35" />
          <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.02" />
        </linearGradient>
      </defs>
      ${grid}
      <line x1="${pad.left}" y1="${cutoffY}" x2="${W - pad.right}" y2="${cutoffY}" stroke="#ef4444" stroke-width="1.5" stroke-dasharray="6,4" />
      <text x="${W - pad.right - 4}" y="${cutoffY - 5}" text-anchor="end" fill="#f87171" font-size="10">斷電保護 ${state.cutoffV.toFixed(1)}V</text>
      <polygon points="${areaPts}" fill="url(#curveGrad)" />
      <polyline points="${pts.join(" ")}" fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-linejoin="round" />
      <line x1="${curX}" y1="${pad.top}" x2="${curX}" y2="${H - pad.bottom}" stroke="#22c55e" stroke-width="1.3" stroke-dasharray="4,3" />
      <circle cx="${curX}" cy="${curY}" r="6" fill="#22c55e" stroke="#fff" stroke-width="2" />
      <text x="${clamp(curX, pad.left + 58, W - pad.right - 58)}" y="${Math.max(pad.top + 14, curY - 11)}" text-anchor="middle" fill="#4ade80" font-size="11.5" font-weight="700">
        目前 ${restingV.toFixed(1)}V (${Math.round(curSoc)}%)
      </text>
    `;
  }

  function updateGoogleMapsLink() {
    if (state.origin && state.dest) {
      const url = `https://www.google.com/maps/dir/?api=1&origin=${state.origin.lat},${state.origin.lng}&destination=${state.dest.lat},${state.dest.lng}&travelmode=bicycling`;
      el.openGmapsLink.href = url;
      el.openGmapsLink.classList.remove("disabled");
    } else {
      el.openGmapsLink.href = "#";
      el.openGmapsLink.classList.add("disabled");
    }
  }

  function renderVerdict(batt) {
    const card = el.verdictCard;
    card.classList.remove("status-ok", "status-warn", "status-bad");

    if (!state.route || !(state.route.distanceKm > 0)) {
      el.verdictIcon.textContent = "🧭";
      el.verdictTitle.textContent = "尚未設定目標路線";
      el.verdictDetail.textContent = "輸入起終點、點擊地圖或手動輸入距離，立即計算目前電壓能不能騎到。";
      el.routeMetrics.classList.add("hidden");
      el.modeCompareWrap.classList.add("hidden");
      return;
    }

    const res = evaluateModeForRoute(state.mode, batt, state.route);
    card.classList.add(`status-${res.status}`);

    const tripLabel = state.roundTrip ? "來回" : "單程";
    const speed = RIDE_MODES[state.mode].speedKmh;
    const estMin = state.route.durationMin
      ? state.route.durationMin * (state.roundTrip ? 2 : 1)
      : (res.distKm / speed) * 60;

    if (res.status === "ok") {
      const extraKm = res.remainUsableAfter / batt.whPerKm;
      el.verdictIcon.textContent = "✅";
      el.verdictTitle.textContent = `可以到達！（${tripLabel}）`;
      el.verdictDetail.textContent = `以「${res.mode.label}」騎乘，扣除安全保留後仍剩餘約 ${Math.round(res.remainUsableAfter)} Wh（還可多騎約 ${fmtDist(extraKm)}）。`;
    } else if (res.status === "warn") {
      el.verdictIcon.textContent = "⚠️";
      el.verdictTitle.textContent = `勉強可達，建議省電（${tripLabel}）`;
      el.verdictDetail.textContent = `抵達時電量會進入保留區或接近低壓保護（約 ${res.arrivalV.toFixed(1)}V），遇上坡或逆風可能斷電，建議調低助力段數。`;
    } else {
      const deficitWh = Math.abs(res.remainAbsAfter);
      const deficitKm = deficitWh / batt.whPerKm;
      const altOk = Object.keys(RIDE_MODES).find(
        (mk) => evaluateModeForRoute(mk, batt, state.route).status !== "bad"
      );
      el.verdictIcon.textContent = "❌";
      el.verdictTitle.textContent = `電量不足，無法到達（${tripLabel}）`;
      el.verdictDetail.textContent = `以「${res.mode.label}」估算缺電約 ${Math.round(deficitWh)} Wh（差約 ${fmtDist(deficitKm)}）。${
        altOk ? `若改用「${RIDE_MODES[altOk].label}」有機會抵達！` : "建議先充電再出發。"
      }`;
    }

    el.routeMetrics.classList.remove("hidden");
    el.mDist.textContent = `${fmtDist(res.distKm)} (${tripLabel})`;
    el.mElev.textContent = `↗ ${fmtElev(res.climbM)} / ↘ ${fmtElev(res.descentM)}`;
    el.mEnergy.textContent = `${Math.round(res.neededWh)} Wh`;
    el.mRemain.textContent =
      res.remainAbsAfter >= 0
        ? `${Math.round(res.arrivalSoc)}% (${Math.round(res.remainAbsAfter)} Wh)`
        : `不足 ${Math.round(Math.abs(res.remainAbsAfter))} Wh`;
    el.mArrivalV.textContent = res.remainAbsAfter >= 0 ? `≈ ${res.arrivalV.toFixed(1)} V` : `< ${state.cutoffV.toFixed(1)} V`;
    el.mDuration.textContent = fmtDuration(estMin);

    // 各模式比較表
    el.modeCompareWrap.classList.remove("hidden");
    const statusText = {
      ok: '<span class="tag tag-ok">可達</span>',
      warn: '<span class="tag tag-warn">勉強</span>',
      bad: '<span class="tag tag-bad">不足</span>',
    };
    el.modeCompareBody.innerHTML = Object.keys(RIDE_MODES)
      .map((mk) => {
        const r = evaluateModeForRoute(mk, batt, state.route);
        return `
          <tr class="${mk === state.mode ? "active-row" : ""}">
            <td>${r.mode.short}</td>
            <td>${fmtDist(r.rangeKm)}</td>
            <td>${Math.round(r.neededWh)} Wh</td>
            <td>${r.remainAbsAfter >= 0 ? r.arrivalV.toFixed(1) + "V" : "斷電"}</td>
            <td>${statusText[r.status]}</td>
          </tr>
        `;
      })
      .join("");
  }

  function updateAll() {
    const wh = getBatteryWh();
    const ah = wh / BIKE_SPECS.nominalVoltage;
    el.bikeSpecBadge.textContent = `48V · ${ah.toFixed(1)}Ah · ${wh.toFixed(1)}Wh`;

    const batt = getBatteryStatus();
    el.socValue.textContent = `${Math.round(batt.rawSoc)}%`;
    el.cellVoltageText.textContent = `單芯 ${batt.cellV.toFixed(2)}V`;
    el.usableWhValue.textContent = `${Math.round(batt.usableRemainingWh)} Wh`;
    el.reserveNote.textContent = `含保留 ${Math.round(batt.reserveWh)} Wh`;
    el.rangeValue.textContent = fmtDist(batt.estimatedRangeKm);
    el.efficiencyText.textContent = `耗電 ${fmtEff(batt.whPerKm)}`;

    el.batteryBarFill.style.width = `${clamp(batt.rawSoc, 0, 100)}%`;
    el.batteryBarReserve.style.width = `${clamp(state.reservePct + batt.cutoffSoc, 0, 60)}%`;
    if (batt.rawSoc >= 45) {
      el.batteryBarFill.style.background = "linear-gradient(90deg, #22c55e, #38bdf8)";
    } else if (batt.rawSoc >= 20) {
      el.batteryBarFill.style.background = "linear-gradient(90deg, #f59e0b, #facc15)";
    } else {
      el.batteryBarFill.style.background = "linear-gradient(90deg, #ef4444, #f97316)";
    }

    const sag = getSagOffset();
    if (sag > 0) {
      el.voltageHint.textContent = `已補償壓降 +${sag.toFixed(1)}V → 等效靜止電壓約 ${batt.restingV.toFixed(1)}V。停車休息 5 分鐘後重讀最準確。`;
    } else if (batt.restingV <= state.cutoffV + 1.5) {
      el.voltageHint.textContent = "⚠️ 已接近低壓斷電保護區（39–41.5V），大油門或上坡時可能隨時斷電。";
    } else if (batt.restingV < 45.5) {
      el.voltageHint.textContent = "電量低於 20%，進入陡降區，請盡快充電並減少全油門加速。";
    } else {
      el.voltageHint.textContent = "小提醒：騎乘中看到的電壓會因負載暫時偏低 1–3V，可於上方選擇「壓降補償」。";
    }

    renderVoltageChart(batt.restingV);
    renderVerdict(batt);
    updateGoogleMapsLink();
    updateRangeCircle(batt.estimatedRangeKm);
    saveState();
  }

  // ---------- 實測紀錄校正 ----------

  function loadLogs() {
    try {
      return JSON.parse(localStorage.getItem(LOGS_KEY) || "[]");
    } catch (_) {
      return [];
    }
  }

  function saveLogs(logs) {
    localStorage.setItem(LOGS_KEY, JSON.stringify(logs));
  }

  function renderLogs() {
    const logs = loadLogs();
    if (!logs.length) {
      el.logSummary.textContent = "";
      el.logList.innerHTML = "";
      return;
    }
    const avgWhPerKm = logs.reduce((acc, item) => acc + item.whPerKm, 0) / logs.length;
    const baseModeWhPerKm = RIDE_MODES[state.mode].whPerKm;
    const suggestedFactor = clamp(avgWhPerKm / baseModeWhPerKm, 0.5, 2.0);
    el.logSummary.innerHTML = `共 ${logs.length} 筆紀錄，平均實測耗電：<strong>${fmtEff(avgWhPerKm)}</strong> · <button type="button" id="applyCalBtn" class="btn-link">套用校正倍率 (${suggestedFactor.toFixed(2)}×)</button>`;
    const applyBtn = document.getElementById("applyCalBtn");
    if (applyBtn) {
      applyBtn.addEventListener("click", () => {
        state.calibrationFactor = Number(suggestedFactor.toFixed(2));
        syncInputsFromState();
        updateAll();
      });
    }
    el.logList.innerHTML = logs
      .slice()
      .reverse()
      .map(
        (item) => `
        <li>
          <span>${item.startV.toFixed(1)}V → ${item.endV.toFixed(1)}V · ${fmtDist(item.distKm)}</span>
          <strong>${fmtEff(item.whPerKm)}</strong>
        </li>`
      )
      .join("");
  }

  // ---------- 地圖：Leaflet (OSM/OSRM 免 API Key) ----------

  function initLeafletMap() {
    if (leafletMap) return;
    const defaultCenter = state.origin
      ? [state.origin.lat, state.origin.lng]
      : [25.033964, 121.564468]; // 預設台北，使用者可一鍵 GPS 定位

    leafletMap = L.map("leafletMap").setView(defaultCenter, 13);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors",
      maxZoom: 19,
    }).addTo(leafletMap);

    leafletMap.on("click", async (e) => {
      const point = { lat: e.latlng.lat, lng: e.latlng.lng, label: `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}` };
      if (state.pickMode === "origin") {
        state.origin = point;
        el.originInput.value = point.label;
        setPickMode("dest");
        el.routeStatus.textContent = "已設定起點，請再點地圖設定目標地點。";
      } else {
        state.dest = point;
        el.destInput.value = point.label;
        el.routeStatus.textContent = "已設定終點，正在計算路線…";
      }
      renderMapMarkers();
      updateGoogleMapsLink();
      if (state.origin && state.dest) {
        await calculateRoute();
      }
      reverseGeocodeOSM(point).then((name) => {
        if (!name) return;
        point.label = name;
        if (state.origin === point) el.originInput.value = name;
        if (state.dest === point) el.destInput.value = name;
        saveState();
      });
    });

    renderMapMarkers();
  }

  function renderMapMarkers() {
    if (state.mapEngine === "google" && googleLoaded && googleMap) {
      if (state.origin) {
        if (!googleOriginMarker) {
          googleOriginMarker = new google.maps.Marker({ map: googleMap, label: "A" });
        }
        googleOriginMarker.setPosition({ lat: state.origin.lat, lng: state.origin.lng });
      }
      if (state.dest) {
        if (!googleDestMarker) {
          googleDestMarker = new google.maps.Marker({ map: googleMap, label: "B" });
        }
        googleDestMarker.setPosition({ lat: state.dest.lat, lng: state.dest.lng });
      }
      return;
    }

    if (!leafletMap) return;
    if (state.origin) {
      if (!leafletOriginMarker) {
        leafletOriginMarker = L.marker([state.origin.lat, state.origin.lng]).addTo(leafletMap).bindPopup("起點 A");
      } else {
        leafletOriginMarker.setLatLng([state.origin.lat, state.origin.lng]);
      }
    }
    if (state.dest) {
      if (!leafletDestMarker) {
        leafletDestMarker = L.marker([state.dest.lat, state.dest.lng]).addTo(leafletMap).bindPopup("目標 B");
      } else {
        leafletDestMarker.setLatLng([state.dest.lat, state.dest.lng]);
      }
    }
  }

  function updateRangeCircle(rangeKm) {
    const radiusM = Math.max(0, rangeKm * 1000);
    if (state.mapEngine === "google" && googleLoaded && googleMap) {
      if (state.showRangeCircle && state.origin && radiusM > 0) {
        if (!googleRangeCircle) {
          googleRangeCircle = new google.maps.Circle({
            map: googleMap,
            fillColor: "#38bdf8",
            fillOpacity: 0.12,
            strokeColor: "#38bdf8",
            strokeOpacity: 0.7,
            strokeWeight: 1.5,
          });
        }
        googleRangeCircle.setCenter({ lat: state.origin.lat, lng: state.origin.lng });
        googleRangeCircle.setRadius(radiusM);
        googleRangeCircle.setMap(googleMap);
      } else if (googleRangeCircle) {
        googleRangeCircle.setMap(null);
      }
      return;
    }

    if (!leafletMap) return;
    if (state.showRangeCircle && state.origin && radiusM > 0) {
      if (!leafletRangeCircle) {
        leafletRangeCircle = L.circle([state.origin.lat, state.origin.lng], {
          radius: radiusM,
          color: "#38bdf8",
          weight: 1.5,
          fillColor: "#38bdf8",
          fillOpacity: 0.12,
        }).addTo(leafletMap);
      } else {
        leafletRangeCircle.setLatLng([state.origin.lat, state.origin.lng]);
        leafletRangeCircle.setRadius(radiusM);
      }
    } else if (leafletRangeCircle) {
      leafletMap.removeLayer(leafletRangeCircle);
      leafletRangeCircle = null;
    }
  }

  async function geocodeOSM(query) {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(query)}`;
    const resp = await fetch(url, { headers: { "Accept-Language": "zh-TW,en" } });
    if (!resp.ok) throw new Error("地址搜尋失敗");
    const data = await resp.json();
    if (!data.length) throw new Error(`找不到地點：「${query}」`);
    return {
      lat: parseFloat(data[0].lat),
      lng: parseFloat(data[0].lon),
      label: data[0].display_name.split(",").slice(0, 3).join(", "),
    };
  }

  async function reverseGeocodeOSM(pt) {
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${pt.lat}&lon=${pt.lng}`;
      const resp = await fetch(url, { headers: { "Accept-Language": "zh-TW,en" } });
      if (!resp.ok) return null;
      const data = await resp.json();
      return data.display_name ? data.display_name.split(",").slice(0, 3).join(", ") : null;
    } catch (_) {
      return null;
    }
  }

  function samplePoints(coords, maxCount = 30) {
    if (coords.length <= maxCount) return coords;
    const step = (coords.length - 1) / (maxCount - 1);
    const out = [];
    for (let i = 0; i < maxCount; i++) {
      out.push(coords[Math.round(i * step)]);
    }
    return out;
  }

  function calcClimbDescent(elevations) {
    let climb = 0;
    let descent = 0;
    for (let i = 1; i < elevations.length; i++) {
      const diff = elevations[i] - elevations[i - 1];
      // 過濾微小海拔雜訊 (< 1.5m)
      if (diff > 1.5) climb += diff;
      else if (diff < -1.5) descent += Math.abs(diff);
    }
    return { climbM: Math.round(climb), descentM: Math.round(descent) };
  }

  async function fetchOpenElevation(points) {
    const sampled = samplePoints(points, 25);
    const locStr = sampled.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join("|");
    const resp = await fetch(`https://api.open-elevation.com/api/v1/lookup?locations=${locStr}`);
    if (!resp.ok) return { climbM: 0, descentM: 0, failed: true };
    const data = await resp.json();
    if (!data.results) return { climbM: 0, descentM: 0, failed: true };
    return calcClimbDescent(data.results.map((r) => r.elevation));
  }

  async function routeWithOSRM() {
    const originText = el.originInput.value.trim();
    const destText = el.destInput.value.trim();

    if ((!state.origin || (originText && originText !== state.origin.label)) && originText) {
      el.routeStatus.textContent = "搜尋起點位置中…";
      state.origin = await geocodeOSM(originText);
    }
    if ((!state.dest || (destText && destText !== state.dest.label)) && destText) {
      el.routeStatus.textContent = "搜尋目標位置中…";
      state.dest = await geocodeOSM(destText);
    }
    if (!state.origin || !state.dest) {
      throw new Error("請先輸入起點與終點，或直接點擊地圖設定兩點。");
    }

    el.routeStatus.textContent = "正在計算單車路線…";
    const coordsStr = `${state.origin.lng},${state.origin.lat};${state.dest.lng},${state.dest.lat}`;
    const url = `https://router.project-osrm.org/route/v1/cycling/${coordsStr}?overview=full&geometries=geojson`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error("OSRM 路線服務暫時無法使用");
    const data = await resp.json();
    if (!data.routes || !data.routes.length) throw new Error("無法規劃這兩點之間的路線");

    const r = data.routes[0];
    const path = r.geometry.coordinates.map(([lng, lat]) => ({ lat, lng }));
    const distanceKm = r.distance / 1000;
    const durationMin = r.duration / 60;

    // 繪製路線
    renderMapMarkers();
    if (leafletRouteLine) leafletMap.removeLayer(leafletRouteLine);
    leafletRouteLine = L.polyline(
      path.map((p) => [p.lat, p.lng]),
      { color: "#38bdf8", weight: 5, opacity: 0.9 }
    ).addTo(leafletMap);
    leafletMap.fitBounds(leafletRouteLine.getBounds(), { padding: [36, 36] });

    // 嘗試取得海拔爬升
    el.routeStatus.textContent = "正在估算沿途爬升高度…";
    let elev = { climbM: 0, descentM: 0 };
    try {
      elev = await fetchOpenElevation(path);
    } catch (_) {
      elev = { climbM: 0, descentM: 0, failed: true };
    }

    state.route = {
      distanceKm,
      climbM: elev.climbM,
      descentM: elev.descentM,
      durationMin,
      path,
      source: "OSRM",
    };

    el.routeStatus.textContent = elev.failed
      ? "路線計算完成（海拔服務暫時無回應，目前以平路估算；可手動填入爬升公尺數）。"
      : `路線計算完成：${fmtDist(distanceKm)}，爬升 ${fmtElev(elev.climbM)} / 下降 ${fmtElev(elev.descentM)}。`;
    updateAll();
  }

  // ---------- 地圖：Google Maps 原生 API ----------

  function loadGoogleMapsScript(apiKey) {
    return new Promise((resolve, reject) => {
      if (window.google && window.google.maps) {
        googleLoaded = true;
        resolve();
        return;
      }
      const existing = document.getElementById("google-maps-sdk");
      if (existing) existing.remove();

      const script = document.createElement("script");
      script.id = "google-maps-sdk";
      script.async = true;
      script.defer = true;
      script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(
        apiKey
      )}&libraries=places&language=zh-TW`;
      script.onload = () => {
        googleLoaded = true;
        resolve();
      };
      script.onerror = () => reject(new Error("Google Maps API 載入失敗，請檢查 API Key 與網路設定。"));
      document.head.appendChild(script);
    });
  }

  async function initGoogleMap() {
    if (!state.googleApiKey) return;
    await loadGoogleMapsScript(state.googleApiKey);

    if (!googleMap) {
      const center = state.origin
        ? { lat: state.origin.lat, lng: state.origin.lng }
        : { lat: 25.033964, lng: 121.564468 };
      googleMap = new google.maps.Map(el.googleMap, {
        center,
        zoom: 13,
        mapTypeControl: true,
        streetViewControl: false,
      });

      const bikeLayer = new google.maps.BicyclingLayer();
      bikeLayer.setMap(googleMap);

      googleRouteRenderer = new google.maps.DirectionsRenderer({
        map: googleMap,
        suppressMarkers: true,
        polylineOptions: { strokeColor: "#38bdf8", strokeWeight: 5, strokeOpacity: 0.9 },
      });

      googleMap.addListener("click", (e) => {
        const pt = {
          lat: e.latLng.lat(),
          lng: e.latLng.lng(),
          label: `${e.latLng.lat().toFixed(5)}, ${e.latLng.lng().toFixed(5)}`,
        };
        if (state.pickMode === "origin") {
          state.origin = pt;
          el.originInput.value = pt.label;
          setPickMode("dest");
        } else {
          state.dest = pt;
          el.destInput.value = pt.label;
        }
        renderMapMarkers();
        updateGoogleMapsLink();
        if (state.origin && state.dest) calculateRoute();
      });

      if (google.maps.places && google.maps.places.Autocomplete) {
        googleOriginAuto = new google.maps.places.Autocomplete(el.originInput);
        googleDestAuto = new google.maps.places.Autocomplete(el.destInput);
        googleOriginAuto.addListener("place_changed", () => {
          const place = googleOriginAuto.getPlace();
          if (place.geometry) {
            state.origin = {
              lat: place.geometry.location.lat(),
              lng: place.geometry.location.lng(),
              label: place.formatted_address || place.name || el.originInput.value,
            };
            googleMap.panTo(state.origin);
            renderMapMarkers();
            updateAll();
          }
        });
        googleDestAuto.addListener("place_changed", () => {
          const place = googleDestAuto.getPlace();
          if (place.geometry) {
            state.dest = {
              lat: place.geometry.location.lat(),
              lng: place.geometry.location.lng(),
              label: place.formatted_address || place.name || el.destInput.value,
            };
            renderMapMarkers();
            if (state.origin) calculateRoute();
          }
        });
      }
    }
    renderMapMarkers();
    updateAll();
  }

  function routeWithGoogleMaps() {
    return new Promise((resolve, reject) => {
      const directionsService = new google.maps.DirectionsService();
      const originVal =
        state.origin && (!el.originInput.value.trim() || el.originInput.value.trim() === state.origin.label)
          ? { lat: state.origin.lat, lng: state.origin.lng }
          : el.originInput.value.trim();
      const destVal =
        state.dest && (!el.destInput.value.trim() || el.destInput.value.trim() === state.dest.label)
          ? { lat: state.dest.lat, lng: state.dest.lng }
          : el.destInput.value.trim();

      if (!originVal || !destVal) {
        reject(new Error("請輸入起點與目標地點，或直接點擊地圖。"));
        return;
      }

      const tryRequest = (travelMode) => {
        directionsService.route(
          { origin: originVal, destination: destVal, travelMode },
          (result, status) => {
            if (status === "ZERO_RESULTS" && travelMode === google.maps.TravelMode.BICYCLING) {
              tryRequest(google.maps.TravelMode.DRIVING);
              return;
            }
            if (status !== "OK") {
              reject(new Error(`Google Directions 失敗：${status}`));
              return;
            }

            googleRouteRenderer.setDirections(result);
            const leg = result.routes[0].legs[0];
            state.origin = {
              lat: leg.start_location.lat(),
              lng: leg.start_location.lng(),
              label: leg.start_address,
            };
            state.dest = {
              lat: leg.end_location.lat(),
              lng: leg.end_location.lng(),
              label: leg.end_address,
            };
            el.originInput.value = leg.start_address;
            el.destInput.value = leg.end_address;
            renderMapMarkers();

            const distanceKm = leg.distance.value / 1000;
            const durationMin = leg.duration.value / 60;
            const path = result.routes[0].overview_path;

            const elevService = new google.maps.ElevationService();
            elevService.getElevationAlongPath({ path, samples: 40 }, (elevResults, elevStatus) => {
              let elev = { climbM: 0, descentM: 0 };
              if (elevStatus === "OK" && elevResults) {
                elev = calcClimbDescent(elevResults.map((r) => r.elevation));
              }
              state.route = {
                distanceKm,
                climbM: elev.climbM,
                descentM: elev.descentM,
                durationMin,
                path: path.map((p) => ({ lat: p.lat(), lng: p.lng() })),
                source: "Google Maps",
              };
              const modeHint = travelMode === google.maps.TravelMode.BICYCLING ? "單車路線" : "汽車路線（此區無單車資料）";
              el.routeStatus.textContent = `Google Maps ${modeHint}計算完成：${fmtDist(distanceKm)}，爬升 ${fmtElev(elev.climbM)} / 下降 ${fmtElev(elev.descentM)}。`;
              updateAll();
              resolve();
            });
          }
        );
      };

      el.routeStatus.textContent = "Google Maps 正在計算路線與海拔爬升…";
      tryRequest(google.maps.TravelMode.BICYCLING);
    });
  }

  async function calculateRoute() {
    el.calcRouteBtn.disabled = true;
    try {
      if (state.mapEngine === "google" && googleLoaded && googleMap) {
        await routeWithGoogleMaps();
      } else {
        await routeWithOSRM();
      }
    } catch (err) {
      el.routeStatus.textContent = `⚠️ ${err.message || err}`;
    } finally {
      el.calcRouteBtn.disabled = false;
    }
  }

  async function switchMapEngine(engine) {
    state.mapEngine = engine;
    const useGoogle = engine === "google" && Boolean(state.googleApiKey);
    el.leafletMap.classList.toggle("hidden", useGoogle);
    el.googleMap.classList.toggle("hidden", !useGoogle);

    if (useGoogle) {
      try {
        await initGoogleMap();
        el.routeStatus.textContent = "已切換至 Google Maps 原生模式（含單車圖層與海拔爬升估算）。";
      } catch (err) {
        state.mapEngine = "osm";
        el.leafletMap.classList.remove("hidden");
        el.googleMap.classList.add("hidden");
        initLeafletMap();
        el.routeStatus.textContent = `⚠️ ${err.message}，已自動切回免 API Key 地圖模式。`;
      }
    } else {
      initLeafletMap();
      setTimeout(() => leafletMap && leafletMap.invalidateSize(), 100);
    }
    syncInputsFromState();
    updateAll();
  }

  function setPickMode(mode) {
    state.pickMode = mode;
    el.pickOriginBtn.classList.toggle("active", mode === "origin");
    el.pickDestBtn.classList.toggle("active", mode === "dest");
  }

  // ---------- 事件綁定 ----------

  function bindEvents() {
    el.unitKmBtn.addEventListener("click", () => {
      state.unit = "km";
      syncInputsFromState();
      renderLogs();
      updateAll();
    });
    el.unitMiBtn.addEventListener("click", () => {
      state.unit = "mi";
      syncInputsFromState();
      renderLogs();
      updateAll();
    });

    el.voltageInput.addEventListener("input", () => {
      const v = parseFloat(el.voltageInput.value);
      if (Number.isFinite(v)) {
        state.voltage = clamp(v, 38, 55);
        el.voltageSlider.value = clamp(v, 39.0, 54.6).toFixed(1);
        updateAll();
      }
    });

    el.voltageSlider.addEventListener("input", () => {
      state.voltage = parseFloat(el.voltageSlider.value);
      el.voltageInput.value = state.voltage.toFixed(1);
      updateAll();
    });

    el.sagSelect.addEventListener("change", () => {
      state.sagMode = el.sagSelect.value;
      el.sagCustomInput.classList.toggle("hidden", state.sagMode !== "custom");
      updateAll();
    });

    el.sagCustomInput.addEventListener("input", () => {
      state.sagCustom = parseFloat(el.sagCustomInput.value) || 0;
      updateAll();
    });

    document.querySelectorAll(".mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.mode = btn.dataset.mode;
        syncInputsFromState();
        renderLogs();
        updateAll();
      });
    });

    el.riderWeightInput.addEventListener("input", () => {
      state.riderWeightKg = parseFloat(el.riderWeightInput.value) || 75;
      updateAll();
    });
    el.tempSelect.addEventListener("change", () => {
      state.tempFactor = parseFloat(el.tempSelect.value);
      updateAll();
    });
    el.windSelect.addEventListener("change", () => {
      state.windFactor = parseFloat(el.windSelect.value);
      updateAll();
    });
    el.reserveInput.addEventListener("input", () => {
      state.reservePct = clamp(parseFloat(el.reserveInput.value) || 0, 0, 40);
      updateAll();
    });
    el.batteryPresetSelect.addEventListener("change", () => {
      state.batteryPreset = el.batteryPresetSelect.value;
      el.customWhField.classList.toggle("hidden", state.batteryPreset !== "custom");
      updateAll();
    });
    el.customWhInput.addEventListener("input", () => {
      state.customWh = parseFloat(el.customWhInput.value) || BIKE_SPECS.defaultWh;
      updateAll();
    });
    el.sohInput.addEventListener("input", () => {
      state.sohPct = clamp(parseFloat(el.sohInput.value) || 95, 60, 100);
      updateAll();
    });
    el.cutoffInput.addEventListener("input", () => {
      state.cutoffV = clamp(parseFloat(el.cutoffInput.value) || 40.0, 39.0, 44.0);
      updateAll();
    });
    el.calibrationFactorInput.addEventListener("input", () => {
      state.calibrationFactor = clamp(parseFloat(el.calibrationFactorInput.value) || 1.0, 0.5, 2.0);
      updateAll();
    });

    el.resetParamsBtn.addEventListener("click", () => {
      Object.assign(state, {
        riderWeightKg: 75,
        tempFactor: 1.0,
        windFactor: 1.0,
        reservePct: 10,
        batteryPreset: "7.8",
        sohPct: 95,
        cutoffV: 40.0,
        calibrationFactor: 1.0,
        mode: "pasMid",
        sagMode: "0",
      });
      syncInputsFromState();
      updateAll();
    });

    // 實測紀錄校正
    el.addLogBtn.addEventListener("click", () => {
      const startV = parseFloat(el.logStartV.value);
      const endV = parseFloat(el.logEndV.value);
      const distKm = parseFloat(el.logDist.value);
      if (!Number.isFinite(startV) || !Number.isFinite(endV) || !Number.isFinite(distKm) || distKm <= 0 || startV <= endV) {
        alert("請填入正確數值（出發電壓需大於到達電壓，距離需大於 0）。");
        return;
      }
      const deltaSoc = Math.max(0, voltageToSoc(startV) - voltageToSoc(endV));
      const usedWh = getBatteryWh() * (state.sohPct / 100) * (deltaSoc / 100);
      const whPerKm = usedWh / distKm;
      const logs = loadLogs();
      logs.push({ startV, endV, distKm, whPerKm, date: Date.now() });
      saveLogs(logs);
      renderLogs();
      el.logStartV.value = "";
      el.logEndV.value = "";
      el.logDist.value = "";
    });

    el.clearLogsBtn.addEventListener("click", () => {
      localStorage.removeItem(LOGS_KEY);
      renderLogs();
    });

    // 路線與地圖互動
    el.roundTripCheck.addEventListener("change", () => {
      state.roundTrip = el.roundTripCheck.checked;
      updateAll();
    });

    el.calcRouteBtn.addEventListener("click", calculateRoute);
    [el.originInput, el.destInput].forEach((inp) => {
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          calculateRoute();
        }
      });
    });

    el.applyManualBtn.addEventListener("click", () => {
      const d = parseFloat(el.manualDistInput.value);
      if (!Number.isFinite(d) || d <= 0) {
        el.routeStatus.textContent = "請輸入大於 0 的距離。";
        return;
      }
      const climbM = Math.max(0, parseFloat(el.manualClimbInput.value) || 0);
      const descentM = Math.max(0, parseFloat(el.manualDescentInput.value) || 0);
      state.route = {
        distanceKm: d,
        climbM,
        descentM,
        durationMin: null,
        path: [],
        source: "手動輸入",
      };
      el.routeStatus.textContent = `已套用手動路線：${fmtDist(d)}，爬升 ${fmtElev(climbM)} / 下降 ${fmtElev(descentM)}。`;
      updateAll();
    });

    el.useGpsBtn.addEventListener("click", () => {
      if (!navigator.geolocation) {
        el.routeStatus.textContent = "你的瀏覽器不支援 GPS 定位。";
        return;
      }
      el.routeStatus.textContent = "正在取得 GPS 位置…";
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const pt = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            label: `目前位置 (${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)})`,
          };
          state.origin = pt;
          el.originInput.value = pt.label;
          if (state.mapEngine === "google" && googleMap) {
            googleMap.setCenter({ lat: pt.lat, lng: pt.lng });
            googleMap.setZoom(14);
          } else if (leafletMap) {
            leafletMap.setView([pt.lat, pt.lng], 14);
          }
          renderMapMarkers();
          updateAll();
          el.routeStatus.textContent = "已定位起點！請輸入或點選地圖上的目標地點。";
        },
        (err) => {
          el.routeStatus.textContent = `無法取得定位：${err.message}`;
        },
        { enableHighAccuracy: true, timeout: 10000 }
      );
    });

    el.swapBtn.addEventListener("click", () => {
      const tmp = state.origin;
      state.origin = state.dest;
      state.dest = tmp;
      el.originInput.value = state.origin ? state.origin.label : "";
      el.destInput.value = state.dest ? state.dest.label : "";
      renderMapMarkers();
      if (state.origin && state.dest) calculateRoute();
      else updateAll();
    });

    el.pickOriginBtn.addEventListener("click", () => setPickMode("origin"));
    el.pickDestBtn.addEventListener("click", () => setPickMode("dest"));
    el.toggleRangeCircleBtn.addEventListener("click", () => {
      state.showRangeCircle = !state.showRangeCircle;
      el.toggleRangeCircleBtn.classList.toggle("active", state.showRangeCircle);
      updateAll();
    });

    // Modal 設定
    el.openSettingsBtn.addEventListener("click", () => {
      el.gmapsKeyInput.value = state.googleApiKey || "";
      const radio = document.querySelector(`input[name="mapEngine"][value="${state.mapEngine}"]`);
      if (radio) radio.checked = true;
      el.settingsModal.classList.remove("hidden");
    });
    el.closeSettingsBtn.addEventListener("click", () => el.settingsModal.classList.add("hidden"));
    el.settingsModal.addEventListener("click", (e) => {
      if (e.target === el.settingsModal) el.settingsModal.classList.add("hidden");
    });
    el.showKeyCheck.addEventListener("change", () => {
      el.gmapsKeyInput.type = el.showKeyCheck.checked ? "text" : "password";
    });
    el.clearGmapsKeyBtn.addEventListener("click", () => {
      state.googleApiKey = "";
      el.gmapsKeyInput.value = "";
      const osmRadio = document.querySelector('input[name="mapEngine"][value="osm"]');
      if (osmRadio) osmRadio.checked = true;
    });
    el.saveSettingsBtn.addEventListener("click", async () => {
      const selected = document.querySelector('input[name="mapEngine"]:checked');
      const engine = selected ? selected.value : "osm";
      const key = el.gmapsKeyInput.value.trim();
      state.googleApiKey = key;

      if (engine === "google" && !key) {
        alert("選擇 Google Maps 原生模式需要填入 API Key。");
        return;
      }
      el.settingsModal.classList.add("hidden");
      await switchMapEngine(engine);
    });
  }

  // ---------- 啟動 ----------

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    if (window.location.protocol !== "https:" && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1") {
      return;
    }
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // 靜默忽略快取註冊失敗，不影響主功能
      });
    });
  }

  async function init() {
    loadState();
    syncInputsFromState();
    bindEvents();
    renderLogs();
    updateAll();
    registerServiceWorker();
    await switchMapEngine(state.mapEngine === "google" && state.googleApiKey ? "google" : "osm");
  }

  init();
})();
