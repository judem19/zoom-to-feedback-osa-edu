#!/usr/bin/env python3
"""Генерация структурированного отчёта по защите: JSON -> LLM + критерии -> отчёт (.json / .md)."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

MODULE_DIR = Path(__file__).resolve().parent
ROOT_DIR = MODULE_DIR.parent
if str(MODULE_DIR) not in sys.path:
    sys.path.insert(0, str(MODULE_DIR))

from audio_pipeline import DEFAULT_THRESHOLDS, evaluate_criteria_signals  # noqa: E402

DEFAULT_CRITERIA_PATH = ROOT_DIR / "criteria_config.json"

PROVIDERS = {
    "openai": ("https://api.openai.com/v1", "gpt-4o-mini", "OPENAI_API_KEY"),
    "openrouter": ("https://openrouter.ai/api/v1", "google/gemini-2.5-flash", "OPENROUTER_API_KEY"),
    "groq": ("https://api.groq.com/openai/v1", "llama-3.3-70b-versatile", "GROQ_API_KEY"),
    "gemini": ("https://generativelanguage.googleapis.com/v1beta", "gemini-2.5-flash", "GEMINI_API_KEY"),
    "openai_compatible": ("http://localhost:11434/v1", "qwen2.5:14b", "OPENAI_API_KEY"),
}

SIGNALS_RU = {
    "low_snr": ("Плохой звук (шум)", "high", "Убрать фоновый шум и включить шумоподавление до защиты."),
    "quiet_mic": ("Тихий микрофон", "high", "Увеличить громкость микрофона (RMS < -35 dBFS)."),
    "audio_clipping": ("Искажения звука", "high", "Снизить входной уровень микрофона."),
    "low_asr_confidence": ("Низкая разборчивость", "high", "Проверить качество записи и дикцию."),
    "long_black_screen": ("Чёрный экран", "high", "Проверить шаринг презентации в Zoom до начала доклада."),
    "possible_reading_from_notes": ("Монотонность / конспект", "medium", "Перейти с текста на короткие тезисы и выделять голосом ключевые цифры."),
    "verbatim_reading_from_slides": ("Чтение со слайдов (ROUGE)", "high", "Оставлять на слайдах схемы и цифры, а выводы проговаривать своими словами."),
    "high_qa_answer_latency": ("Задержка в Q&A", "medium", "Отрепетировать ответы на 5–7 базовых вопросов по методу и результатам."),
    "qa_tempo_drop": ("Просадка темпа в Q&A", "high", "Усилить подготовку к вопросам комиссии по методу и ограничениям."),
    "slow_tempo": ("Медленный темп", "low", "Прогнать доклад с таймером (ориентир 94–116 слов/мин)."),
    "fast_tempo": ("Быстрый темп", "low", "Снизить темп на ключевых слайдах, добавить короткие паузы."),
    "frequent_pauses": ("Частые паузы", "low", "Отрепетировать переходы между слайдами."),
    "high_fillers": ("Слова-паразиты", "low", "Заменять «ну/ээ» короткой паузой (на оценку не влияет)."),
    "overloaded_slides": ("Плотные слайды", "low", "Сократить объём текста на слайдах (на оценку не влияет)."),
    "slow_slide_pacing": ("Долгий показ слайда", "low", "Разбить длинный слайд (>60 с) на два."),
    "fast_slide_pacing": ("Быстрая смена слайдов", "low", "Давать чуть больше времени на чтение графиков."),
}

BLOCKERS_RU = {
    "ai_central_contribution": "ИИ/ML — центральный вклад работы",
    "personal_contribution_verified": "Подтверждён личный вклад",
    "defense_propositions_stated": "Заявлены проверяемые положения",
    "ai_tools_disclosure_human_vs_ai": "Раскрыто использование ИИ-инструментов",
}


def load_criteria_config(path: Optional[Path] = None) -> Dict[str, Any]:
    p = Path(path) if path else DEFAULT_CRITERIA_PATH
    if p.is_file():
        return json.loads(p.read_text(encoding="utf-8"))
    return {"version": "2.1", "admission_blockers": [], "tracks_rubric_0_3": {"tracks": {}}}


def _excerpts(d: Dict[str, Any], limit: int = 2800) -> Dict[str, str]:
    pres = [f"[{round(float(s.get('start', 0)), 1)}s] {s.get('text', '').strip()}" for s in (d.get("presentation_transcript") or []) if s.get("text")]
    qa = [f"[{round(float(s.get('start', 0)), 1)}s {s.get('role', '')}] {s.get('text', '').strip()}" for s in (d.get("qa_dialogue") or []) if s.get("text")]
    if not pres and d.get("speech_text"):
        pres.append(str(d["speech_text"]).strip())
    pt = "\n".join(pres)
    qt = "\n".join(qa)
    if len(pt) > limit:
        pt = pt[: limit // 2] + "\n...\n" + pt[-(limit // 2) :]
    return {"presentation_excerpt": pt, "qa_excerpt": qt[: limit // 2], "slide_text_sample": str(d.get("slide_text", ""))[:800]}


def build_llm_input_payload(
    defense_json: Dict[str, Any],
    criteria_config: Optional[Dict[str, Any]] = None,
    track: str = "Research",
    role: str = "reviewer_coach",
) -> Dict[str, Any]:
    cfg = criteria_config or load_criteria_config()
    tracks = (cfg.get("tracks_rubric_0_3") or {}).get("tracks") or {}
    if track not in tracks and tracks:
        track = "Research" if "Research" in tracks else next(iter(tracks))

    if "speech_metrics" in defense_json and "audio_quality" in defense_json:
        aq = dict(defense_json.get("audio_quality") or {})
        sp = dict(defense_json.get("speech_metrics") or {})
        qa = dict(defense_json.get("qa_metrics") or {})
        sl = dict(defense_json.get("slide_metrics") or {})
        defense_id = str(defense_json.get("defense_id") or defense_json.get("source_file") or "live_defense")
        lang = str(defense_json.get("language") or "ru")
    else:
        defense_id = str(defense_json.get("defense_id") or "custom_defense")
        lang = str(defense_json.get("lang") or "ru")
        aq = {
            "snr_db": defense_json.get("snr_db", 45.0),
            "rms_db": defense_json.get("rms_db", -20.0),
            "clipping_rate_pct": defense_json.get("clipping_rate_pct", 0.0),
            "asr_avg_logprob": defense_json.get("asr_logprob", -0.22),
        }
        pitch = defense_json.get("pitch_std_semitones", defense_json.get("pitch_std_st", 2.0))
        sp = {
            "speech_rate_wpm": defense_json.get("speech_wpm", 105.0),
            "articulation_rate_wpm": defense_json.get("artic_wpm", 118.0),
            "fillers_percent": defense_json.get("fillers_pct", 0.8),
            "pauses_per_min": defense_json.get("pauses_per_min", 0.6),
            "pause_ratio_pct": defense_json.get("pause_ratio_pct", 2.0),
            "pitch_std_st": pitch,
            "pitch_std_semitones": pitch,
        }
        qa = {
            "avg_answer_latency_sec": defense_json.get("qa_answer_latency_sec"),
            "qa_student_wpm": defense_json.get("qa_student_wpm"),
            "wpm_ratio_qa_vs_pres": defense_json.get("wpm_ratio_qa_vs_pres"),
        }
        sl = {
            "unique_slides": defense_json.get("unique_slides"),
            "revisits": defense_json.get("revisits"),
            "sec_per_slide": defense_json.get("sec_per_slide"),
            "avg_rougeL_f1": defense_json.get("avg_rougeL_f1"),
            "avg_rouge2_f1": defense_json.get("avg_rouge2_f1"),
            "high_rouge_read_slides": defense_json.get("high_rouge_read_slides", 0),
            "overloaded_slides": defense_json.get("overloaded_slides", 0),
            "black_screen_sec": defense_json.get("black_sec", 0.0),
            "reading_profile_ru": defense_json.get("reading_profile_ru"),
        }

    signals = defense_json.get("criteria_signals") or evaluate_criteria_signals(
        audio_quality=aq,
        speech_metrics=sp,
        qa_metrics=qa,
        thresholds=DEFAULT_THRESHOLDS,
        slide_metrics=sl if any(v is not None for v in sl.values()) else None,
    )

    return {
        "schema_version": "osa_edu_llm_input_v2.1",
        "defense_id": defense_id,
        "language": lang,
        "track": track,
        "ai_role": role,
        "audio_quality": aq,
        "speech_metrics": sp,
        "qa_metrics": qa,
        "slide_metrics": sl,
        "criteria_signals": signals,
        "track_rubric_0_3": tracks.get(track, {}),
        "admission_blockers": cfg.get("admission_blockers", []),
        "excerpts": _excerpts(defense_json),
    }


def build_llm_messages(llm_input: Dict[str, Any]) -> Tuple[str, str]:
    sys_msg = (
        "Ты оцениваешь защиту НИР/ВКР (OSA.Edu, ИТМО) строго по переданным метрикам и критериям.\n"
        "Уровень 1 (tech_filter) — техпроблемы записи, уровень 2 (core_signals) — критичные сигналы, "
        "уровень 3 (soft_tips) — мягкие советы (affects_grade: false, не снижают оценку).\n"
        "Верни только валидный JSON на русском с полями: defense_id, track, overall_criticality "
        "(critical|warning|ok), readiness_score_0_10, overall_verdict, tech_filter, blockers_check, "
        "criteria_assessment, delivery_and_qa_summary, recommendations, soft_tips, likely_committee_questions."
    )
    usr_msg = "Сформируй структурированный отчёт по этим данным:\n" + json.dumps(llm_input, ensure_ascii=False, indent=2)
    return sys_msg, usr_msg


def parse_llm_json_response(raw_text: str) -> Dict[str, Any]:
    text = (raw_text or "").strip()
    if not text:
        raise ValueError("Empty LLM response")
    m = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, flags=re.DOTALL)
    if m:
        text = m.group(1).strip()
    try:
        obj = json.loads(text)
    except json.JSONDecodeError:
        s, e = text.find("{"), text.rfind("}")
        if s == -1 or e <= s:
            raise
        obj = json.loads(text[s : e + 1])
    if not isinstance(obj, dict):
        raise ValueError("Expected JSON object")
    return obj


def _call_openai_compatible(sys_p: str, usr_p: str, key: str, base_url: str, model: str, timeout: int = 45) -> Tuple[str, Dict[str, Any]]:
    url = base_url.rstrip("/") + "/chat/completions"
    body = {
        "model": model,
        "temperature": 0.2,
        "response_format": {"type": "json_object"},
        "messages": [{"role": "system", "content": sys_p}, {"role": "user", "content": usr_p}],
    }
    hdr = {"Content-Type": "application/json", "Authorization": f"Bearer {key}"}
    req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers=hdr, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            res = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code == 400:
            body.pop("response_format", None)
            req2 = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers=hdr, method="POST")
            with urllib.request.urlopen(req2, timeout=timeout) as r2:
                res = json.loads(r2.read().decode("utf-8"))
        else:
            raise RuntimeError(f"LLM HTTP {exc.code}: {exc.read().decode('utf-8', errors='ignore')[:200]}") from exc
    return res["choices"][0]["message"]["content"], res.get("usage") or {}


def _call_gemini_api(sys_p: str, usr_p: str, key: str, base_url: str, model: str, timeout: int = 45) -> Tuple[str, Dict[str, Any]]:
    url = f"{base_url.rstrip('/')}/models/{model}:generateContent?key={key}"
    body = {
        "systemInstruction": {"parts": [{"text": sys_p}]},
        "contents": [{"role": "user", "parts": [{"text": usr_p}]}],
        "generationConfig": {"temperature": 0.2, "responseMimeType": "application/json"},
    }
    req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            res = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"Gemini HTTP {exc.code}: {exc.read().decode('utf-8', errors='ignore')[:200]}") from exc
    text = "".join(p.get("text", "") for p in res["candidates"][0]["content"]["parts"])
    return text, res.get("usageMetadata") or {}


def _reading_profile_ru(sp: Dict[str, Any], sl: Dict[str, Any]) -> str:
    if sl.get("reading_profile_ru"):
        return str(sl["reading_profile_ru"])
    pitch = sp.get("pitch_std_semitones", sp.get("pitch_std_st"))
    rl, r2 = sl.get("avg_rougeL_f1"), sl.get("avg_rouge2_f1")
    mono = pitch is not None and float(pitch) < DEFAULT_THRESHOLDS["pitch_std_st"]
    slide = (rl is not None and float(rl) >= DEFAULT_THRESHOLDS["avg_rougeL_f1_defense"]) or (
        r2 is not None and float(r2) >= DEFAULT_THRESHOLDS["avg_rouge2_f1_defense"]
    )
    if mono and slide:
        return "Оба сигнала (слайд + голос)"
    if slide:
        return "Чтение со слайда (ROUGE-L)"
    if mono:
        return "Чтение с конспекта (голос)"
    return "Свободная речь"


def generate_deterministic_report(llm_input: Dict[str, Any]) -> Dict[str, Any]:
    """Офлайн-сборка отчёта по откалиброванным порогам (если не передан ключ LLM)."""
    did, track = llm_input["defense_id"], llm_input["track"]
    aq, sp, qa, sl = llm_input["audio_quality"], llm_input["speech_metrics"], llm_input["qa_metrics"], llm_input["slide_metrics"]
    sig = llm_input.get("criteria_signals") or {}
    tech, core, soft = sig.get("tech_filter") or [], sig.get("core_signals") or [], sig.get("soft_tips") or []

    tech_out = [
        {"status": "critical", "code": t.get("code", ""), "label": SIGNALS_RU.get(t.get("code", ""), ("Техпроблема",))[0], "detail": t.get("message", "")}
        for t in tech
    ] or [{"status": "ok", "code": "ok", "label": "Звук и видео", "detail": f"SNR {aq.get('snr_db', '—')} дБ, RMS {aq.get('rms_db', '—')} дБ, критичных сбоев нет."}]

    core_codes = {s.get("code") for s in core}
    soft_codes = {s.get("code") for s in soft}
    high_core = [s for s in core if s.get("code") in ("verbatim_reading_from_slides", "qa_tempo_drop") or s.get("severity") == "high"]

    crit = "critical" if (tech or len(high_core) >= 2 or len(core) >= 3) else ("warning" if core else "ok")
    score = round(max(2.5, min(9.8, 9.2 - (1.8 if tech else 0) - 1.4 * len(high_core) - 0.8 * max(0, len(core) - len(high_core)))), 1)

    pitch = sp.get("pitch_std_semitones", sp.get("pitch_std_st"))
    wpm, pauses, rl = sp.get("speech_rate_wpm"), sp.get("pauses_per_min"), sl.get("avg_rougeL_f1")
    qa_wpm, qa_ratio, qa_lat = qa.get("qa_student_wpm"), qa.get("wpm_ratio_qa_vs_pres"), qa.get("avg_answer_latency_sec")

    deliv_s = 3 - min(2, len(soft_codes & {"slow_tempo", "fast_tempo", "frequent_pauses"}))
    indep_s = 1 if {"verbatim_reading_from_slides", "possible_reading_from_notes"} <= core_codes else (2 if core_codes & {"verbatim_reading_from_slides", "possible_reading_from_notes"} else 3)
    qa_s = 1 if "qa_tempo_drop" in core_codes else (2 if ("high_qa_answer_latency" in core_codes or (qa_wpm is not None and float(qa_wpm) < 95)) else 3)

    criteria = [
        {"criterion": "Подача речи", "score_0_3": deliv_s, "criticality": "ok" if deliv_s == 3 else "medium", "evidence": f"Темп {wpm} слов/мин, паузы {pauses}/мин."},
        {"criterion": "Самостоятельность (без чтения)", "score_0_3": indep_s, "criticality": "ok" if indep_s == 3 else ("high" if indep_s == 1 else "medium"), "evidence": f"{_reading_profile_ru(sp, sl)} (pitch {pitch}, ROUGE-L {rl})."},
        {"criterion": "Ответы в Q&A", "score_0_3": qa_s, "criticality": "ok" if qa_s == 3 else ("high" if qa_s == 1 else "medium"), "evidence": f"Q&A {qa_wpm} слов/мин, ratio {qa_ratio}, задержка {qa_lat} с."},
        {"criterion": f"Трек ИТМО ({track})", "score_0_3": 3 if crit == "ok" else 2, "criticality": "ok" if crit == "ok" else "medium", "evidence": "Аудио/видео сигналы проверены; содержание подтверждает эксперт."},
    ]

    txt = ((llm_input.get("excerpts") or {}).get("presentation_excerpt", "") + " " + (llm_input.get("excerpts") or {}).get("qa_excerpt", "")).lower()
    has_txt = len(txt.strip()) >= 30
    kw_map = {
        "ai_central_contribution": ["модел", "нейросет", "llm", "ml", "обучен", "whisper", "алгоритм"],
        "personal_contribution_verified": ["лично", "я разработал", "я реализовал", "мой вклад", "мною", "я собрал"],
        "defense_propositions_stated": ["гипотез", "положен", "результат", "метрик", "f1", "auc", "прирост"],
        "ai_tools_disclosure_human_vs_ai": ["ии", "chatgpt", "copilot", "генератив", "llm"],
    }
    blockers = []
    for code, kws in kw_map.items():
        if not has_txt:
            st, ev = "warning", "Нужен транскрипт или проверка эксперта."
        else:
            hits = [k for k in kws if k in txt]
            st, ev = ("ok", f"Найдено в речи ({', '.join(hits[:2])}).") if hits else ("missing", "Не найдено в переданном тексте речи.")
        blockers.append({"code": code, "label": BLOCKERS_RU[code], "status": st, "evidence": ev})

    recs = []
    for idx, item in enumerate(tech + core, 1):
        area, lvl, act = SIGNALS_RU.get(item.get("code", ""), (item.get("code", ""), "medium", "Проверить на репетиции."))
        recs.append({"priority": idx, "criticality": lvl, "area": area, "issue": item.get("message", ""), "action": act, "affects_grade": True})
    if not recs:
        recs.append({"priority": 1, "criticality": "low", "area": "Общее", "issue": "Критичных сигналов нет.", "action": "Сделать финальный прогон с таймером.", "affects_grade": False})

    soft_out = []
    for s in soft:
        area, _, act = SIGNALS_RU.get(s.get("code", ""), (s.get("code", ""), "low", s.get("recommendation", "")))
        soft_out.append({"area": area, "tip": act, "affects_grade": False})

    track_q = {
        "Industry": "Как измеряется эффект пилота и какие пороги согласованы с заказчиком?",
        "Research": "В чём научная новизна относительно SOTA и как проверена значимость результатов?",
        "Startup": "Чем подтверждён спрос (интервью/LOI) и как сходится юнит-экономика?",
        "Education": "Как измерялся эффект «до/после» и как решение встраивается в LMS?",
    }.get(track, "В чём главный проверяемый результат работы?")

    questions = [
        {"question": "Каков ваш личный вклад и где использовались ИИ-инструменты?", "target_area": "Блокер ИТМО", "why_asked": "Обязательный критерий допуска."},
        {"question": "С какими бейзлайнами вы сравнивались и почему выбрали эти метрики?", "target_area": "Результаты", "why_asked": "Самая частая тема вопросов в Q&A."},
        {"question": "Какие ограничения есть у решения и где оно ошибается?", "target_area": "Ограничения", "why_asked": "Проверка глубины понимания."},
        {"question": "Объясните своими словами ключевой шаг метода без опоры на слайд." if core_codes & {"verbatim_reading_from_slides", "possible_reading_from_notes"} else "Как система поведёт себя на новых данных?", "target_area": "Метод / Q&A", "why_asked": "Проверка самостоятельности."},
        {"question": track_q, "target_area": f"Трек {track}", "why_asked": f"Критерий трека {track}."},
    ]

    verdicts = {
        "ok": f"Защита {did}: критичных проблем по звуку и подаче нет.",
        "warning": f"Защита {did}: есть зоны риска ({len(core)} сигнал(а) уровня 2), стоит поправить перед защитой.",
        "critical": f"Защита {did}: есть критичные сигналы ({len(tech)} техфильтр, {len(core)} критерии), нужна доработка.",
    }

    return {
        "defense_id": did,
        "track": track,
        "overall_criticality": crit,
        "readiness_score_0_10": score,
        "overall_verdict": verdicts[crit],
        "tech_filter": tech_out,
        "blockers_check": blockers,
        "criteria_assessment": criteria,
        "delivery_and_qa_summary": {
            "reading_profile": _reading_profile_ru(sp, sl),
            "speech_summary": f"Темп {wpm} слов/мин, паузы {pauses}/мин, pitch {pitch}, филлеры {sp.get('fillers_percent', '—')}%.",
            "qa_summary": f"Q&A {qa_wpm} слов/мин, ratio {qa_ratio}, задержка {qa_lat} с.",
        },
        "recommendations": recs,
        "soft_tips": soft_out,
        "likely_committee_questions": questions,
    }


def _resolve_provider(provider: str, api_key: Optional[str], base_url: Optional[str], model: Optional[str]) -> Tuple[str, Optional[str], str, str]:
    p = (provider or "auto").strip().lower()
    if p == "offline":
        return "offline", None, "", "calibrated-rule-engine"
    if p == "auto":
        if api_key:
            if base_url:
                return "openai_compatible", api_key, base_url, model or "gpt-4o-mini"
            if api_key.startswith("AIza"):
                p = "gemini"
            elif api_key.startswith("sk-or-"):
                p = "openrouter"
            elif api_key.startswith("gsk_"):
                p = "groq"
            else:
                p = "openai"
        else:
            for cand in ("openai", "openrouter", "groq", "gemini"):
                env_val = os.environ.get(PROVIDERS[cand][2])
                if env_val:
                    u, m, _ = PROVIDERS[cand]
                    return cand, env_val, base_url or u, model or m
            return "offline", None, "", "calibrated-rule-engine"
    u, m, env_k = PROVIDERS.get(p, PROVIDERS["openai_compatible"])
    return p, api_key or os.environ.get(env_k), base_url or u, model or m


def generate_structured_report(
    defense_json: Dict[str, Any],
    criteria_config: Optional[Dict[str, Any]] = None,
    track: str = "Research",
    role: str = "reviewer_coach",
    provider: str = "auto",
    api_key: Optional[str] = None,
    base_url: Optional[str] = None,
    model: Optional[str] = None,
    timeout_sec: int = 45,
) -> Dict[str, Any]:
    llm_input = build_llm_input_payload(defense_json, criteria_config, track=track, role=role)
    prov, key, url, mdl = _resolve_provider(provider, api_key, base_url, model)
    report = generate_deterministic_report(llm_input)
    meta: Dict[str, Any] = {"mode": "offline_calibrated", "provider": prov, "model": mdl, "generated_at": datetime.now(timezone.utc).isoformat(), "llm_error": None, "usage": {}}

    if prov != "offline" and key:
        sys_p, usr_p = build_llm_messages(llm_input)
        try:
            raw, usage = _call_gemini_api(sys_p, usr_p, key, url, mdl, timeout_sec) if prov == "gemini" else _call_openai_compatible(sys_p, usr_p, key, url, mdl, timeout_sec)
            merged = {**report, **parse_llm_json_response(raw), "defense_id": llm_input["defense_id"], "track": llm_input["track"]}
            for st in merged.get("soft_tips") or []:
                if isinstance(st, dict):
                    st["affects_grade"] = False
            report = merged
            meta["mode"], meta["usage"] = "llm_live", usage
        except Exception as exc:
            meta["mode"], meta["llm_error"] = "offline_fallback_after_error", str(exc)

    report["meta"] = meta
    report["markdown"] = render_report_markdown(report)
    return report


def render_report_markdown(r: Dict[str, Any]) -> str:
    crit_ru = {"critical": "КРИТИЧНО", "warning": "ВНИМАНИЕ", "ok": "НОРМА"}.get(r.get("overall_criticality", ""), "ВНИМАНИЕ")
    lvl_ru = {"high": "Высокая", "medium": "Средняя", "low": "Низкая", "ok": "Норма"}
    lines = [
        f"# Zoom-to-Feedback (OSA.Edu) — отчёт: `{r.get('defense_id')}`",
        f"Трек: **{r.get('track')}** | Критичность: **{crit_ru}** | Готовность: **{r.get('readiness_score_0_10')}/10** | Режим: `{r.get('meta', {}).get('mode')}`",
        "",
        f"**Вердикт:** {r.get('overall_verdict', '')}",
        "",
        "## Техфильтр",
    ]
    for t in r.get("tech_filter") or []:
        lines.append(f"- [{t.get('status', '').upper()}] {t.get('label')}: {t.get('detail')}")

    lines += ["", "## Критерии (0–3)", "| Критерий | Балл | Критичность | Детали |", "|---|---:|---|---|"]
    for c in r.get("criteria_assessment") or []:
        lines.append(f"| {c.get('criterion')} | {c.get('score_0_3')} | {lvl_ru.get(c.get('criticality', ''), '')} | {c.get('evidence')} |")

    lines += ["", "## Рекомендации"]
    for rec in r.get("recommendations") or []:
        lines.append(f"{rec.get('priority')}. [{lvl_ru.get(rec.get('criticality', ''), '')} · {rec.get('area')}] {rec.get('issue')} — {rec.get('action')}")

    if r.get("soft_tips"):
        lines += ["", "## Мягкие советы (без штрафа)"]
        for s in r["soft_tips"]:
            lines.append(f"- {s.get('area')}: {s.get('tip')}")

    lines += ["", "## Вопросы на Q&A"]
    for i, q in enumerate(r.get("likely_committee_questions") or [], 1):
        lines.append(f"{i}. {q.get('question')} ({q.get('target_area')})")

    return "\n".join(lines).strip() + "\n"


def main() -> None:
    p = argparse.ArgumentParser(description="OSA.Edu: JSON -> LLM -> structured report")
    p.add_argument("input_json")
    p.add_argument("-o", "--output", default="structured_report.json")
    p.add_argument("--md", default=None)
    p.add_argument("--track", choices=["Industry", "Research", "Startup", "Education"], default="Research")
    p.add_argument("--provider", default="auto")
    p.add_argument("--model", default=None)
    p.add_argument("--base-url", default=None)
    p.add_argument("--api-key", default=None)
    args = p.parse_args()

    data = json.loads(Path(args.input_json).read_text(encoding="utf-8"))
    rep = generate_structured_report(data, track=args.track, provider=args.provider, api_key=args.api_key, base_url=args.base_url, model=args.model)
    Path(args.output).write_text(json.dumps(rep, ensure_ascii=False, indent=2), encoding="utf-8")
    md_path = args.md or str(Path(args.output).with_suffix(".md"))
    Path(md_path).write_text(rep["markdown"], encoding="utf-8")
    print(f"Saved: {args.output}, {md_path} ({rep['overall_criticality']}, {rep['readiness_score_0_10']}/10)")


if __name__ == "__main__":
    main()
