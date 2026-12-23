import unittest

from audio_pipeline import (
    align_transcript_with_slides,
    build_initial_prompt,
    compute_rouge_l,
    compute_rouge_n,
    compute_slide_rouge_metrics,
    count_fillers_and_repeats,
    detect_asr_hallucinations,
    evaluate_criteria_signals,
    suggest_qa_start,
    tokenize_words,
)


class TestAudioPipelinePureLogic(unittest.TestCase):
    def test_tokenize_words_skips_dashes(self):
        words = tokenize_words("Cross-validation — is a method, - tested 5 times!")
        self.assertEqual(words, ["cross-validation", "is", "a", "method", "tested", "5", "times"])

    def test_fillers_and_repeats(self):
        res = count_fillers_and_repeats("Well, sort of — uh, we we test the model.")
        self.assertEqual(res["filled_pauses_count"], 1)
        self.assertEqual(res["discourse_fillers_count"], 2)
        self.assertEqual(res["repeats_1gram"], 1)
        self.assertEqual(res["total_words"], 9)

    def test_detect_hallucinations(self):
        segs = [{"text": "Yes."}, {"text": "Yes."}, {"text": "Yes."}, {"text": "Yes."}, {"text": "Okay."}]
        self.assertEqual(detect_asr_hallucinations(segs), 2)

    def test_suggest_qa_start_cue_and_fallback(self):
        segs = [
            {"start": 10.0, "end": 15.0, "text": "Hello everyone"},
            {"start": 380.0, "end": 385.0, "text": "Thank you for your attention, ready for any questions."},
        ]
        t, src = suggest_qa_start(segs, 600.0)
        self.assertEqual((t, src), (385.0, "auto_cue"))

        t2, src2 = suggest_qa_start([{"start": 10.0, "end": 15.0, "text": "Plain text"}], 500.0)
        self.assertEqual((t2, src2), (300.0, "fallback_60pct"))

    def test_build_initial_prompt_deduplicates_slide_terms(self):
        prompt = build_initial_prompt("Base.", ["TabPFN", "tabpfn", "Wasserstein", "  "])
        self.assertIn("TabPFN, Wasserstein", prompt)
        self.assertEqual(prompt.lower().count("tabpfn"), 1)

    def test_evaluate_criteria_signals_levels(self):
        sig = evaluate_criteria_signals(
            audio_quality={"snr_db": 8.0, "rms_db": -20.0, "clipping_rate_pct": 0.0, "asr_avg_logprob": -0.2},
            speech_metrics={
                "speech_rate_wpm": 125.0,
                "fillers_percent": 2.1,
                "pauses_per_min": 1.2,
                "pause_ratio_pct": 4.5,
                "pitch_std_semitones": 1.5,
            },
            qa_metrics={"avg_answer_latency_sec": 6.2, "wpm_ratio_qa_vs_pres": 0.65},
        )
        self.assertTrue(sig["bad_audio_flag"])
        self.assertEqual(len(sig["tech_filter"]), 1)
        self.assertEqual(len(sig["core_signals"]), 3)
        self.assertEqual(len(sig["soft_tips"]), 3)
        self.assertTrue(all(tip["affects_grade"] is False for tip in sig["soft_tips"]))

    def test_align_transcript_with_slides_issue_40(self):
        audio_result = {
            "pauses": [{"start": 132.5, "end": 135.0, "duration": 2.5, "section": "presentation"}],
            "presentation_transcript": [
                {"start": 125.0, "end": 132.5, "text": "As you can see, our approach outperforms the baseline."},
            ],
            "qa_dialogue": [
                {"start": 410.0, "end": 416.0, "role": "COMMITTEE", "text": "Which metrics did you use?"},
                {"start": 417.0, "end": 425.0, "role": "STUDENT", "text": "We evaluated with F1 and ROC-AUC."},
            ],
        }
        slides = [
            {"slide_number": 5, "start": 100.0, "end": 160.0, "slide_description": "Comparison of experimental results"},
            {"slide_number": 8, "start": 400.0, "end": 500.0, "slide_description": "Conclusions and Q&A"},
        ]
        aligned = align_transcript_with_slides(audio_result, slides)
        self.assertEqual(len(aligned), 3)
        self.assertEqual(aligned[0]["slide_number"], 5)
        self.assertEqual(aligned[0]["speaker_id"], "student")
        self.assertEqual(aligned[0]["pauses_after_sec"], 2.5)
        self.assertEqual(aligned[1]["speaker_id"], "committee")
        self.assertEqual(aligned[2]["slide_number"], 8)

    def test_rouge_n_and_rouge_l_verbatim_vs_paraphrase_ru(self):
        slide = "Метод слияния моделей позволяет объединить веса без полного переобучения на новых данных"
        # Exact verbatim reading (with ё/е normalization)
        verbatim = "Метод слияния моделей позволяет объединить веса без полного переобучения на новых данных."
        m_verb = compute_slide_rouge_metrics(slide, verbatim)
        self.assertEqual(m_verb["rouge1_f1"], 1.0)
        self.assertEqual(m_verb["rouge2_f1"], 1.0)
        self.assertEqual(m_verb["rougeL_f1"], 1.0)

        # Reading with filler interruptions: ROUGE-L recall stays 1.0 while ROUGE-2 drops
        with_fillers = "Ну метод ээ слияния моделей как бы позволяет объединить веса без полного ээ переобучения на новых данных"
        m_fill = compute_slide_rouge_metrics(slide, with_fillers)
        self.assertEqual(m_fill["rougeL_recall"], 1.0)
        self.assertLess(m_fill["rouge2_f1"], m_verb["rouge2_f1"])
        self.assertGreater(m_fill["rougeL_f1"], m_fill["rouge2_f1"])

        # Same vocabulary in reversed/paraphrased order: ROUGE-1 stays moderate, ROUGE-2 & ROUGE-L drop sharply
        paraphrase = "На новых данных переобучения полного нет, потому что веса моделей объединяются иначе"
        m_para = compute_slide_rouge_metrics(slide, paraphrase)
        self.assertLess(m_para["rouge2_f1"], 0.25)
        self.assertLess(m_para["rougeL_f1"], m_verb["rougeL_f1"])

        # Inflected Russian reading: exact ROUGE-2 drops, stemmed ROUGE-2/L stay high
        slide_inf = "Разработка методов слияния моделей для новых данных"
        speech_inf = "Мы разработали методы слиянием модели для новыми данными и проверили качество"
        m_inf = compute_slide_rouge_metrics(slide_inf, speech_inf)
        self.assertGreater(m_inf["rouge2_stem_f1"], m_inf["rouge2_f1"])
        self.assertGreater(m_inf["rougeL_stem_f1"], m_inf["rougeL_f1"])
        self.assertGreater(m_inf["elaboration_ratio"], 1.0)
        self.assertFalse(m_inf["is_text_slide"])  # 7 tokens < 10
        self.assertTrue(m_verb["is_text_slide"])  # 13 tokens >= 10

    def test_rouge_short_slide_guard_and_en(self):
        # Slides with <5 tokens should not produce noisy 1.0 scores
        short_r = compute_rouge_n("Title slide", "Title slide", n=1)
        self.assertEqual(short_r["f1"], 0.0)
        short_l = compute_rouge_l("Title slide", "Title slide")
        self.assertEqual(short_l["f1"], 0.0)

        # Mixed EN + digits
        en_slide = "Baseline model achieves 92 percent accuracy on test dataset"
        en_speech = "Our baseline model achieves 92 percent accuracy on test dataset."
        r2 = compute_rouge_n(en_slide, en_speech, n=2)
        rl = compute_rouge_l(en_slide, en_speech)
        self.assertEqual(r2["recall"], 1.0)
        self.assertEqual(rl["recall"], 1.0)
        self.assertGreater(rl["f1"], 0.9)

    def test_evaluate_criteria_signals_with_slide_metrics(self):
        sig = evaluate_criteria_signals(
            audio_quality={"snr_db": 55.0, "rms_db": -22.0, "clipping_rate_pct": 0.0, "asr_avg_logprob": -0.2},
            speech_metrics={
                "speech_rate_wpm": 105.0,
                "fillers_percent": 0.8,
                "pauses_per_min": 0.5,
                "pause_ratio_pct": 2.0,
                "pitch_std_semitones": 2.1,
            },
            qa_metrics={"avg_answer_latency_sec": 1.2, "wpm_ratio_qa_vs_pres": 1.0},
            slide_metrics={
                "black_screen_sec": 45.0,
                "avg_rouge2_f1": 0.22,
                "avg_rougeL_f1": 0.34,
                "high_rouge_read_slides": 3,
                "overloaded_slides": 2,
                "sec_per_slide": 75.0,
            },
        )
        self.assertFalse(sig["bad_audio_flag"])
        self.assertTrue(any(x["code"] == "long_black_screen" for x in sig["tech_filter"]))
        self.assertTrue(any(x["code"] == "verbatim_reading_from_slides" for x in sig["core_signals"]))
        soft_codes = {x["code"] for x in sig["soft_tips"]}
        self.assertIn("overloaded_slides", soft_codes)
        self.assertIn("slow_slide_pacing", soft_codes)
        self.assertTrue(all(x["affects_grade"] is False for x in sig["soft_tips"]))


class TestLLMReportPipeline(unittest.TestCase):
    def test_build_llm_input_payload_from_cohort_record(self):
        from llm_report import build_llm_input_payload

        sample = {
            "defense_id": "summer_nir_09",
            "lang": "ru",
            "snr_db": 52.0,
            "rms_db": -21.0,
            "asr_logprob": -0.22,
            "speech_wpm": 102.0,
            "artic_wpm": 115.0,
            "fillers_pct": 2.4,
            "pauses_per_min": 1.1,
            "pitch_std_st": 1.51,
            "avg_rougeL_f1": 0.219,
            "avg_rouge2_f1": 0.135,
            "qa_student_wpm": 96.0,
            "wpm_ratio_qa_vs_pres": 0.83,
            "qa_answer_latency_sec": 2.1,
        }
        payload = build_llm_input_payload(sample, track="Research")
        self.assertEqual(payload["defense_id"], "summer_nir_09")
        self.assertEqual(payload["track"], "Research")
        self.assertIn("criteria_signals", payload)
        core_codes = {s["code"] for s in payload["criteria_signals"]["core_signals"]}
        self.assertIn("verbatim_reading_from_slides", core_codes)
        self.assertTrue(payload["track_rubric_0_3"])

    def test_parse_llm_json_response_with_markdown_fences(self):
        from llm_report import parse_llm_json_response

        raw = 'Вот результат:\n```json\n{"overall_criticality": "warning", "readiness_score_0_10": 7.5}\n```'
        parsed = parse_llm_json_response(raw)
        self.assertEqual(parsed["overall_criticality"], "warning")
        self.assertEqual(parsed["readiness_score_0_10"], 7.5)

    def test_generate_structured_report_offline_calibrated(self):
        from llm_report import generate_structured_report

        defense = {
            "defense_id": "summer_nir_13",
            "lang": "ru",
            "snr_db": 55.0,
            "rms_db": -20.0,
            "asr_logprob": -0.18,
            "speech_wpm": 108.0,
            "fillers_pct": 2.2,
            "pauses_per_min": 0.4,
            "pitch_std_st": 1.86,
            "avg_rougeL_f1": 0.284,
            "avg_rouge2_f1": 0.145,
            "qa_student_wpm": 102.0,
            "wpm_ratio_qa_vs_pres": 0.94,
            "qa_answer_latency_sec": 1.5,
            "presentation_transcript": [
                {"start": 0.0, "end": 10.0, "text": "Я лично разработал модель и получил прирост F1 с 0.00 до 0.70."}
            ],
        }
        report = generate_structured_report(defense, track="Industry", provider="offline")
        self.assertEqual(report["meta"]["mode"], "offline_calibrated")
        self.assertEqual(report["track"], "Industry")
        self.assertIn(report["overall_criticality"], ("ok", "warning", "critical"))
        self.assertGreaterEqual(len(report["recommendations"]), 1)
        self.assertGreaterEqual(len(report["likely_committee_questions"]), 5)
        self.assertTrue(all(t["affects_grade"] is False for t in report["soft_tips"]))
        self.assertIn("# Zoom-to-Feedback (OSA.Edu)", report["markdown"])

    def test_generate_structured_report_live_mocked_llm(self):
        from unittest.mock import patch
        import llm_report

        mock_json = (
            '{"overall_criticality": "ok", "readiness_score_0_10": 8.8, '
            '"overall_verdict": "Отличная защита.", '
            '"soft_tips": [{"area": "Филлеры", "tip": "Снизить ну/ээ", "affects_grade": true}]}'
        )
        with patch.object(llm_report, "_call_openai_compatible", return_value=(mock_json, {"total_tokens": 321})):
            report = llm_report.generate_structured_report(
                defense_json={"defense_id": "test_live", "speech_wpm": 105.0},
                track="Research",
                provider="openai",
                api_key="sk-test-key",
            )
        self.assertEqual(report["meta"]["mode"], "llm_live")
        self.assertEqual(report["overall_criticality"], "ok")
        self.assertEqual(report["readiness_score_0_10"], 8.8)
        # Must strictly enforce affects_grade=False on soft_tips even if LLM returned True!
        self.assertFalse(report["soft_tips"][0]["affects_grade"])

    def test_generate_structured_report_fallback_on_llm_error(self):
        from unittest.mock import patch
        import llm_report

        with patch.object(llm_report, "_call_openai_compatible", side_effect=RuntimeError("API timeout")):
            report = llm_report.generate_structured_report(
                defense_json={"defense_id": "test_err", "speech_wpm": 105.0},
                track="Startup",
                provider="openai",
                api_key="sk-test-key",
            )
        self.assertEqual(report["meta"]["mode"], "offline_fallback_after_error")
        self.assertIn("API timeout", report["meta"]["llm_error"])
        self.assertEqual(report["track"], "Startup")
        self.assertTrue(report["markdown"])


if __name__ == "__main__":
    unittest.main()
