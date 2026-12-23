#!/usr/bin/env python3
"""
OSA.Edu — Multimodal Defense Evaluation Web Server (AIST Lab, ITMO).

Uses Python standard library + audio_module/audio_pipeline.py directly.
Zero external pip dependencies required to launch the web interface and live analyzer.

Usage:
    python3 web_app/server.py --port 8080
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import subprocess
import sys
import threading
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List
from urllib.parse import urlparse

ROOT_DIR = Path(__file__).resolve().parent.parent
WEB_DIR = Path(__file__).resolve().parent
STATIC_DIR = WEB_DIR / "static"
AUDIO_MODULE_DIR = ROOT_DIR / "audio_module"

if str(AUDIO_MODULE_DIR) not in sys.path:
    sys.path.insert(0, str(AUDIO_MODULE_DIR))

from audio_pipeline import (  # noqa: E402
    DEFAULT_THRESHOLDS,
    FILLED_PAUSES,
    MULTIWORD_FILLERS,
    SINGLE_FILLERS,
    compute_slide_rouge_metrics,
    count_fillers_and_repeats,
    evaluate_criteria_signals,
    tokenize_rouge,
)
from llm_report import generate_structured_report  # noqa: E402


def load_json_file(path: Path) -> Dict[str, Any]:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def highlight_speech_tokens(slide_text: str, speech_text: str) -> Dict[str, Any]:
    """Finds matched filler spans and overlapping slide words for UI highlighting."""
    slide_toks = set(tokenize_rouge(slide_text, stem=True))
    speech_lower = speech_text.lower()

    matched_fillers: List[str] = []
    for phrase in MULTIWORD_FILLERS:
        if re.search(rf"(?<!\w){re.escape(phrase)}(?!\w)", speech_lower):
            matched_fillers.append(phrase)
    for w in re.findall(r"[а-яёa-z0-9]+", speech_lower):
        if (w in FILLED_PAUSES or w in SINGLE_FILLERS) and w not in matched_fillers:
            matched_fillers.append(w)

    speech_toks_raw = re.findall(r"[а-яёa-z0-9]+", speech_lower)
    speech_toks_stem = tokenize_rouge(speech_text, stem=True)
    matched_slide_words = sorted(
        {raw for raw, st in zip(speech_toks_raw, speech_toks_stem) if st in slide_toks and len(raw) >= 3}
    )

    return {
        "matched_fillers": matched_fillers[:20],
        "matched_slide_words": matched_slide_words[:40],
    }


def evaluate_live_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Runs real audio_pipeline.py metrics + criteria engine on user-submitted inputs."""
    slide_text = str(payload.get("slide_text", ""))
    speech_text = str(payload.get("speech_text", ""))
    thresholds = {**DEFAULT_THRESHOLDS, **(payload.get("thresholds") or {})}

    rouge = compute_slide_rouge_metrics(slide_text, speech_text)
    fillers = count_fillers_and_repeats(speech_text)
    highlights = highlight_speech_tokens(slide_text, speech_text)

    # Acoustic & video telemetry (either from form sliders or defaults)
    snr_db = payload.get("snr_db", 42.0)
    rms_db = payload.get("rms_db", -20.0)
    clipping_rate_pct = payload.get("clipping_rate_pct", 0.0)
    asr_avg_logprob = payload.get("asr_avg_logprob", -0.22)
    black_screen_sec = payload.get("black_screen_sec", 0.0)

    speech_wpm = float(payload.get("speech_wpm", 104.0))
    pauses_per_min = float(payload.get("pauses_per_min", 0.6))
    pause_ratio_pct = float(payload.get("pause_ratio_pct", 2.1))
    pitch_std_st = float(payload.get("pitch_std_st", 2.05))

    qa_latency = payload.get("avg_answer_latency_sec", 1.8)
    wpm_ratio = payload.get("wpm_ratio_qa_vs_pres", 0.96)

    slide_words = len(tokenize_rouge(slide_text, stem=False))
    sec_per_slide = float(payload.get("sec_per_slide", 34.0))
    overloaded_slides = int(payload.get("overloaded_slides", 1 if (slide_words >= 110 or (slide_words >= 80 and sec_per_slide < 35)) else 0))

    use_computed_fillers = payload.get("use_computed_fillers", True)
    fillers_pct = fillers["fillers_percent"] if (use_computed_fillers and fillers["total_words"] > 0) else float(payload.get("fillers_pct", 0.8))

    audio_quality = {
        "snr_db": snr_db,
        "rms_db": rms_db,
        "clipping_rate_pct": clipping_rate_pct,
        "asr_avg_logprob": asr_avg_logprob,
    }
    speech_metrics = {
        "speech_rate_wpm": speech_wpm,
        "fillers_percent": fillers_pct,
        "pauses_per_min": pauses_per_min,
        "pause_ratio_pct": pause_ratio_pct,
        "pitch_std_semitones": pitch_std_st,
    }
    qa_metrics = {
        "avg_answer_latency_sec": qa_latency,
        "wpm_ratio_qa_vs_pres": wpm_ratio,
    }

    high_rouge_flag = int(
        rouge["rouge2_f1"] >= thresholds["rouge2_f1_slide"]
        or rouge["rougeL_f1"] >= thresholds["rougeL_f1_slide"]
        or rouge["rougeL_recall"] >= thresholds["rougeL_recall_slide"]
    )
    slide_metrics = {
        "black_screen_sec": black_screen_sec,
        "avg_rouge2_f1": rouge["rouge2_f1"],
        "avg_rougeL_f1": rouge["rougeL_f1"],
        "high_rouge_read_slides": 2 if high_rouge_flag else 0,
        "overloaded_slides": overloaded_slides,
        "sec_per_slide": sec_per_slide,
    }

    signals = evaluate_criteria_signals(
        audio_quality=audio_quality,
        speech_metrics=speech_metrics,
        qa_metrics=qa_metrics,
        thresholds=thresholds,
        slide_metrics=slide_metrics,
    )

    low_pitch = pitch_std_st < thresholds["pitch_std_st"]
    high_rouge = rouge["rougeL_f1"] >= thresholds["avg_rougeL_f1_defense"] or bool(high_rouge_flag)
    if low_pitch and high_rouge:
        profile = {"code": "both", "label": "Оба сигнала: чтение со слайда + монотонность", "tone": "danger"}
    elif high_rouge:
        profile = {"code": "slide_reading", "label": "Дословное чтение со слайда (ROUGE-L)", "tone": "warn"}
    elif low_pitch:
        profile = {"code": "notes_reading", "label": "Чтение с конспекта (монотонный голос)", "tone": "info"}
    else:
        profile = {"code": "independent", "label": "Свободная выразительная речь", "tone": "ok"}

    llm_input = {
        "schema": "osa_edu_llm_input_v2.1",
        "delivery_profile": profile["code"],
        "tech_filter": {
            "bad_audio_flag": signals["bad_audio_flag"],
            "warnings": signals["tech_filter"],
            "audio_quality": audio_quality,
            "black_screen_sec": black_screen_sec,
        },
        "core_signals": {
            "affects_grade": True,
            "flags": signals["core_signals"],
            "rouge": rouge,
            "pitch_std_semitones": pitch_std_st,
            "qa_metrics": qa_metrics,
        },
        "soft_tips": {
            "affects_grade": False,
            "tips": signals["soft_tips"],
            "speech_metrics": speech_metrics,
            "slide_words": slide_words,
            "sec_per_slide": sec_per_slide,
        },
    }

    return {
        "rouge": rouge,
        "fillers": fillers,
        "highlights": highlights,
        "slide_words": slide_words,
        "profile": profile,
        "criteria_signals": signals,
        "llm_input": llm_input,
    }


def evaluate_defense_record(defense: Dict[str, Any], thresholds: Dict[str, float] | None = None) -> Dict[str, Any]:
    """Evaluates one of the 23 real ITMO defenses using the exact audio_pipeline criteria engine."""
    thr = {**DEFAULT_THRESHOLDS, **(thresholds or {})}
    audio_quality = {
        "snr_db": defense.get("snr_db"),
        "rms_db": defense.get("rms_db", -20.0),
        "clipping_rate_pct": 0.0,
        "asr_avg_logprob": defense.get("asr_logprob", -0.2),
    }
    speech_metrics = {
        "speech_rate_wpm": defense.get("speech_wpm") or 0.0,
        "fillers_percent": defense.get("fillers_pct") or 0.0,
        "pauses_per_min": defense.get("pauses_per_min") or 0.0,
        "pause_ratio_pct": defense.get("pause_ratio_pct") or 0.0,
        "pitch_std_semitones": defense.get("pitch_std_st"),
    }
    qa_metrics = {
        "avg_answer_latency_sec": defense.get("qa_answer_latency_sec"),
        "wpm_ratio_qa_vs_pres": defense.get("wpm_ratio_qa_vs_pres"),
    }
    slide_metrics = {
        "black_screen_sec": defense.get("black_sec") or 0.0,
        "avg_rouge2_f1": defense.get("avg_rouge2_f1"),
        "avg_rougeL_f1": defense.get("avg_rougeL_f1"),
        "high_rouge_read_slides": defense.get("high_rouge_read_slides") or 0,
        "overloaded_slides": defense.get("overloaded_slides") or 0,
        "sec_per_slide": defense.get("sec_per_slide"),
    }
    return evaluate_criteria_signals(
        audio_quality=audio_quality,
        speech_metrics=speech_metrics,
        qa_metrics=qa_metrics,
        thresholds=thr,
        slide_metrics=slide_metrics,
    )


class OSAHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        # Clean concise logging
        sys.stdout.write(f"[OSA.Edu] {self.address_string()} - {format % args}\n")
        sys.stdout.flush()

    def _send_json(self, obj: Any, status: int = HTTPStatus.OK) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def _serve_file(self, file_path: Path) -> None:
        if not file_path.exists() or not file_path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return
        mime, _ = mimetypes.guess_type(str(file_path))
        if file_path.suffix == ".svg":
            mime = "image/svg+xml"
        elif file_path.suffix == ".js":
            mime = "application/javascript; charset=utf-8"
        elif file_path.suffix == ".css":
            mime = "text/css; charset=utf-8"
        elif file_path.suffix == ".html":
            mime = "text/html; charset=utf-8"
        data = file_path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/health":
            self._send_json({"status": "ok", "module": "audio_pipeline.py", "version": "2.1"})
            return

        if path == "/api/data":
            dataset = load_json_file(STATIC_DIR / "data" / "defenses_data.json")
            criteria = load_json_file(ROOT_DIR / "criteria_config.json")
            # Pre-attach live evaluated signals to every defense
            for d in dataset["defenses"]:
                d["evaluated_signals"] = evaluate_defense_record(d)
            self._send_json({
                "dataset": dataset,
                "criteria_config": criteria,
                "default_thresholds": DEFAULT_THRESHOLDS,
            })
            return

        if path == "/api/run-tests":
            env = os.environ.copy()
            env["PYTHONPATH"] = str(AUDIO_MODULE_DIR)
            proc = subprocess.run(
                [sys.executable, "-m", "unittest", "discover", "-s", str(AUDIO_MODULE_DIR), "-v"],
                capture_output=True,
                text=True,
                env=env,
            )
            combined = (proc.stdout + "\n" + proc.stderr).strip()
            lines = [ln for ln in combined.splitlines() if ln.strip()]
            passed = sum(1 for ln in lines if ln.strip().endswith("... ok"))
            self._send_json({
                "ok": proc.returncode == 0,
                "passed": passed,
                "output": combined,
            })
            return

        # Static assets
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        safe_path = (STATIC_DIR / rel).resolve()
        if not str(safe_path).startswith(str(STATIC_DIR.resolve())):
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        self._serve_file(safe_path)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError as exc:
            self._send_json({"error": f"Invalid JSON: {exc}"}, status=HTTPStatus.BAD_REQUEST)
            return

        if parsed.path == "/api/analyze-live":
            result = evaluate_live_payload(payload)
            self._send_json(result)
            return

        if parsed.path == "/api/evaluate-defense":
            defense = payload.get("defense") or {}
            thresholds = payload.get("thresholds")
            signals = evaluate_defense_record(defense, thresholds)
            self._send_json({"criteria_signals": signals})
            return

        if parsed.path == "/api/generate-report":
            defense = payload.get("defense") or {}
            # If live text payload was passed directly, run live audio_pipeline metrics first
            if "slide_text" in defense and "speech_text" in defense and "criteria_signals" not in defense:
                live = evaluate_live_payload(defense)
                defense = {
                    **live["llm_input"],
                    "slide_text": defense.get("slide_text", ""),
                    "speech_text": defense.get("speech_text", ""),
                    "criteria_signals": live["criteria_signals"],
                }
            criteria = load_json_file(ROOT_DIR / "criteria_config.json")
            report = generate_structured_report(
                defense_json=defense,
                criteria_config=criteria,
                track=str(payload.get("track") or "Research"),
                provider=str(payload.get("provider") or "auto"),
                api_key=(payload.get("api_key") or "").strip() or None,
                model=(payload.get("model") or "").strip() or None,
                base_url=(payload.get("base_url") or "").strip() or None,
            )
            self._send_json(report)
            return

        self._send_json({"error": "Unknown endpoint"}, status=HTTPStatus.NOT_FOUND)


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


_ACTIVE_SERVERS: Dict[int, ReusableThreadingHTTPServer] = {}


def start_background_server(host: str = "0.0.0.0", port: int = 8501) -> ReusableThreadingHTTPServer:
    """Starts (or cleanly restarts) the OSA.Edu server in a daemon thread (safe across Colab re-runs)."""
    # Shut down any previously started OSA.Edu server even across exec_module reloads
    prev_global = getattr(sys, "_osa_edu_server", None)
    if prev_global is not None:
        try:
            prev_global.shutdown()
            prev_global.server_close()
        except Exception:
            pass
        setattr(sys, "_osa_edu_server", None)

    server = None
    last_err: Exception | None = None
    for candidate_port in list(range(port, port + 20)) + [0]:
        try:
            server = ReusableThreadingHTTPServer((host, candidate_port), OSAHandler)
            break
        except OSError as exc:
            last_err = exc
    if server is None:
        raise last_err or OSError("Could not bind OSA.Edu server port")

    actual_port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, name=f"osa_edu_{actual_port}", daemon=True)
    thread.start()
    _ACTIVE_SERVERS[actual_port] = server
    setattr(sys, "_osa_edu_server", server)
    return server


def main() -> None:
    parser = argparse.ArgumentParser(description="OSA.Edu Web Interface Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8080, help="Bind port (default: 8080)")
    parser.add_argument("--open", action="store_true", help="Open browser automatically")
    args = parser.parse_args()

    server = ReusableThreadingHTTPServer((args.host, args.port), OSAHandler)
    url = f"http://{args.host}:{args.port}"
    print(f"OSA.Edu Web Interface running at {url}")
    print("Press Ctrl+C to stop.")
    if args.open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping OSA.Edu server...")
        server.server_close()


if __name__ == "__main__":
    main()
