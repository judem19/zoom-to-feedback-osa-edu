# Multimodal Defense Evaluation Criteria (Audio + Slides + AI Talent Hub Rubric)

Summary of audio, video/slide, and rubric criteria for student defense evaluation in OSA.Edu, aligned with the updated **ITMO AI Talent Hub** assessment framework.

Because AI makes producing static artifacts (code, reports, slides) cheap, grading shifts from **"doing"** to **confirmed problem (input) -> measurable impact (output) -> live reasoning during defense & Q&A**. Delivery traits (pace, pauses, fillers) and text-dense slides **never reduce the final grade** (`affects_grade: false`).

## 0. Technical Filter (`tech_filter`, does not affect grade)

Prevents false conclusions when the student's microphone, connection, or screen share had technical issues.

| Criterion | Modality | Metric | Threshold | Action |
|---|---|---|---|---|
| High background noise | Audio (Silero-VAD mask) | `snr_db` | `< 10.0 dB` | Set `bad_audio_flag`, add recording warning |
| Quiet microphone | Audio | `rms_db` | `< -35.0 dBFS` | Set `bad_audio_flag` |
| Audio clipping | Audio | `clipping_rate_pct` | `> 0.5%` | Set `bad_audio_flag` |
| Low intelligibility | Audio (ASR) | `asr_avg_logprob` | `< -0.75` | Warn that transcript may contain errors |
| Missing screen share / black screen | Video (`ffmpeg` 1 FPS) | `black_screen_sec` | `> 30.0 s` | Flag missing slide frames (`slide_number: null`) |

## 1. Admission Blockers (`admission_blockers`)

Checked first from the aligned transcript (`unified_timeline`), slides (`slides_outline`), and student trajectory context:
1. **AI as central contribution** (not a superficial wrapper).
2. **AI tools disclosure (Human vs AI)** — explicit statement of what the student did personally vs what AI tools produced.
3. **Clear defense propositions** ("what hypothesis was proven", not merely "built a system").
4. **Verified personal contribution** (consistent across speech, Q&A, and trajectory/repo records).

## 2. Grade-Relevant Signals (`core`, ITMO AI Talent Hub `0–3` Track Rubric)

### Track Rubric (`0–3` scale, priority on Input: Confirmed Problem & Output: Impact)

| Criterion (`0–3`) | Industry | Research | Startup | Education |
|---|---|---|---|---|
| **Relevance (Problem)** | 6+ confirmations, pilot priority | Research gap & testable hypothesis | 25+ B2C or 12+ B2B interviews | Target audience research & segment |
| **Practical value** | Pilot agreed, prototype ready | Scientific community response | Retention >30% or 3–5 LOIs | 2+ scenarios, before/after metrics |
| **Novelty** | Comparison vs 2–3 analogs | Scientific contribution vs SOTA | Unfair Advantage, external review | UVP, comparison vs 5+ analogs |
| **Impact assessment** | Measurement method & thresholds | Experiments & results analysis | 10x better, unit economics hold | A/B or before/after effect size |
| **R&D & quality** | Tech note, logs, risks | Analytics, iteration plan | CI/CD, tests, monitoring | Tech Doc, metrics, LMS integration |
| **Scale** | Deployment guide | Limitations & roadmap | \$1B ambition, growth plan | Transfer package, external pilot |
| **Track-specific** | — | Publicity: Q1, A/A\* | External investments | Methodological soundness |
| **Defense (shared)** | Live problem-solving reasoning, hypothesis-testing velocity, independent speaking, and Q&A argumentation | | | |

### Objective Multimodal Signals for the Defense Criterion

| Defense Signal | Pipeline Output & Metrics | Threshold / Reference | Usage |
|---|---|---|---|
| **Verbatim reading from slides** | **`ROUGE-N`** (`rouge1_f1`, `rouge2_f1`) & **`ROUGE-L`** (`rougeL_f1`, `rougeL_recall`) between slide OCR (ref) and speech (hyp); RU+EN Unicode tokenizer (`ё -> е`, `min_ref_tokens = 5`) | Initial per-slide: `rouge2_f1 >= 0.15` or `rougeL_f1 >= 0.30` or `rougeL_recall >= 0.35`; defense: `avg_rouge2_f1 >= 0.10` or `avg_rougeL_f1 >= 0.25` or `>= 2` slides *(calibrated via `rouge_calibration_summary.json`)* | Catches exact phrase repetition (`ROUGE-2`) and in-order reading even with fillers (`ROUGE-L`) |
| **Reading from off-screen notes** | `pitch_std_semitones` + `sec_per_slide` | `pitch_std_semitones < 1.80 st` (`ROC-AUC = 0.634` on N=23 audio-only labels) | Complements `ROUGE-N`/`ROUGE-L` for monotone script reading |
| **Live reasoning & Q&A** (cap `3D` if unable to answer basic questions) | Role-labeled `qa_dialogue` (`STUDENT` / `COMMITTEE`) + `qa_revisited_slides` + `qa_student_wpm`, `avg_answer_latency_sec`, `student_qa_share_pct`, `wpm_ratio_qa_vs_pres` | Latency `> 5.0 s`, tempo ratio `< 0.70`; `qa_student_wpm` correlates `r = +0.68` with Q&A confidence | LLM evaluates reasoning depth with timestamped citations; slide revisits (`SSIM >= 0.93`) link questions to slides |
| **Problem -> Hypothesis -> Impact flow** | `unified_timeline` + `slides_outline` (preserving ML terms & RU/EN switches) | Full coverage & presentation time limit | LLM verifies hypothesis-testing cycles and real impact rather than artifact description |

## 3. Delivery & Slide-Design Tips (`soft`, `affects_grade: false`)

Shown as optional tips only when calibrated thresholds (fitted on 23 defenses via ROC-AUC + Youden's J) are exceeded.

| Tip | Modality | Metric | Threshold | Example Recommendation |
|---|---|---|---|---|
| Slow speaking rate | Audio | `speech_rate_wpm` | `< 93.5 WPM` (`AUC = 0.76`) | Try speaking slightly more dynamically to stay within time limits |
| Fast speaking rate | Audio | `speech_rate_wpm` | `> 115.8 WPM` (`AUC = 0.93`) | Add brief pauses after key takeaways so the committee can follow slides |
| Frequent fillers | Audio | `fillers_percent` | `> 1.59%` (`F1 = 0.70`) | Watch out for repeated discourse fillers; use brief silent pauses |
| Frequent / long pauses (`>= 1.5 s`) | Audio | `pauses_per_min` or `pause_ratio_pct` | `> 0.97/min` or `> 3.90%` (`AUC = 0.88`) | Rehearsing transitions between slides helps reduce long pauses |
| Monotone delivery | Audio | `pitch_std_semitones` | `< 1.80 semitones` | Emphasize key results and conclusions with vocal intonation |
| Text-dense slides | Video (OCR) | `overloaded_slide` | `>= 110` words or `>= 80` words shown `< 35 s` *(positively correlated with Q&A `r = +0.386` -> strictly soft)* | Condense dense text blocks into concise bullet points or diagrams |
| Slide pacing extremes | Video (`SSIM`) | `sec_per_slide` | `> 60.0 s` or `< 12.0 s` (median `33.7 s`) | Split long explanations across slides or allow extra time to read figures |

## 4. AI Roles, Calibration & Human-in-the-Loop Governance

- **No autonomous verdict:** AI has no independent position — final decisions and appeals remain with human experts.
- **Evidence-linked dossier:** Every evaluation point cites an exact `start..end` timestamp and `slide_number`, ready to plug into a student trajectory dashboard (e.g., Talent Track MCP).
- **Pre-defense coach mode:** Outputs blockers -> gaps -> improvements, timestamped quotes, and 5–7 likely committee questions.
- **Grading stability compensation (Supervisor role):** An independent second review pass flags disagreements (`Δ >= 1` on `0–3` or `Δ >= 5` on `0–100`) and highlights overly strict/lenient expert outliers for human review and next-season calibration.
