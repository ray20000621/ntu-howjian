#!/usr/bin/env python3
"""
臺大健身中心（新體B1重訓室）體育課排程自動掃描器（支援自動計算學期）
資料來源：國立臺灣大學課程網 (nol.ntu.edu.tw)

使用方式（免安裝任何第三方套件，Python 3 標準庫即可執行）：
  python scripts/fetch_ntu_gym_classes.py              # 自動判斷當下學期並寫入 data/ntu_gym_classes.json
  python scripts/fetch_ntu_gym_classes.py 115-1        # 指定學期
"""

import csv
import datetime
import html
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"

GYM_LOCATION_KEYWORDS = ["重訓室", "健身中心", "健身房"]
SYLLABUS_GYM_KEYWORDS = [
    "重訓室",
    "重量訓練室",
    "健身房",
    "健身中心",
    "重量訓練",
    "器材介紹",
    "自由重量",
    "綜合體育館B1",
    "新體B1",
]
EXCLUDE_ONLY_KEYWORDS = ["徒手肌力", "徒手核心", "徒手重量"]


def detect_current_semester(now: datetime.datetime | None = None) -> str:
    """依台灣時間自動推算臺大民國學期碼（8月~1月為第1學期，2月~7月為第2學期）。"""
    tz_tw = datetime.timezone(datetime.timedelta(hours=8))
    dt = now or datetime.datetime.now(tz_tw)
    roc_year = dt.year - 1911
    if dt.month >= 8:
        return f"{roc_year}-1"
    elif dt.month == 1:
        return f"{roc_year - 1}-1"
    else:
        return f"{roc_year - 1}-2"


def fetch_html(url: str, timeout: int = 15) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
    for enc in ("utf-8", "cp950", "big5"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="ignore")


def clean_text(s: str) -> str:
    s = re.sub(r"<br\s*/?>", " ", s, flags=re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    s = html.unescape(s)
    return re.sub(r"\s+", " ", s).strip()


def normalize_mmdd(date_str: str) -> str:
    """將 '9/08'、'10/7'、'1021' 等格式正規化為 'MM/DD'，方便前端比對。"""
    m = re.search(r"(\d{1,2})\s*/\s*(\d{1,2})", date_str)
    if m:
        return f"{int(m.group(1)):02d}/{int(m.group(2)):02d}"
    m2 = re.fullmatch(r"(\d{2})(\d{2})", date_str.strip())
    if m2:
        return f"{int(m2.group(1)):02d}/{int(m2.group(2)):02d}"
    return date_str.strip()


def list_pe_syllabus_urls(semester: str) -> list[str]:
    urls = []
    startrec = 0
    page_cnt = 500
    while True:
        search_url = (
            "https://nol.ntu.edu.tw/nol/coursesearch/search_result.php?"
            f"current_sem={urllib.parse.quote(semester)}&cstype=3&csname=PE"
            f"&alltime=yes&allproced=yes&allsel=yes&page_cnt={page_cnt}&startrec={startrec}"
        )
        page = fetch_html(search_url)
        found = re.findall(r'href=["\'](print_table\.php\?[^"\']+)["\']', page, flags=re.I)
        if not found:
            break
        for rel in found:
            full = "https://nol.ntu.edu.tw/nol/coursesearch/" + html.unescape(rel)
            if "lang=" not in full:
                full += "&lang=CH"
            if full not in urls:
                urls.append(full)
        if len(found) < page_cnt:
            break
        startrec += page_cnt
    return urls


def extract_field(page: str, label: str) -> str:
    pat = rf"<td[^>]*>\s*{re.escape(label)}\s*</td>\s*<td[^>]*>(.*?)</td>"
    m = re.search(pat, page, flags=re.S | re.I)
    return clean_text(m.group(1)) if m else ""


def parse_syllabus(url: str) -> dict | None:
    try:
        page = fetch_html(url)
    except Exception as e:
        return {"error": str(e), "url": url}

    name = extract_field(page, "課程名稱")
    teacher = extract_field(page, "授課教師")
    course_code = extract_field(page, "課號")
    class_no = extract_field(page, "班次")
    time_str = extract_field(page, "上課時間")
    location = extract_field(page, "上課地點")
    note = extract_field(page, "備註")

    cap_match = re.search(r"上限[：:]\s*(\d+)\s*人", note)
    capacity = int(cap_match.group(1)) if cap_match else 40

    # 解析星期（1=週一 .. 7=週日）與起訖時間
    day_map = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 0}
    day_match = re.search(r"星期([一二三四五六日])", time_str)
    weekday_num = day_map[day_match.group(1)] if day_match else None
    weekday_zh = f"週{day_match.group(1)}" if day_match else ""

    slot_match = re.search(r"\((\d{1,2}:\d{2})~(\d{1,2}:\d{2})\)", time_str)
    start_time = slot_match.group(1).zfill(5) if slot_match else ""
    end_time = slot_match.group(2).zfill(5) if slot_match else ""

    is_regular_gym = any(k in location for k in GYM_LOCATION_KEYWORDS)

    gym_sessions = []
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", page, flags=re.S | re.I):
        tds = [clean_text(td) for td in re.findall(r"<td[^>]*>(.*?)</td>", tr, flags=re.S | re.I)]
        if len(tds) >= 3 and re.match(r"第\s*\d+\s*週", tds[0]):
            week_label, date_str, topic = tds[0], tds[1], tds[2]
            if any(k in topic for k in SYLLABUS_GYM_KEYWORDS):
                has_explicit_room = any(
                    k in topic for k in ["重訓室", "健身房", "健身中心", "綜合體育館B1", "新體B1", "器材"]
                )
                is_bodyweight_only = any(k in topic for k in EXCLUDE_ONLY_KEYWORDS) and not has_explicit_room
                if not is_bodyweight_only:
                    gym_sessions.append({
                        "week": week_label,
                        "date": normalize_mmdd(date_str),
                        "topic": topic,
                    })

    if not is_regular_gym and not gym_sessions:
        return None

    return {
        "course_code": course_code,
        "class_no": class_no,
        "course_name": name.split(" ")[0] if name else "",
        "teacher": teacher,
        "weekday": weekday_num,
        "weekday_zh": weekday_zh,
        "start_time": start_time,
        "end_time": end_time,
        "location": location,
        "capacity": capacity,
        "est_addon": 30,
        "type": "regular_weekly" if is_regular_gym else "occasional_syllabus",
        "gym_sessions": gym_sessions,
        "url": url,
    }


def main():
    semester = sys.argv[1] if len(sys.argv) > 1 else detect_current_semester()
    out_dir = sys.argv[2] if len(sys.argv) > 2 else "data"
    os.makedirs(out_dir, exist_ok=True)

    print(f"[1/3] 查詢臺大課程網 {semester} 學期所有體育課清單...")
    urls = list_pe_syllabus_urls(semester)
    print(f"      共找到 {len(urls)} 門體育課，開始掃描課綱進度...")

    results = []
    errors = 0
    with ThreadPoolExecutor(max_workers=8) as ex:
        futs = {ex.submit(parse_syllabus, u): u for u in urls}
        for idx, fut in enumerate(as_completed(futs), 1):
            if idx % 40 == 0 or idx == len(urls):
                print(f"      進度：{idx}/{len(urls)}")
            res = fut.result()
            if res is None:
                continue
            if "error" in res:
                errors += 1
                continue
            results.append(res)

    results.sort(key=lambda x: (x["type"], x["weekday"] or 9, x["start_time"], x["course_code"]))

    tz_tw = datetime.timezone(datetime.timedelta(hours=8))
    payload = {
        "semester": semester,
        "updated_at": datetime.datetime.now(tz_tw).strftime("%Y-%m-%d %H:%M:%S+08:00"),
        "total_pe_courses_scanned": len(urls),
        "matched_courses": len(results),
        "courses": results,
    }

    json_path = os.path.join(out_dir, "ntu_gym_classes.json")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    csv_path = os.path.join(out_dir, f"ntu_gym_classes_{semester}.csv")
    with open(csv_path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["類型", "星期", "時間", "日期/週次", "課號", "課名", "教師", "原教室", "人數上限", "進度內容"])
        for c in results:
            trange = f"{c['start_time']}~{c['end_time']}"
            if c["type"] == "regular_weekly":
                w.writerow(["每週常態重訓課", c["weekday_zh"], trange, "全學期每週", c["course_code"], c["course_name"], c["teacher"], c["location"], c["capacity"], "綜館重訓室"])
            else:
                for s in c["gym_sessions"]:
                    w.writerow(["特定週次進場", c["weekday_zh"], trange, f"{s['date']} ({s['week']})", c["course_code"], c["course_name"], c["teacher"], c["location"], c["capacity"], s["topic"]])

    print(f"[完成] 學期 {semester}：掃描 {len(urls)} 門（失敗 {errors}），命中 {len(results)} 門 -> {json_path}")


if __name__ == "__main__":
    main()
