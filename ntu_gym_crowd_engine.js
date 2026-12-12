/**
 * 台大健身中心「三層人流推估引擎 + 介面卡片」（方案 C）
 * ------------------------------------------------------------
 * Layer 0：營業時間 & 休館保養判斷（未開館直接顯示「閉館中 / 0人」）
 *   - 週一～週五：08:00–21:30（21:00 清場）
 *   - 週六：09:00–21:30（21:00 清場）
 *   - 週日：09:00–17:30（17:00 清場）
 *   - 每月第四個星期一：08:00–17:00 休館保養，17:00 後開放
 * Layer 1：20–50 人無課日常基準（讀取 ./data/ntu_gym_popular_times.json）
 * Layer 2：臺大體育課疊加層（讀取 ./data/ntu_gym_classes.json，命中 +30 人）
 * Layer 3：現場一鍵回報覆蓋（讀取／寫入 Apps Script，45 分鐘內優先採信）
 *
 * 使用方式：
 *   1. 在 gymform_ai.html 加入 <div id="ntu-gym-crowd"></div>
 *   2. 引入此檔：<script src="./ntu_gym_crowd_engine.js"></script>
 *   3. 啟動：NTUGymCrowd.mount("ntu-gym-crowd");
 */

const NTUGymCrowd = (() => {
  const CONFIG = {
    popularTimesUrl: "./data/ntu_gym_popular_times.json",
    classesUrl: "./data/ntu_gym_classes.json",
    // 你已部署的 Google Apps Script Web App 網址（用來讀取／寫入現場回報）
    appsScriptUrl:
      "https://script.google.com/macros/s/AKfycbwmWvNakeGHwzs0znPqfHb5S5Hx00OUfunpEcuDiXyxU-9ZycurPu579t9fBG_a8vsMQg/exec",
    reportValidMinutes: 45,
    peClassAddonPeople: 30,
  };

  const DAY_KEYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  /** 取得台灣時間 (Asia/Taipei) 的拆解欄位 */
  function getTaipeiNow(dateObj = new Date()) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(dateObj);

    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const hour = Number(map.hour === "24" ? 0 : map.hour);
    const minute = Number(map.minute);
    const dayOfMonth = Number(map.day);
    const weekdayKey = map.weekday; // Sun..Sat
    const weekdayNum = DAY_KEYS.indexOf(weekdayKey); // 0=Sun..6=Sat

    return {
      year: Number(map.year),
      month: Number(map.month),
      day: dayOfMonth,
      mmdd: `${map.month}/${map.day}`,
      weekdayKey,
      weekdayNum,
      hour,
      minute,
      totalMin: hour * 60 + minute,
      hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    };
  }

  /** 判斷是否為該月第四個星期一（每月第四個週一 17:00 前休館保養） */
  function isFourthMonday(tw) {
    return tw.weekdayNum === 1 && tw.day >= 22 && tw.day <= 28;
  }

  /** Layer 0：檢查營業狀態 */
  function getOpenStatus(tw) {
    const m = tw.totalMin;
    const d = tw.weekdayNum;

    // 每月第四個星期一：17:00 後開放
    if (isFourthMonday(tw)) {
      if (m < 17 * 60) {
        return {
          open: false,
          reason: "休館保養中（每月第四個週一）",
          nextOpen: "今天 17:00 開放",
          clearing: false,
        };
      }
      if (m < 21 * 60 + 30) {
        return {
          open: true,
          reason: "開放中",
          closeTime: "21:30",
          clearing: m >= 21 * 60,
        };
      }
      return {
        open: false,
        reason: "目前已閉館",
        nextOpen: "明天 08:00 開放",
        clearing: false,
      };
    }

    // 週一～週五：08:00–21:30
    if (d >= 1 && d <= 5) {
      if (m < 8 * 60) {
        return { open: false, reason: "尚未開館", nextOpen: "今天 08:00 開放", clearing: false };
      }
      if (m < 21 * 60 + 30) {
        return { open: true, reason: "開放中", closeTime: "21:30", clearing: m >= 21 * 60 };
      }
      return {
        open: false,
        reason: "目前已閉館",
        nextOpen: d === 5 ? "明天 09:00 開放" : "明天 08:00 開放",
        clearing: false,
      };
    }

    // 週六：09:00–21:30
    if (d === 6) {
      if (m < 9 * 60) {
        return { open: false, reason: "尚未開館", nextOpen: "今天 09:00 開放", clearing: false };
      }
      if (m < 21 * 60 + 30) {
        return { open: true, reason: "開放中", closeTime: "21:30", clearing: m >= 21 * 60 };
      }
      return { open: false, reason: "目前已閉館", nextOpen: "明天 09:00 開放", clearing: false };
    }

    // 週日：09:00–17:30
    if (m < 9 * 60) {
      return { open: false, reason: "尚未開館", nextOpen: "今天 09:00 開放", clearing: false };
    }
    if (m < 17 * 60 + 30) {
      return { open: true, reason: "開放中", closeTime: "17:30", clearing: m >= 17 * 60 };
    }
    return { open: false, reason: "目前已閉館", nextOpen: "明天 08:00 開放", clearing: false };
  }

  function toMinutes(hhmm) {
    if (!hhmm || !hhmm.includes(":")) return -1;
    const [h, m] = hhmm.split(":").map(Number);
    return h * 60 + m;
  }

  /** Layer 2：檢查當下是否有重訓課或體適能課在場 */
  function findActiveClasses(classesData, tw) {
    if (!classesData || !Array.isArray(classesData.courses)) return [];
    const hits = [];
    for (const c of classesData.courses) {
      if (c.weekday !== tw.weekdayNum) continue;
      const sMin = toMinutes(c.start_time);
      const eMin = toMinutes(c.end_time);
      if (sMin < 0 || eMin < 0) continue;
      // 提前 5 分鐘視為學生陸續進場
      if (tw.totalMin < sMin - 5 || tw.totalMin > eMin) continue;

      if (c.type === "regular_weekly") {
        hits.push({
          name: c.course_name,
          teacher: c.teacher,
          endTime: c.end_time,
          addon: c.est_addon || CONFIG.peClassAddonPeople,
          reason: "每週常態重訓課",
        });
      } else if (Array.isArray(c.gym_sessions)) {
        const matchSession = c.gym_sessions.find((s) => s.date === tw.mmdd);
        if (matchSession) {
          hits.push({
            name: c.course_name,
            teacher: c.teacher,
            endTime: c.end_time,
            addon: c.est_addon || CONFIG.peClassAddonPeople,
            reason: matchSession.topic || "課綱排定進重訓室",
          });
        }
      }
    }
    return hits;
  }

  function levelBadge(people) {
    if (people <= 0) return { label: "閉館中", color: "#64748B" };
    if (people < 30) return { label: "很空", color: "#10B981" };
    if (people < 45) return { label: "舒適", color: "#22C55E" };
    if (people < 60) return { label: "適中", color: "#F59E0B" };
    return { label: "偏擠（有課／尖峰）", color: "#EF4444" };
  }

  async function safeFetchJson(url) {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  /** 核心推估函式：回傳完整的當下健身房狀態物件 */
  async function estimateNow(customDate = new Date()) {
    const tw = getTaipeiNow(customDate);
    const openStatus = getOpenStatus(tw);

    // Layer 0：未開館直接回傳閉館 / 0 人
    if (!openStatus.open) {
      return {
        open: false,
        people: 0,
        badge: { label: openStatus.reason, color: "#64748B" },
        nextOpen: openStatus.nextOpen,
        clearing: false,
        activeClasses: [],
        liveReport: null,
        timeLabel: `${tw.mmdd} ${tw.hhmm}`,
      };
    }

    const [popData, classData, liveRes] = await Promise.all([
      safeFetchJson(CONFIG.popularTimesUrl),
      safeFetchJson(CONFIG.classesUrl),
      safeFetchJson(`${CONFIG.appsScriptUrl}?action=latest`),
    ]);

    // Layer 1：無課基準（20–50 人）
    let baseline = 32;
    const dayObj = popData?.days?.[tw.weekdayKey];
    if (dayObj?.hours) {
      const hrObj = dayObj.hours.find((h) => h.hour === tw.hour);
      if (hrObj && typeof hrObj.est_people === "number") {
        baseline = hrObj.est_people;
      }
    }

    // Layer 2：臺大課表疊加（+30 人）
    const activeClasses = findActiveClasses(classData, tw);
    const classAddon = activeClasses.length > 0 ? Math.min(45, activeClasses.length * CONFIG.peClassAddonPeople) : 0;

    let people = Math.min(161, baseline + classAddon);
    let sourceText = activeClasses.length > 0 ? "日常基準 + 體育課進場" : "無課日常基準 (20–50人)";

    // Layer 3：45 分鐘內現場回報優先覆蓋
    let liveReport = null;
    if (liveRes && liveRes.fresh && typeof liveRes.est_people === "number") {
      liveReport = liveRes;
      people = liveRes.est_people;
      sourceText = `現場回報（${liveRes.minutes_ago} 分鐘前）`;
    }

    return {
      open: true,
      people,
      baseline,
      classAddon,
      badge: levelBadge(people),
      closeTime: openStatus.closeTime,
      clearing: openStatus.clearing,
      activeClasses,
      liveReport,
      sourceText,
      timeLabel: `${tw.mmdd} ${tw.hhmm}`,
    };
  }

  /** 送出一鍵現場回報到你的 Apps Script */
  async function submitQuickReport(feelScore, estPeople, note = "") {
    const res = await fetch(CONFIG.appsScriptUrl, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "quick_report",
        feel: feelScore,
        est_people: estPeople,
        note,
      }),
    });
    return res;
  }

  /** 渲染即用卡片到指定 DOM 容器 */
  async function mount(containerId) {
    const el = document.getElementById(containerId);
    if (!el) return;
    el.innerHTML = `<div style="padding:16px;border-radius:14px;background:#111827;color:#9CA3AF;font-family:sans-serif;">載入台大健身中心即時人流中…</div>`;

    const state = await estimateNow();

    if (!state.open) {
      el.innerHTML = `
        <div style="padding:18px;border-radius:16px;background:#111827;color:#F9FAFB;border:1px solid #374151;font-family:system-ui,sans-serif;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="font-weight:700;font-size:15px;">🏋️ 台大健身中心即時狀態</span>
            <span style="padding:4px 10px;border-radius:999px;background:#374151;color:#D1D5DB;font-size:12px;font-weight:600;">${state.badge.label}</span>
          </div>
          <div style="margin-top:12px;font-size:26px;font-weight:800;color:#9CA3AF;">未開放（0 人）</div>
          <div style="margin-top:6px;font-size:13px;color:#9CA3AF;">${state.nextOpen} · 台灣時間 ${state.timeLabel}</div>
        </div>
      `;
      return;
    }

    const classHtml =
      state.activeClasses.length > 0
        ? `<div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.4);color:#FCA5A5;font-size:13px;">
            ⚠️ <b>目前有體育課進場</b>：${state.activeClasses.map((c) => `${c.name}（${c.teacher}，${c.endTime} 下課）`).join("、")}
          </div>`
        : "";

    const clearingHtml = state.clearing
      ? `<div style="margin-top:8px;font-size:12px;color:#FBBF24;">⏰ 已進入閉館前 30 分鐘清場時段（${state.closeTime} 閉館）</div>`
      : "";

    el.innerHTML = `
      <div style="padding:18px;border-radius:16px;background:#111827;color:#F9FAFB;border:1px solid #374151;font-family:system-ui,sans-serif;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span style="font-weight:700;font-size:15px;">🏋️ 台大健身中心預估人流</span>
          <span style="padding:4px 10px;border-radius:999px;background:${state.badge.color}22;color:${state.badge.color};border:1px solid ${state.badge.color}66;font-size:12px;font-weight:700;">${state.badge.label}</span>
        </div>
        <div style="margin-top:10px;display:flex;align-items:baseline;gap:8px;">
          <span style="font-size:34px;font-weight:800;color:#FFFFFF;">約 ${state.people} 人</span>
          <span style="font-size:12px;color:#9CA3AF;">最適 80 人 · 開放至 ${state.closeTime}</span>
        </div>
        <div style="margin-top:4px;font-size:12px;color:#9CA3AF;">依據：${state.sourceText}（${state.timeLabel}）</div>
        ${classHtml}
        ${clearingHtml}
        <div style="margin-top:14px;padding-top:12px;border-top:1px solid #1F2937;">
          <div style="font-size:12px;color:#9CA3AF;margin-bottom:8px;">你在現場嗎？一鍵更新（45 分鐘內生效）：</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button data-feel="1" data-ppl="25" style="flex:1;padding:7px;border-radius:8px;border:1px solid #065F46;background:#064E3B;color:#A7F3D0;cursor:pointer;font-size:12px;">🟢 很空 (~25)</button>
            <button data-feel="3" data-ppl="42" style="flex:1;padding:7px;border-radius:8px;border:1px solid #92400E;background:#78350F;color:#FDE68A;cursor:pointer;font-size:12px;">🟡 適中 (~42)</button>
            <button data-feel="5" data-ppl="75" style="flex:1;padding:7px;border-radius:8px;border:1px solid #991B1B;background:#7F1D1D;color:#FECACA;cursor:pointer;font-size:12px;">🔴 爆滿/上課 (~75)</button>
          </div>
          <div id="ntu-gym-report-msg" style="margin-top:6px;font-size:12px;color:#34D399;"></div>
        </div>
      </div>
    `;

    el.querySelectorAll("button[data-feel]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const feel = Number(btn.dataset.feel);
        const ppl = Number(btn.dataset.ppl);
        const msg = el.querySelector("#ntu-gym-report-msg");
        msg.textContent = "回報中…";
        await submitQuickReport(feel, ppl, feel === 5 ? "現場爆滿或有重訓課" : "App一鍵回報");
        msg.textContent = "已更新現場人數，感謝回報！";
      });
    });
  }

  return { estimateNow, submitQuickReport, mount, getOpenStatus, CONFIG };
})();
