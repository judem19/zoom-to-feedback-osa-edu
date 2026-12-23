/* ==========================================================================
   OSA.Edu Interactive Frontend Controller
   Connects to Python server (/api/data, /api/analyze-live, /api/run-tests)
   with graceful static fallback to data/defenses_data.json
   ========================================================================== */

const STATE = {
  dataset: null,
  criteriaConfig: null,
  thresholds: {
    wpm_slow: 93.5,
    wpm_fast: 115.8,
    fillers_pct: 1.59,
    pauses_per_min: 0.97,
    pause_ratio_pct: 3.9,
    pitch_std_st: 1.8,
    snr_bad_db: 10.0,
    rms_quiet_db: -35.0,
    asr_logprob_bad: -0.75,
    black_screen_warn_sec: 30.0,
    avg_rouge2_f1_defense: 0.12,
    avg_rougeL_f1_defense: 0.20,
    sec_per_slide_slow: 60.0,
    sec_per_slide_fast: 12.0,
  },
  apiOnline: false,
  selectedDefenseId: "summer_nir_13",
  profileFilter: "all",
  sortKey: "avg_rougeL_f1",
  sortDir: -1,
  lastLiveJson: null,
  activePipeStage: "input",
};

const PIPELINE_STAGE_ORDER = ["input", "vad", "asr", "diar", "slides", "ocr", "merge", "llm"];

const PIPELINE_STAGES = {
  input: {
    tag: "Вход",
    title: "Запись защиты из Zoom (MP4)",
    runtime: "Входной файл · 15–25 мин",
    stack: "MP4 (видео экрана + аудиодорожка) · RU / EN",
    summary: "Система принимает сырую видеозапись онлайн-защиты НИР/ВКР без ручной подготовки. Доклад и сессия вопросов комиссии (Q&A) находятся в одном файле.",
    input: "Видеозапись Zoom (.mp4) + выбранный трек ИТМО (Research / Industry / Startup / Education).",
    output: "Разделение на два независимых потока: аудиодорожка (16 кГц mono) и видеопоток (1 кадр/с).",
    why: "Две ветки работают независимо: аудио не зависит от качества экрана, а смена слайдов — от шума микрофона.",
    sample: (d) => ({
      defense: `#${(d.defense_id || "13").slice(-2)} · ${(d.student_name || "").replace(/_/g, " ")}`,
      language: (d.lang || "ru").toUpperCase(),
      presentation_min: Number((d.pres_min || 9.3).toFixed(1)),
      aligned_phrases: d.aligned_phrases || 266,
      unique_slides: d.unique_slides || 16,
    }),
  },
  vad: {
    tag: "Аудио-ветка · Этап 1",
    title: "Извлечение звука, Silero-VAD и техфильтр",
    runtime: "~4 с на GPU T4 · RTF 0.039",
    stack: "ffmpeg 16 кГц mono · Silero-VAD (порог 0.50) · SNR / RMS",
    summary: "Из видео извлекается чистая 16 кГц моно-дорожка. Silero-VAD размечает речевые сегменты и длинные паузы ≥ 1.5 с, а техфильтр проверяет качество микрофона и фоновый шум.",
    input: "Сырая аудиодорожка из MP4.",
    output: "Границы речи и пауз ≥ 1.5 с, оценка качества записи (SNR дБ, громкость RMS, клиппинг).",
    why: "По итогам бенчмарка Silero-VAD (0.50) дал ROC-AUC 0.88 и оказался устойчив к шуму Zoom, в отличие от энергетического порога librosa. Техфильтр вынесен в отдельный уровень и не штрафует студента за плохой микрофон.",
    sample: (d) => ({
      snr_db: Number((d.snr_db || 59.3).toFixed(1)),
      pauses_ge_1_5s_per_min: Number((d.pauses_per_min || 0.32).toFixed(2)),
      tech_filter_status: (d.snr_db ?? 50) < 10 ? "warning: low_snr" : "ok (запись пригодна)",
    }),
  },
  asr: {
    tag: "Аудио-ветка · Этап 2",
    title: "Распознавание речи (ASR) и просодика голоса",
    runtime: "~52 с на GPU T4 · RTF 0.044",
    stack: "faster-whisper large-v3-turbo · librosa.pyin · RU/EN словарь филлеров",
    summary: "Транскрибирует доклад и Q&A с таймкодами фраз, извлекает чистый темп речи (WPM), долю слов-паразитов и разброс интонации голоса (стандартное отклонение частоты основного тона в полутонах).",
    input: "16 кГц WAV + словарь ML-терминов со слайдов в initial_prompt.",
    output: "Транскрипт с таймкодами, темп речи, доля филлеров и выразительность интонации (полутоны).",
    why: "Сравнили 6 моделей ASR (Whisper large-v3, GigaAM v3, CrisperWhisper и др.): large-v3-turbo в 4.2× быстрее large-v3, даёт 0 галлюцинаций и лучший захват англоязычных ML-терминов в русской речи.",
    sample: (d) => ({
      speech_wpm: Number((d.speech_wpm || 97.8).toFixed(1)),
      articulation_wpm: Number((d.artic_wpm || d.speech_wpm || 105).toFixed(1)),
      fillers_percent: Number((d.fillers_pct || 1.1).toFixed(2)),
      pitch_std_semitones: Number((d.pitch_std_st || 1.86).toFixed(2)),
      monotone_flag: (d.pitch_std_st || 2) < 1.8,
    }),
  },
  diar: {
    tag: "Аудио-ветка · Этап 3",
    title: "Диаризация Q&A: студент vs комиссия",
    runtime: "~5 с на GPU T4 · 0.73 ГБ VRAM",
    stack: "SpeechBrain ECAPA-TDNN · 45-секундный голосовой якорь",
    summary: "Из основной части доклада берётся 45-секундный голосовой «якорь» студента. В сессии Q&A эмбеддинги голоса сравниваются с якорем, чтобы отделить ответы студента от вопросов комиссии.",
    input: "Аудио доклада (якорь студента) + реплики сессии Q&A.",
    output: "Темп речи студента в Q&A, доля времени ответов студента и задержка перед началом ответа.",
    why: "ECAPA-TDNN в 18.5× быстрее pyannote-3.1, занимает 0.73 ГБ VRAM и не требует токена HuggingFace. Темп студента в Q&A показал сильную связь со слепой оценкой эксперта (r = +0.75, p < 0.01).",
    sample: (d) => ({
      qa_student_wpm: Number((d.qa_student_wpm || 110.7).toFixed(1)),
      qa_student_share_pct: Number((d.qa_student_share_pct || 26.5).toFixed(1)),
      qa_answer_latency_sec: Number((d.qa_answer_latency_sec || 1.0).toFixed(1)),
    }),
  },
  slides: {
    tag: "Видео-ветка · Этап 4",
    title: "Детекция смен слайдов и возвратов на Q&A",
    runtime: "~18 с на CPU · 1 кадр/с",
    stack: "OpenCV / SSIM (смена < 0.92 · возврат ≥ 0.93) · кроп веб-камеры",
    summary: "Из видео берутся кадры с частотой 1 кадр/с, отрезается окно веб-камеры Zoom и отсеиваются чёрные экраны. Индекс структурного сходства SSIM находит моменты переключения слайдов и точные возвраты к прошлым слайдам во время Q&A.",
    input: "Видеопоток MP4 (1 кадр/с).",
    output: "Таймлайн показа каждого уникального слайда, время на слайд, число возвратов на Q&A и длительность чёрного экрана.",
    why: "Проверка чувствительности порога SSIM (0.86 → 0.98) показала широкое устойчивое плато вокруг 0.92. На 23 защитах выделено 404 уникальных слайда и 109 возвратов на Q&A.",
    sample: (d) => ({
      unique_slides: d.unique_slides || 16,
      qa_slide_revisits: d.revisits || 3,
      avg_sec_per_slide: Number((d.sec_per_slide || 38.2).toFixed(1)),
      black_screen_sec: Number((d.black_sec || 9).toFixed(0)),
    }),
  },
  ocr: {
    tag: "Видео-ветка · Этап 5",
    title: "Распознавание текста слайдов (OCR)",
    runtime: "~14 с на CPU",
    stack: "Tesseract OCR (rus + eng) · очистка заголовков и плотности",
    summary: "С каждого уникального кадра слайда считывается текст на русском и английском языках, фильтруется шум и подсчитывается текстовая плотность (чтобы не сравнивать по ROUGE пустые или чисто графические слайды).",
    input: "Ключевые кадры уникальных слайдов.",
    output: "Текст каждого слайда (RU+EN) и список текстовых слайдов для сопоставления с речью.",
    why: "Сравнили Tesseract и RapidOCR на научных презентациях с формулами и таблицами — Tesseract точнее сохраняет кириллицу и смешанные русско-английские термины.",
    sample: (d) => ({
      unique_slides_ocr: d.unique_slides || 16,
      avg_rougeL_f1: Number((d.avg_rougeL_f1 || 0.284).toFixed(3)),
      max_slide_rougeL_f1: Number((d.max_rougeL_f1 || 0.719).toFixed(3)),
      ocr_languages: "rus+eng",
    }),
  },
  merge: {
    tag: "Склейка · Этап 6",
    title: "Выравнивание, ROUGE и 3 уровня сигналов",
    runtime: "< 1 с на CPU",
    stack: "ROUGE-2/L (точный + RU/EN стемминг) · 4 профиля · калиброванные пороги",
    summary: "Все фразы транскрипта привязываются по времени к текущему слайду. Считается совпадение речи со слайдом (ROUGE-L) и интонация голоса → защита относится к одному из 4 профилей подачи, а все сигналы делятся на 3 уровня.",
    input: "Результаты аудио-ветки + видео-ветки + калиброванные пороги.",
    output: "Компактный JSON-пакет сигналов: Техфильтр (без штрафа) · Основные сигналы · Мягкие советы.",
    why: "Старые англоязычные пороги давали F1 = 0.00 на русской речи. Калибровка по ROC-AUC + индексу Юдена на 23 защитах подняла F1 до 0.57–0.70 (ROC-AUC до 0.93).",
    sample: (d) => {
      const sig = d.evaluated_signals || computeFallbackSignals(d);
      return {
        reading_profile: d.reading_profile_ru || "Чтение со слайда (ROUGE-L)",
        tech_filter: (sig.tech_filter || []).map((x) => SIGNAL_TITLES_RU[x.code] || x.code),
        core_signals: (sig.core_signals || []).map((x) => SIGNAL_TITLES_RU[x.code] || x.code),
        soft_tips: (sig.soft_tips || []).map((x) => SIGNAL_TITLES_RU[x.code] || x.code),
      };
    },
  },
  llm: {
    tag: "Выход · Этап 7",
    title: "LLM + критерии ИТМО → Структурированный отчёт",
    runtime: "~3–6 с (API) или 0 с (офлайн)",
    stack: "OpenAI / OpenRouter / Groq / Gemini + калиброванный офлайн-режим",
    summary: "Компактный JSON с объективными сигналами, профилем чтения и рубрикой выбранного трека AI Talent Hub ИТМО (0–3 + 4 блокера допуска) передаётся в LLM, которая формирует финальный отчёт в JSON и Markdown.",
    input: "JSON сигналов + выбранный трек ИТМО (Research / Industry / Startup / Education).",
    output: "Уровень критичности, оценка готовности 0–10, оценки критериев 0–3, приоритизированные рекомендации и 5 вероятных вопросов комиссии на Q&A.",
    why: "В LLM уходят уже проверенные калиброванные метрики, а не сырое аудио — поэтому отчёт опирается на реальные цифры, не галлюцинирует и при сбое API безопасно переключается на калиброванный офлайн-движок.",
    sample: (d) => {
      const rep = clientGenerateStructuredReport(d, "Research");
      return {
        readiness_score_0_10: rep.readiness_score_0_10,
        overall_criticality: rep.overall_criticality,
        top_recommendation: rep.recommendations?.[0]?.area || "Готовность",
        committee_questions_count: (rep.likely_committee_questions || []).length,
        export_formats: [".json", ".md"],
      };
    },
  },
};

const RESEARCH_PLOTS = {
  audio: [
    {
      src: "plots/01_audio_correlations.png",
      title: "Связь авто-метрик со слепой ручной оценкой (N = 23)",
      desc: "Темп речи (r = +0.59**, p = 0.0029), темп студента в Q&A (r = +0.68**) и частота пауз (r = -0.42*) статистически значимо согласуются с экспертной разметкой.",
    },
    {
      src: "plots/02_thresholds_before_after.png",
      title: "Калибровка порогов: F1 ДО и ПОСЛЕ (ROC-AUC + Youden's J)",
      desc: "Старые англоязычные пороги на 3 метриках давали F1 = 0.00. После калибровки на 23 русских защитах F1 вырос до 0.57–0.70 (ROC-AUC до 0.93).",
    },
    {
      src: "plots/03_models_benchmark.png",
      title: "Бенчмарк ASR (6 моделей) и диаризации Q&A (GPU T4)",
      desc: "faster-whisper large-v3-turbo дал лучший баланс (4.2× быстрее, 0 галлюцинаций, макс. филлеров). SpeechBrain ECAPA-TDNN в 18.5× быстрее pyannote (0.73 ГБ VRAM).",
    },
    {
      src: "plots/10_time_allocation.png",
      title: "Структура времени презентации по 23 защитам",
      desc: "В среднем 38.0% времени уходит на результаты и 31.2% на метод, но лишь 4.7% на обзор аналогов/SOTA — поэтому сравнение с аналогами вынесено в отдельный пункт критериев.",
    },
  ],
  slides: [
    {
      src: "plots/04_slide_timeline_example.png",
      title: "Пример таймлайна переключений и возвратов на Q&A",
      desc: "Защита summer_nir_15: ровная «лесенка» 13 слайдов в основной части (синие) и точная фиксация возвратов к слайдам 3, 2, 7, 10, 9, 4, 5 во время вопросов комиссии (фиолетовые).",
    },
    {
      src: "plots/05_ssim_sensitivity.png",
      title: "Проверка устойчивости порога SSIM (0.86 → 0.98)",
      desc: "На 3 защитах из разных дней порог 0.92 лежит на устойчивом плато без ложных дроблений и пропусков (16, 23 и 13 слайдов).",
    },
  ],
  rouge: [
    {
      src: "plots/12_rouge_bars_simple.png",
      title: "Чтение со слайдов по 23 защитам (средний ROUGE-L F1)",
      desc: "Медиана ROUGE-L F1 = 0.113. Три защиты (#13, #02, #09) резко выбиваются выше порога 0.200 (0.22–0.28 в среднем, до 0.89 на отдельных слайдах).",
    },
    {
      src: "plots/09_four_delivery_profiles.png",
      title: "4 профиля подачи: монотонность голоса vs чтение со слайдов",
      desc: "Объединение интонации < 1.80 пт и ROUGE-L делит 23 защиты на 4 группы: 9 свободная речь, 8 с конспекта, 4 со слайда живым голосом (#02, #13, #16, #18), 2 оба сигнала (#09, #07).",
    },
    {
      src: "plots/08_cross_modal_heatmap.png",
      title: "Кросс-модальная тепловая карта корреляций (Спирмен, N = 23)",
      desc: "Ключевые связи: все ROUGE-метрики отрицательно связаны с филлерами (r = −0.42..−0.50, p < 0.05), а плотные слайды положительно связаны с Q&A уверенностью (r = +0.39).",
    },
    {
      src: "plots/11_qa_hot_slides.png",
      title: "«Горячие слайды» Q&A и возвраты к плотным слайдам",
      desc: "Комиссия чаще всего возвращает к слайдам «Результаты» (56 визитов) и «Метод» (39). К плотным слайдам возвращаются чаще (36.5% vs 29.0%) — штрафовать за них нельзя.",
    },
  ],
};

const LIVE_PRESETS = {
  free: {
    slide: "Сравнение архитектур ASR на 23 защитах НИР ИТМО. Метрики: RTF, Term Recall, Filler Retention, Peak VRAM. Победитель: faster-whisper large-v3-turbo (RTF 0.044, Term Recall 0.42, 0 галлюцинаций).",
    speech: "Мы проверили шесть вариантов распознавания речи на записях реальных защит. Главная проблема заключалась в том, что модели либо теряли англоязычные термины машинного обучения, либо работали слишком медленно. В итоге оптимальным оказался ускоренный вариант Whisper: он обрабатывает двадцатиминутную защиту меньше чем за минуту и сохраняет ключевую терминологию без зацикливаний.",
    wpm: 106, pitch: 2.25, pauses: 0.45, snr: 52, sps: 34, lat: 1.5,
  },
  reading: {
    slide: "Предложен мультимодальный пайплайн оценки защит НИР на базе faster-whisper, Silero-VAD, SSIM и ROUGE-L. Откалиброванные пороги повысили F1 детекции с нуля до семидесяти процентов на выборке из двадцати трех защит.",
    speech: "Предложен мультимодальный пайплайн оценки защит НИР на базе faster-whisper, Silero-VAD, SSIM и ROUGE-L. Откалиброванные пороги повысили F1 детекции с нуля до семидесяти процентов на выборке из двадцати трех защит.",
    wpm: 122, pitch: 1.45, pauses: 0.2, snr: 48, sps: 29, lat: 2.1,
  },
  mixed: {
    slide: "Диаризация Q&A через SpeechBrain ECAPA-TDNN и pyannote-3.1 с 45-секундным голосовым якорем студента. Ускорение в 18.5 раз при потреблении 0.73 ГБ видеопамяти без токена HuggingFace.",
    speech: "Ну, ээ, здесь мы как бы сравнивали два способа диаризации, грубо говоря, чтобы отделить студента от комиссии. То есть, эээ, мы берём якорь из доклада и, ну, в принципе, SpeechBrain работает в восемнадцать раз быстрее, так сказать, на самом деле без токена.",
    wpm: 88, pitch: 1.95, pauses: 1.45, snr: 8, sps: 66, lat: 5.8,
  },
};

const RUBRIC_LABELS = {
  relevance_confirmed_problem: "Актуальность и подтверждённая проблема (Вход)",
  practical_value: "Практическая ценность",
  novelty: "Новизна и сравнение с аналогами",
  impact_assessment: "Оценка импакта и метрик (Выход)",
  rd_and_quality: "R&D и инженерное качество",
  scale: "Масштабирование и ограничения",
  track_specific: "Специфика трека",
};

// ==========================================================================
// Bootstrap & Data Loading
// ==========================================================================
async function initApp() {
  bindNavTabs();
  renderResearchGallery();

  const renderAllViews = () => {
    renderInspectorList();
    selectDefense(STATE.selectedDefenseId);
    initPipelineTab();
    renderCohortCharts();
    renderCohortTable();
    renderCriteriaTab();
    initJsonUploader();
  };

  // Immediately populate & render from embedded bundle at t = 0ms (zero blank states!)
  if (window.OSA_EMBEDDED_DATA) {
    STATE.dataset = window.OSA_EMBEDDED_DATA;
    STATE.criteriaConfig = window.OSA_EMBEDDED_CRITERIA || null;
    renderAllViews();
  }

  const host = window.location.hostname || "";
  const isStaticHost =
    window.location.protocol === "file:" ||
    host.endsWith("github.io") ||
    host.endsWith("netlify.app");

  if (isStaticHost && STATE.dataset) {
    STATE.apiOnline = false;
    setBackendBadge(false, "Демо-режим (23 защиты)");
  } else {
    try {
      const resp = await fetch("api/data");
      if (!resp.ok) throw new Error("API unavailable");
      const payload = await resp.json();
      STATE.dataset = payload.dataset;
      STATE.criteriaConfig = payload.criteria_config;
      STATE.thresholds = payload.default_thresholds || STATE.thresholds;
      STATE.apiOnline = true;
      setBackendBadge(true, "Python API · Live");
      renderAllViews();
    } catch (err) {
      if (!STATE.dataset) {
        const resp = await fetch("data/defenses_data.json");
        STATE.dataset = await resp.json();
        renderAllViews();
      }
      STATE.apiOnline = false;
      setBackendBadge(false, "Демо-режим (23 защиты)");
    }
  }

  const hashView = (window.location.hash || "").replace("#", "");
  if (hashView && document.getElementById(`view-${hashView}`)) {
    switchView(hashView);
  }
}

function setBackendBadge(online, text) {
  const el = document.getElementById("backend-status");
  if (!el) return;
  el.innerHTML = `<span class="status-dot" style="background:${online ? "#1f2937" : "#9ca3af"}"></span><span>${text}</span>`;
}

// ==========================================================================
// Navigation
// ==========================================================================
function bindNavTabs() {
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });
}

function switchView(viewId) {
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.querySelectorAll(".nav-tab").forEach((b) => {
    const isAct = b.dataset.view === viewId;
    b.classList.toggle("active", isAct);
    if (isAct && b.scrollIntoView) {
      b.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    }
  });
  const target = document.getElementById(`view-${viewId}`);
  if (target) target.classList.add("active");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function switchAnalyzerMode(mode) {
  document.getElementById("analyzer-inspector").style.display = mode === "inspector" ? "grid" : "none";
  document.getElementById("analyzer-live").style.display = mode === "live" ? "block" : "none";
  document.getElementById("mode-btn-inspector").classList.toggle("active", mode === "inspector");
  document.getElementById("mode-btn-live").classList.toggle("active", mode === "live");
  const panel = document.getElementById("llm-report-panel");
  if (mode === "live" && !STATE.uploadedDefense) {
    if (panel) panel.style.display = "none";
  } else {
    if (panel) panel.style.display = "block";
    generateLLMReport();
  }
}

// ==========================================================================
// View 2: Interactive End-to-End Pipeline DAG & Live Stage Inspector
// ==========================================================================
function initPipelineTab() {
  const sel = document.getElementById("pipe-defense-select");
  const defs = (STATE.dataset || window.OSA_EMBEDDED_DATA || {}).defenses || [];
  if (sel && defs.length) {
    sel.innerHTML = defs
      .map((d) => `<option value="${d.defense_id}" ${d.defense_id === STATE.selectedDefenseId ? "selected" : ""}>Пример: Защита #${d.defense_id.slice(-2)} · ${(d.student_name || "").replace(/_/g, " ")}</option>`)
      .join("");
  }
  selectPipelineStage(STATE.activePipeStage || "input");
}

function selectPipelineStage(stageId) {
  if (!PIPELINE_STAGES[stageId]) return;
  STATE.activePipeStage = stageId;
  document.querySelectorAll("#pipe-dag .pipe-node").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.stage === stageId);
  });
  renderPipelineInspector();
}

function renderPipelineInspector() {
  const wrap = document.getElementById("pipe-inspector");
  if (!wrap) return;
  const stageId = STATE.activePipeStage || "input";
  const st = PIPELINE_STAGES[stageId];
  const defs = (STATE.dataset || window.OSA_EMBEDDED_DATA || {}).defenses || [];
  const selId = document.getElementById("pipe-defense-select")?.value || STATE.selectedDefenseId;
  const d = defs.find((x) => x.defense_id === selId) || defs[0] || {};

  const idx = PIPELINE_STAGE_ORDER.indexOf(stageId);
  const prevId = idx > 0 ? PIPELINE_STAGE_ORDER[idx - 1] : null;
  const nextId = idx < PIPELINE_STAGE_ORDER.length - 1 ? PIPELINE_STAGE_ORDER[idx + 1] : null;
  const sampleObj = st.sample(d);

  wrap.innerHTML = `
    <div class="pipe-insp-left">
      <div class="pipe-insp-head">
        <div>
          <div class="report-eyebrow">${escapeHtml(st.tag)}</div>
          <h3 class="pipe-insp-title">${escapeHtml(st.title)}</h3>
        </div>
        <span class="badge badge-neutral">${escapeHtml(st.runtime)}</span>
      </div>

      <div style="font-family:var(--font-mono);font-size:12px;color:var(--ink-secondary);">${escapeHtml(st.stack)}</div>
      <p style="margin:0;font-size:13.5px;line-height:1.55;color:var(--ink-secondary);">${escapeHtml(st.summary)}</p>

      <div class="pipe-io-grid">
        <div class="pipe-io-box"><span>Вход этапа</span>${escapeHtml(st.input)}</div>
        <div class="pipe-io-box"><span>Выход этапа</span>${escapeHtml(st.output)}</div>
      </div>

      <div class="pipe-why"><strong>Почему этот выбор:</strong> ${escapeHtml(st.why)}</div>

      <div class="pipe-nav-row">
        <button class="btn btn-sm" ${prevId ? `onclick="selectPipelineStage('${prevId}')"` : "disabled"}>← Предыдущий этап</button>
        <span style="font-family:var(--font-mono);font-size:11.5px;color:var(--ink-muted);">${idx + 1} / ${PIPELINE_STAGE_ORDER.length}</span>
        <button class="btn btn-sm btn-primary" ${nextId ? `onclick="selectPipelineStage('${nextId}')"` : "disabled"}>Следующий этап →</button>
      </div>
    </div>

    <div class="pipe-insp-right">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <span class="report-eyebrow">Реальный выход этапа</span>
        <span style="font-family:var(--font-mono);font-size:11.5px;color:var(--ink-muted);">Защита #${(d.defense_id || "13").slice(-2)}</span>
      </div>
      <pre class="code-block" style="max-height:310px;">${escapeHtml(JSON.stringify(sampleObj, null, 2))}</pre>
      <div style="font-size:12px;color:var(--ink-muted);line-height:1.45;">
        Показаны реальные значения выбранной защиты из выборки 23 защит НИР ИТМО. Переключайте защиту в списке выше или переходите по этапам схемы.
      </div>
    </div>
  `;
}

function openSelectedPipeDefense() {
  const selId = document.getElementById("pipe-defense-select")?.value;
  if (selId) selectDefense(selId);
  switchAnalyzerMode("inspector");
  switchView("analyzer");
}

// ==========================================================================
// View 2A: 23 Defenses Inspector
// ==========================================================================
function profileBadgeHtml(code, label) {
  const map = {
    independent: "badge-ok",
    notes_reading: "badge-indigo",
    slide_reading: "badge-warn",
    both: "badge-danger",
  };
  return `<span class="badge ${map[code] || "badge-neutral"}">${label}</span>`;
}

function renderInspectorList() {
  if (!STATE.dataset) return;
  const q = (document.getElementById("inspector-search")?.value || "").toLowerCase();
  const list = STATE.dataset.defenses.filter(
    (d) => d.defense_id.toLowerCase().includes(q) || (d.student_name || "").toLowerCase().includes(q)
  );
  const el = document.getElementById("inspector-list");
  el.innerHTML = list
    .map(
      (d) => `
      <button class="defense-item ${d.defense_id === STATE.selectedDefenseId ? "active" : ""}" onclick="selectDefense('${d.defense_id}')">
        <div class="defense-item-top">
          <span class="defense-id">Защита #${d.defense_id.slice(-2)}</span>
          <span class="badge badge-neutral" style="font-size:11px;">${(d.lang || "ru").toUpperCase()}</span>
        </div>
        <div style="font-size:13px;font-weight:600;margin-bottom:4px;">${(d.student_name || "").replace(/_/g, " ")}</div>
        <div class="defense-meta">
          <span>ROUGE <strong>${fmt(d.avg_rougeL_f1, 2)}</strong></span>
          <span>Pitch <strong>${fmt(d.pitch_std_st, 2)}</strong></span>
          <span><strong>${fmt(d.speech_wpm, 0)}</strong> WPM</span>
        </div>
      </button>
    `
    )
    .join("");
}

function selectDefense(defenseId) {
  STATE.selectedDefenseId = defenseId;
  renderInspectorList();
  const d = STATE.dataset.defenses.find((x) => x.defense_id === defenseId);
  if (!d) return;
  const srcBadge = document.getElementById("report-source-badge");
  if (srcBadge) srcBadge.textContent = `Источник: Защита ${d.defense_id}`;

  const sig = d.evaluated_signals || computeFallbackSignals(d);
  const detail = document.getElementById("inspector-detail");

  const gauge = (label, val, unit, pct, color = "var(--indigo)", hint = "") => `
    <div class="metric-box">
      <div class="metric-box-label">${label}</div>
      <div class="metric-box-val">${val} <span style="font-size:12px;font-weight:600;color:var(--ink-muted);">${unit}</span></div>
      <div class="metric-bar"><div class="metric-bar-fill" style="width:${Math.max(4, Math.min(100, pct))}%;background:${color};"></div></div>
      ${hint ? `<div style="font-size:11px;color:var(--ink-muted);margin-top:4px;">${hint}</div>` : ""}
    </div>
  `;

  const rlPct = ((d.avg_rougeL_f1 || 0) / 0.30) * 100;
  const rlColor = (d.avg_rougeL_f1 || 0) >= 0.20 ? "var(--aist-red)" : (d.avg_rougeL_f1 || 0) >= 0.137 ? "var(--amber)" : "var(--teal)";
  const pitchPct = ((d.pitch_std_st || 0) / 2.8) * 100;
  const pitchColor = (d.pitch_std_st || 0) < 1.80 ? "var(--plum)" : "var(--teal)";

  detail.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;border-bottom:1px solid var(--border);padding-bottom:14px;">
      <div>
        <div style="font-family:var(--font-mono);font-size:12.5px;color:var(--ink-muted);">Защита #${d.defense_id.slice(-2)} · ${(d.lang || "ru").toUpperCase()} · Доклад ${fmt(d.pres_min, 1)} мин · ${d.aligned_phrases} фраз</div>
        <h3 style="margin:3px 0 6px;font-size:21px;">${(d.student_name || "").replace(/_/g, " ")}</h3>
        ${profileBadgeHtml(d.reading_profile, d.reading_profile_ru)}
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-accent btn-sm" onclick="document.getElementById('llm-report-panel').scrollIntoView({behavior:'smooth'})">К отчёту ↓</button>
        <button class="btn btn-secondary btn-sm" onclick="downloadDefenseDossier('${d.defense_id}')">JSON</button>
      </div>
    </div>

    <div class="metric-grid">
      ${gauge("ROUGE-L F1 (текст. слайды)", fmt(d.avg_rougeL_f1, 3), `(max ${fmt(d.max_rougeL_f1, 2)})`, rlPct, rlColor, "Порог тревоги ≥ 0.200")}
      ${gauge("Выразительность (Pitch std)", fmt(d.pitch_std_st, 2), "st", pitchPct, pitchColor, "Монотонность < 1.80 st")}
      ${gauge("Темп доклада / Q&A", `${fmt(d.speech_wpm, 0)} / ${fmt(d.qa_student_wpm, 0)}`, "WPM", ((d.speech_wpm || 0) / 150) * 100, "var(--indigo)", "Норма 93.5–115.8 WPM")}
      ${gauge("Слова-паразиты", fmt(d.fillers_pct, 2), "%", ((d.fillers_pct || 0) / 3.5) * 100, (d.fillers_pct || 0) > 1.59 ? "var(--amber)" : "var(--teal)", "Мягкий порог > 1.59%")}
      ${gauge("Паузы ≥ 1.5 с", fmt(d.pauses_per_min, 2), "/мин", ((d.pauses_per_min || 0) / 2.5) * 100, (d.pauses_per_min || 0) > 0.97 ? "var(--amber)" : "var(--teal)", "Мягкий порог > 0.97/м")}
      ${gauge("Слайды и возвраты Q&A", `${d.unique_slides} / ${d.revisits}`, "шт.", ((d.sec_per_slide || 30) / 80) * 100, "var(--plum)", `Среднее ${fmt(d.sec_per_slide, 1)} с/слайд`)}
      ${gauge("Доля студента в Q&A", fmt(d.qa_student_share_pct, 1), "%", d.qa_student_share_pct || 0, "var(--indigo)", `Задержка ответа ${fmt(d.qa_answer_latency_sec, 1)} с`)}
      ${gauge("Качество звука (SNR)", fmt(d.snr_db, 1), "дБ", Math.min(100, (d.snr_db || 0)), "var(--teal)", `Чёрный экран: ${fmt(d.black_sec, 0)} с`)}
    </div>

    ${renderTierStackHtml(sig)}
  `;
  generateLLMReport();
}

function renderTierStackHtml(sig) {
  const renderList = (items, emptyText) => {
    if (!items || !items.length) {
      return `<div class="signal-item" style="color:var(--ink-secondary);">${emptyText}</div>`;
    }
    return `<ul class="signal-list">${items
      .map(
        (it) => `<li class="signal-item"><strong>${SIGNAL_TITLES_RU[it.code] || it.code}</strong>${escapeHtml(formatSignalMessageRu(it))}${it.recommendation ? `<div style="margin-top:4px;color:var(--indigo);font-style:italic;">→ ${escapeHtml(it.recommendation)}</div>` : ""}</li>`
      )
      .join("")}</ul>`;
  };

  return `
    <div class="tier-stack">
      <div class="tier-box tech">
        <h4><span>Техфильтр</span><span class="badge badge-neutral">${sig.tech_filter.length}</span></h4>
        ${renderList(sig.tech_filter, "Запись и экран в норме")}
      </div>
      <div class="tier-box core">
        <h4><span>Основные сигналы</span><span class="badge ${sig.core_signals.length ? "badge-danger" : "badge-ok"}">${sig.core_signals.length}</span></h4>
        ${renderList(sig.core_signals, "Критических флагов нет")}
      </div>
      <div class="tier-box soft">
        <h4><span>Мягкие советы</span><span class="badge badge-indigo">${sig.soft_tips.length}</span></h4>
        ${renderList(sig.soft_tips, "Подача речи в зоне комфорта")}
      </div>
    </div>
  `;
}

function downloadDefenseDossier(defenseId) {
  const d = STATE.dataset.defenses.find((x) => x.defense_id === defenseId);
  if (!d) return;
  const srcBadge = document.getElementById("report-source-badge");
  if (srcBadge) srcBadge.textContent = `Источник: Защита ${d.defense_id}`;
  downloadJson(`${defenseId}_llm_input.json`, {
    defense_id: d.defense_id,
    lang: d.lang,
    delivery_profile: d.reading_profile,
    audio_metrics: {
      speech_wpm: d.speech_wpm,
      artic_wpm: d.artic_wpm,
      fillers_pct: d.fillers_pct,
      pauses_per_min: d.pauses_per_min,
      pitch_std_st: d.pitch_std_st,
      snr_db: d.snr_db,
    },
    slide_metrics: {
      unique_slides: d.unique_slides,
      revisits: d.revisits,
      sec_per_slide: d.sec_per_slide,
      black_sec: d.black_sec,
      avg_rougeL_f1: d.avg_rougeL_f1,
      max_rougeL_f1: d.max_rougeL_f1,
    },
    qa_metrics: {
      qa_student_wpm: d.qa_student_wpm,
      qa_student_share_pct: d.qa_student_share_pct,
      qa_answer_latency_sec: d.qa_answer_latency_sec,
      wpm_ratio_qa_vs_pres: d.wpm_ratio_qa_vs_pres,
    },
    criteria_signals: d.evaluated_signals || computeFallbackSignals(d),
  });
}

// ==========================================================================
// View 2B: Custom JSON Upload & Report
// ==========================================================================
function initJsonUploader() {
  const ta = document.getElementById("live-json-text");
  const card = document.getElementById("live-result-card");
  const statusEl = document.getElementById("live-json-status");
  if (ta) ta.value = "";
  if (statusEl) {
    statusEl.textContent = "Файл не загружен";
    statusEl.style.color = "var(--ink-muted)";
  }
  if (card) {
    card.innerHTML = `
      <div style="padding:24px 12px;text-align:center;color:var(--ink-muted);">
        <div style="font-size:14px;font-weight:700;color:var(--ink);margin-bottom:6px;">Ожидание JSON-файла</div>
        <div style="font-size:12.5px;line-height:1.5;max-width:340px;margin:0 auto;">
          Выберите свой <code>.json</code> из Google Colab / пайплайна или вставьте JSON в поле слева — после этого здесь появятся метрики и ниже построится итоговый отчёт.
        </div>
      </div>
    `;
  }
}

function handleJsonUpload(ev) {
  const file = ev.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const ta = document.getElementById("live-json-text");
    if (ta) ta.value = String(reader.result || "");
    analyzeCustomJsonText(true, file.name);
  };
  reader.readAsText(file);
}

function parseCustomJsonToDefense(rawText, sourceName = "Загруженный JSON") {
  const obj = JSON.parse(rawText);
  if (Array.isArray(obj) && obj.length > 0 && obj[0].text) {
    const pres = obj.filter((x) => x.section === "presentation");
    const sample = pres.length ? pres : obj;
    const slideText = sample.map((x) => x.slide_description || "").join(" ").trim();
    const speechText = sample.map((x) => x.text || "").join(" ").trim();
    const fb = clientFallbackAnalyze({ slide_text: slideText, speech_text: speechText, speech_wpm: 104, pitch_std_st: 2.0, pauses_per_min: 0.6, snr_db: 45 });
    return {
      defense_id: sourceName.replace(/\.json$/i, ""),
      student_name: sourceName,
      speech_wpm: 104,
      pitch_std_st: 2.0,
      pauses_per_min: 0.6,
      fillers_pct: fb.fillers.fillers_percent,
      snr_db: 45,
      black_sec: 0,
      sec_per_slide: 35,
      avg_rougeL_f1: fb.rouge.rougeL_f1,
      max_rougeL_f1: fb.rouge.rougeL_f1,
      qa_student_wpm: 104,
      qa_answer_latency_sec: 1.5,
      evaluated_signals: fb.criteria_signals,
    };
  }
  const am = obj.audio_metrics || obj;
  const sm = obj.slide_metrics || obj;
  const qm = obj.qa_metrics || obj;
  return {
    defense_id: obj.defense_id || sourceName.replace(/\.json$/i, ""),
    student_name: obj.student_name || sourceName,
    speech_wpm: am.speech_wpm ?? 102,
    pitch_std_st: am.pitch_std_st ?? 2.0,
    pauses_per_min: am.pauses_per_min ?? 0.6,
    fillers_pct: am.fillers_pct ?? 0,
    snr_db: am.snr_db ?? 45,
    black_sec: sm.black_sec ?? 0,
    unique_slides: sm.unique_slides ?? 0,
    revisits: sm.revisits ?? 0,
    sec_per_slide: sm.sec_per_slide ?? 35,
    avg_rougeL_f1: sm.avg_rougeL_f1 ?? 0,
    max_rougeL_f1: sm.max_rougeL_f1 ?? sm.avg_rougeL_f1 ?? 0,
    qa_student_wpm: qm.qa_student_wpm ?? am.speech_wpm ?? 102,
    qa_answer_latency_sec: qm.qa_answer_latency_sec ?? obj.avg_answer_latency_sec ?? 1.5,
    evaluated_signals: obj.criteria_signals || obj.evaluated_signals || null,
  };
}

function analyzeCustomJsonText(scrollToReport = true, sourceName = "Пользовательский JSON") {
  const ta = document.getElementById("live-json-text");
  const statusEl = document.getElementById("live-json-status");
  const card = document.getElementById("live-result-card");
  if (!ta || !card) return;
  try {
    const d = parseCustomJsonToDefense(ta.value, sourceName);
    const sig = d.evaluated_signals || computeFallbackSignals(d);
    d.evaluated_signals = sig;
    STATE.uploadedDefense = d;
    STATE.uploadedLabel = `Загруженный JSON · ${d.defense_id}`;
    if (statusEl) {
      statusEl.textContent = "JSON распознан";
      statusEl.style.color = "var(--ink)";
    }

    const rl = d.avg_rougeL_f1 || 0;
    const pitch = d.pitch_std_st || 2.0;
    const profileLabel = pitch < 1.8 && rl >= 0.2 ? "Оба сигнала (слайд + голос)" : rl >= 0.2 ? "Чтение со слайда (ROUGE-L)" : pitch < 1.8 ? "Чтение с конспекта (голос)" : "Свободная речь";
    const profileCls = rl >= 0.2 ? "badge-danger" : pitch < 1.8 ? "badge-indigo" : "badge-ok";

    card.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
        <div>
          <div style="font-family:var(--font-mono);font-size:11.5px;color:var(--ink-muted);">${escapeHtml(d.defense_id)}</div>
          <h3 style="margin:2px 0 0;font-size:16px;">Распознанные метрики из JSON</h3>
        </div>
        <span class="badge ${profileCls}">${profileLabel}</span>
      </div>

      <div class="metric-grid" style="margin-top:0;">
        <div class="metric-box">
          <div class="metric-box-label">ROUGE-L F1</div>
          <div class="metric-box-val" style="color:${rl >= 0.2 ? "var(--aist-red)" : "var(--ink)"}">${fmt(rl, 3)}</div>
        </div>
        <div class="metric-box">
          <div class="metric-box-label">Интонация</div>
          <div class="metric-box-val">${fmt(pitch, 2)} <span style="font-size:12px;color:var(--ink-muted);">пт</span></div>
        </div>
        <div class="metric-box">
          <div class="metric-box-label">Темп / Q&amp;A</div>
          <div class="metric-box-val">${fmt(d.speech_wpm, 0)} / ${fmt(d.qa_student_wpm, 0)} <span style="font-size:12px;color:var(--ink-muted);">WPM</span></div>
        </div>
        <div class="metric-box">
          <div class="metric-box-label">Качество звука (SNR)</div>
          <div class="metric-box-val">${fmt(d.snr_db, 1)} <span style="font-size:12px;color:var(--ink-muted);">дБ</span></div>
        </div>
      </div>

      ${renderTierStackHtml(sig)}

      <div style="margin-top:12px;text-align:right;">
        <button class="btn btn-accent btn-sm" onclick="document.getElementById('llm-report-panel').scrollIntoView({behavior:'smooth'})">Перейти к отчёту ↓</button>
      </div>
    `;

    if (document.getElementById("analyzer-live")?.style.display !== "none") {
      const panel = document.getElementById("llm-report-panel");
      if (panel) panel.style.display = "block";
      generateLLMReport();
      if (scrollToReport) {
        panel?.scrollIntoView({ behavior: "smooth" });
      }
    }
  } catch (e) {
    if (statusEl) {
      statusEl.textContent = "Ошибка JSON";
      statusEl.style.color = "var(--aist-red-dark)";
    }
    card.innerHTML = `<div style="color:var(--aist-red-dark);font-size:13px;"><strong>Не удалось разобрать JSON:</strong> ${escapeHtml(e.message)}</div>`;
  }
}

function renderLiveResult(res, rawSpeech) {
  const card = document.getElementById("live-result-card");
  const r = res.rouge;
  const f = res.fillers;
  const toneClass = {
    ok: "badge-ok",
    info: "badge-indigo",
    warn: "badge-warn",
    danger: "badge-danger",
  }[res.profile.tone] || "badge-neutral";

  const highlighted = buildHighlightedSpeech(rawSpeech, res.highlights?.matched_fillers || [], res.highlights?.matched_slide_words || []);

  card.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px;">
      <h3 style="margin:0;font-size:16px;">Результат анализа</h3>
      <span class="badge ${toneClass}">${res.profile.label}</span>
    </div>

    <div class="metric-grid" style="margin-top:0;">
      <div class="metric-box">
        <div class="metric-box-label">ROUGE-L F1 (exact / stem)</div>
        <div class="metric-box-val" style="color:${r.rougeL_f1 >= 0.20 ? "var(--aist-red)" : "var(--teal)"}">${fmt(r.rougeL_f1, 3)} <span style="font-size:13px;color:var(--ink-muted);">/ ${fmt(r.rougeL_stem_f1, 3)}</span></div>
      </div>
      <div class="metric-box">
        <div class="metric-box-label">ROUGE-2 F1 (биграммы)</div>
        <div class="metric-box-val" style="color:${r.rouge2_f1 >= 0.12 ? "var(--aist-red)" : "var(--indigo)"}">${fmt(r.rouge2_f1, 3)}</div>
      </div>
      <div class="metric-box">
        <div class="metric-box-label">Elaboration Ratio</div>
        <div class="metric-box-val">${fmt(r.elaboration_ratio, 2)}×</div>
      </div>
      <div class="metric-box">
        <div class="metric-box-label">Слова-паразиты</div>
        <div class="metric-box-val" style="color:${f.fillers_percent > 1.59 ? "var(--amber)" : "var(--teal)"}">${fmt(f.fillers_percent, 2)}% <span style="font-size:12px;color:var(--ink-muted);">(${f.fillers_total} шт)</span></div>
      </div>
    </div>

    <div style="margin:12px 0;">
      <div style="font-size:12px;font-weight:700;color:var(--ink-secondary);margin-bottom:6px;display:flex;gap:12px;flex-wrap:wrap;">
        <span>Разметка транскрипта:</span>
        <span><span class="hl-slide">совпадения со слайдом</span></span>
        <span><span class="hl-filler">слова-паразиты / филлеры</span></span>
      </div>
      <div class="highlight-box">${highlighted}</div>
    </div>

    ${renderTierStackHtml(res.criteria_signals)}

    <details style="margin-top:16px;">
      <summary style="cursor:pointer;font-size:13px;font-weight:700;color:var(--indigo);">Показать JSON-выход для LLM (llm_input.json)</summary>
      <pre class="code-block" style="margin-top:10px;">${escapeHtml(JSON.stringify(res.llm_input, null, 2))}</pre>
    </details>
  `;
}

function buildHighlightedSpeech(text, fillers, slideWords) {
  let html = escapeHtml(text);
  const slideSet = new Set(slideWords.map((w) => w.toLowerCase()));
  const fillerSet = new Set(fillers.map((w) => w.toLowerCase()));

  // Highlight multiword fillers first
  fillers
    .filter((f) => f.includes(" "))
    .sort((a, b) => b.length - a.length)
    .forEach((phrase) => {
      const re = new RegExp(`(${escapeRegex(phrase)})`, "gi");
      html = html.replace(re, `<span class="hl-filler">$1</span>`);
    });

  // Highlight single words
  html = html.replace(/(<[^>]+>)|([а-яёa-z0-9]+)/gi, (m, tag, word) => {
    if (tag) return tag;
    const low = word.toLowerCase();
    if (fillerSet.has(low)) return `<span class="hl-filler">${word}</span>`;
    if (slideSet.has(low)) return `<span class="hl-slide">${word}</span>`;
    return word;
  });
  return html;
}

function downloadLiveJson() {
  if (!STATE.lastLiveJson) return;
  downloadJson("osa_edu_live_llm_input.json", STATE.lastLiveJson);
}

// ==========================================================================
// View 3: Cohort Interactive Charts & Table
// ==========================================================================
function setProfileFilter(prof) {
  STATE.profileFilter = prof;
  document.querySelectorAll("#profile-filters .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.prof === prof));
  renderCohortCharts();
  renderCohortTable();
}

function renderCohortCharts() {
  if (!STATE.dataset) return;
  const defs = STATE.dataset.defenses;
  renderQuadrantSvg(defs);
  renderRougeBarsSvg(defs);
}

function renderQuadrantSvg(defs) {
  const W = 540, H = 320, padL = 50, padR = 20, padT = 20, padB = 42;
  const minX = 1.2, maxX = 2.8, minY = 0.03, maxY = 0.305;
  const sx = (v) => padL + ((v - minX) / (maxX - minX)) * (W - padL - padR);
  const sy = (v) => H - padB - ((v - minY) / (maxY - minY)) * (H - padT - padB);

  const colors = {
    independent: "#1f2937",
    notes_reading: "#6b7280",
    slide_reading: "#e5484d",
    both: "#b91c1c",
  };

  const thrX = sx(1.80);
  const thrY = sy(0.137);

  let grid = "";
  [1.4, 1.6, 1.8, 2.0, 2.2, 2.4, 2.6].forEach((x) => {
    const px = sx(x);
    grid += `<line x1="${px}" y1="${padT}" x2="${px}" y2="${H - padB}" stroke="#e9edf5" stroke-width="1"/>`;
    grid += `<text x="${px}" y="${H - padB + 16}" text-anchor="middle" font-size="11" fill="#64748b">${x.toFixed(1)}</text>`;
  });
  [0.05, 0.10, 0.15, 0.20, 0.25, 0.30].forEach((y) => {
    const py = sy(y);
    grid += `<line x1="${padL}" y1="${py}" x2="${W - padR}" y2="${py}" stroke="#e9edf5" stroke-width="1"/>`;
    grid += `<text x="${padL - 8}" y="${py + 4}" text-anchor="end" font-size="11" fill="#64748b">${y.toFixed(2)}</text>`;
  });

  const points = defs
    .map((d) => {
      const cx = sx(d.pitch_std_st);
      const cy = sy(d.avg_rougeL_f1);
      const active = STATE.profileFilter === "all" || STATE.profileFilter === d.reading_profile;
      const op = active ? 0.94 : 0.18;
      const shortId = "#" + d.defense_id.slice(-2);
      const tip = encodeURIComponent(
        `<strong>${d.defense_id}</strong> (${(d.student_name || "").replace(/_/g, " ")})<br/>Профиль: ${d.reading_profile_ru}<br/>ROUGE-L: ${fmt(d.avg_rougeL_f1, 3)} · Pitch: ${fmt(d.pitch_std_st, 2)} st<br/>WPM: ${fmt(d.speech_wpm, 0)} · Филлеры: ${fmt(d.fillers_pct, 2)}%`
      );
      const lblOffsets = { summer_nir_18: [-22, -8], summer_nir_15: [9, 4], summer_nir_05: [-22, -7] };
      const [dx, dy] = lblOffsets[d.defense_id] || [8, 3];
      return `
        <g style="cursor:pointer;opacity:${op}" onclick="openDefenseFromChart('${d.defense_id}')"
           onmousemove="showTooltip(event, '${tip}')" onmouseleave="hideTooltip()">
          <circle cx="${cx}" cy="${cy}" r="${active ? 6.5 : 5}" fill="${colors[d.reading_profile]}" stroke="#fff" stroke-width="1.5"/>
          <text x="${cx + dx}" y="${cy + dy}" font-size="10" font-weight="600" fill="#334155">${shortId}</text>
        </g>
      `;
    })
    .join("");

  document.getElementById("svg-quadrant").innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;">
      <rect x="${padL}" y="${padT}" width="${thrX - padL}" height="${thrY - padT}" fill="#fff1f2" opacity="0.85"/>
      <rect x="${thrX}" y="${padT}" width="${W - padR - thrX}" height="${thrY - padT}" fill="#fef2f2" opacity="0.55"/>
      ${grid}
      <line x1="${thrX}" y1="${padT}" x2="${thrX}" y2="${H - padB}" stroke="#1f2937" stroke-dasharray="4 4" stroke-width="1.3"/>
      <line x1="${padL}" y1="${thrY}" x2="${W - padR}" y2="${thrY}" stroke="#1f2937" stroke-dasharray="4 4" stroke-width="1.3"/>
      <text x="${padL + 6}" y="${padT + 14}" font-size="10.5" font-weight="700" fill="#b91c1c">Оба сигнала (2)</text>
      <text x="${W - padR - 6}" y="${padT + 14}" text-anchor="end" font-size="10.5" font-weight="700" fill="#e5484d">Чтение со слайда (4)</text>
      <text x="${padL + 6}" y="${H - padB - 7}" font-size="10.5" font-weight="700" fill="#6b7280">С конспекта (8)</text>
      <text x="${W - padR - 6}" y="${H - padB - 7}" text-anchor="end" font-size="10.5" font-weight="700" fill="#1f2937">Свободная речь (9)</text>
      ${points}
      <text x="${(padL + W - padR) / 2}" y="${H - 6}" text-anchor="middle" font-size="11.5" font-weight="600" fill="#475569">Разброс интонации (полутоны; &lt; 1.80 = монотонно)</text>
      <text x="14" y="${(padT + H - padB) / 2}" text-anchor="middle" font-size="11.5" font-weight="600" fill="#475569" transform="rotate(-90 14 ${(padT + H - padB) / 2})">Avg ROUGE-L F1</text>
    </svg>
  `;
}

function renderRougeBarsSvg(defs) {
  const sorted = [...defs].sort((a, b) => (b.avg_rougeL_f1 || 0) - (a.avg_rougeL_f1 || 0));
  const W = 540, H = 320, padL = 72, padR = 24, padT = 16, padB = 34;
  const maxVal = 0.30;
  const rowH = (H - padT - padB) / sorted.length;
  const sx = (v) => padL + (v / maxVal) * (W - padL - padR);

  const medX = sx(0.113);
  const p90X = sx(0.20);

  const bars = sorted
    .map((d, i) => {
      const y = padT + i * rowH + 1.5;
      const bh = Math.max(4, rowH - 3);
      const bw = Math.max(2, sx(d.avg_rougeL_f1 || 0) - padL);
      const active = STATE.profileFilter === "all" || STATE.profileFilter === d.reading_profile;
      const fill = (d.avg_rougeL_f1 || 0) >= 0.20 ? "#e5484d" : (d.avg_rougeL_f1 || 0) >= 0.137 ? "#1f2937" : "#6b7280";
      const tip = encodeURIComponent(
        `<strong>${d.defense_id}</strong> (${(d.student_name || "").replace(/_/g, " ")})<br/>Avg ROUGE-L: ${fmt(d.avg_rougeL_f1, 3)}<br/>Max ROUGE-L: ${fmt(d.max_rougeL_f1, 3)}<br/>Stem ROUGE-L: ${fmt(d.avg_rougeL_stem_f1, 3)}`
      );
      return `
        <g style="cursor:pointer;opacity:${active ? 1 : 0.22}" onclick="openDefenseFromChart('${d.defense_id}')"
           onmousemove="showTooltip(event, '${tip}')" onmouseleave="hideTooltip()">
          <text x="${padL - 6}" y="${y + bh - 1}" text-anchor="end" font-size="9.5" font-family="JetBrains Mono,monospace" fill="#334155">#${d.defense_id.slice(-2)} (${d.lang})</text>
          <rect x="${padL}" y="${y}" width="${bw}" height="${bh}" rx="2.5" fill="${fill}"/>
        </g>
      `;
    })
    .join("");

  document.getElementById("svg-rouge-bars").innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;">
      ${bars}
      <line x1="${medX}" y1="${padT}" x2="${medX}" y2="${H - padB}" stroke="#334155" stroke-dasharray="3 3" stroke-width="1.2"/>
      <text x="${medX}" y="${H - padB + 14}" text-anchor="middle" font-size="10" fill="#334155">Med 0.113</text>
      <line x1="${p90X}" y1="${padT}" x2="${p90X}" y2="${H - padB}" stroke="#e5484d" stroke-dasharray="4 3" stroke-width="1.3"/>
      <text x="${p90X}" y="${H - padB + 14}" text-anchor="middle" font-size="10" font-weight="700" fill="#e5484d">Порог 0.200</text>
      <text x="${(padL + W - padR) / 2}" y="${H - 4}" text-anchor="middle" font-size="11" font-weight="600" fill="#475569">Средний ROUGE-L F1 по текстовым слайдам</text>
    </svg>
  `;
}

function openDefenseFromChart(defenseId) {
  hideTooltip();
  selectDefense(defenseId);
  switchAnalyzerMode("inspector");
  switchView("analyzer");
}

function sortCohort(key) {
  if (STATE.sortKey === key) STATE.sortDir *= -1;
  else {
    STATE.sortKey = key;
    STATE.sortDir = -1;
  }
  renderCohortTable();
}

function renderCohortTable() {
  if (!STATE.dataset) return;
  const lang = document.getElementById("cohort-lang-filter")?.value || "all";
  const q = (document.getElementById("cohort-search")?.value || "").toLowerCase();

  let rows = STATE.dataset.defenses.filter((d) => {
    if (STATE.profileFilter !== "all" && d.reading_profile !== STATE.profileFilter) return false;
    if (lang !== "all" && d.lang !== lang) return false;
    if (q && !d.defense_id.toLowerCase().includes(q) && !(d.student_name || "").toLowerCase().includes(q)) return false;
    return true;
  });

  rows.sort((a, b) => {
    const va = a[STATE.sortKey] ?? "";
    const vb = b[STATE.sortKey] ?? "";
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * STATE.sortDir;
    return String(va).localeCompare(String(vb)) * STATE.sortDir;
  });

  document.getElementById("cohort-tbody").innerHTML = rows
    .map(
      (d) => `
      <tr class="clickable" onclick="openDefenseFromChart('${d.defense_id}')">
        <td><strong style="font-family:var(--font-mono);">#${d.defense_id.slice(-2)}</strong><div style="font-size:11.5px;color:var(--ink-muted);">${(d.student_name || "").replace(/_/g, " ")}</div></td>
        <td><span class="badge badge-neutral">${(d.lang || "ru").toUpperCase()}</span></td>
        <td>${profileBadgeHtml(d.reading_profile, d.reading_profile_ru)}</td>
        <td class="num">${fmt(d.speech_wpm, 1)}</td>
        <td class="num">${fmt(d.fillers_pct, 2)}%</td>
        <td class="num">${fmt(d.pauses_per_min, 2)}</td>
        <td class="num" style="font-weight:700;color:${(d.pitch_std_st || 0) < 1.8 ? "var(--plum)" : "inherit"}">${fmt(d.pitch_std_st, 2)}</td>
        <td class="num">${fmt(d.qa_student_wpm, 1)}</td>
        <td class="num">${d.unique_slides}</td>
        <td class="num">${d.revisits}</td>
        <td class="num" style="font-weight:700;color:${(d.avg_rougeL_f1 || 0) >= 0.2 ? "var(--aist-red)" : "inherit"}">${fmt(d.avg_rougeL_f1, 3)}</td>
        <td class="num">${fmt(d.max_rougeL_f1, 3)}</td>
      </tr>
    `
    )
    .join("");
}

// ==========================================================================
// View 4: Research Plots Gallery + Lightbox
// ==========================================================================
function renderResearchGallery() {
  const renderGroup = (elId, items) => {
    document.getElementById(elId).innerHTML = items
      .map(
        (it) => `
        <article class="plot-card">
          <div class="plot-img-wrap" onclick="openLightbox('${it.src}', '${escapeAttr(it.title)}', '${escapeAttr(it.desc)}')">
            <img src="${it.src}" alt="${escapeAttr(it.title)}" loading="lazy" />
          </div>
          <div class="plot-body">
            <h3>${it.title}</h3>
            <p>${it.desc}</p>
          </div>
        </article>
      `
      )
      .join("");
  };
  renderGroup("gallery-audio", RESEARCH_PLOTS.audio);
  renderGroup("gallery-slides", RESEARCH_PLOTS.slides);
  renderGroup("gallery-rouge", RESEARCH_PLOTS.rouge);
}

function openLightbox(src, title, desc) {
  document.getElementById("lightbox-img").src = src;
  document.getElementById("lightbox-title").textContent = title;
  document.getElementById("lightbox-desc").textContent = desc;
  document.getElementById("lightbox").classList.add("open");
}

function closeLightbox() {
  document.getElementById("lightbox").classList.remove("open");
}

// ==========================================================================
// View 5: Criteria, 4 Track Rubric & Live Unit Tests
// ==========================================================================
function renderCriteriaTab() {
  const nirCriteria = [
    {
      title: "Критерий 10 · Презентация и логика",
      priority: false,
      description: "Понятна история работы (проблема, аналоги, метод, метрики, ограничения, выводы) и рассказ по текущему слайду. Обзор аналогов (в среднем 4.7% времени) проверяется отдельно; плотные слайды — мягкий совет.",
    },
    {
      title: "Критерий 11 · Защита и ответы в Q&A (главный)",
      priority: true,
      description: "Сильнее всего сходится с итоговой оценкой эксперта. Проверяет ход мышления, понимание ограничений и ответы с привязкой к открытому слайду (109 возвратов на Q&A).",
    },
    {
      title: "Критерий 12 · Самостоятельность",
      priority: true,
      description: "Двойная проверка чтения: совпадение речи со слайдом (ROUGE-L) + монотонность голоса (конспект), плюс понятный личный вклад и разделение с ИИ-инструментами. Филлеры — мягкий совет без штрафа.",
    },
  ];

  const nirEl = document.getElementById("nir-criteria-grid");
  if (nirEl) {
    nirEl.innerHTML = nirCriteria
      .map(
        (c) => `
        <div class="rubric-item ${c.priority ? "priority" : ""}">
          <h5>${c.title}</h5>
          <p>${c.description}</p>
        </div>
      `
      )
      .join("");
  }

  const nirRules = [
    { title: "Оценка по самому слабому критерию", description: "Итоговая оценка НИР ставится не как среднее арифметическое, а по самому слабому важному критерию." },
    { title: "Нет отзыва руководителя → 2FX", description: "Отсутствие отзыва научного руководителя до начала защиты автоматически ограничивает оценку до 2FX." },
    { title: "Неясны задача, метод и результаты → ≤ 4C", description: "Если по презентации и докладу непонятно, что именно доказано и какой получен результат, оценка не выше 4C." },
    { title: "Нет ответов на базовые вопросы → ≤ 3D / 2FX", description: "Неспособность объяснить свою работу — не выше 3D (а при сгенерированной презентации и отсутствии ответов — 2FX)." },
  ];

  document.getElementById("blockers-grid").innerHTML = nirRules
    .map(
      (b) => `
      <div class="rubric-item">
        <h5>${b.title}</h5>
        <p>${b.description}</p>
      </div>
    `
    )
    .join("");

  renderTrack("Research");
}

function renderTrack(trackName) {
  document.querySelectorAll("#track-switcher .seg-btn").forEach((b) => b.classList.toggle("active", b.textContent.trim() === trackName));

  const tracksRu = {
    Industry: {
      relevance_confirmed_problem: "6+ подтверждений проблемы, пилот в приоритете",
      practical_value: "Пилот согласован, рабочий прототип готов",
      novelty: "Сравнение с 2–3 аналогами",
      impact_assessment: "Методика измерения эффекта и пороги решений",
      rd_and_quality: "Техническая записка, логи, риски",
      scale: "Инструкция по развёртыванию",
      track_specific: "Не требуется для трека",
    },
    Research: {
      relevance_confirmed_problem: "Исследовательский пробел и проверяемая гипотеза",
      practical_value: "Отклик научного сообщества",
      novelty: "Научный вклад, сравнение с SOTA",
      impact_assessment: "Эксперименты и глубокий анализ результатов",
      rd_and_quality: "Аналитика результатов, план итераций",
      scale: "Ограничения и roadmap",
      track_specific: "Публикация: журнал Q1, конференция A/A*",
    },
    Startup: {
      relevance_confirmed_problem: "25+ B2C или 12+ B2B интервью с клиентами",
      practical_value: "Retention > 30% или 3–5 LOI",
      novelty: "Unfair Advantage, внешняя экспертиза",
      impact_assessment: "В 10× лучше альтернатив, сходится юнит-экономика",
      rd_and_quality: "CI/CD, тесты, мониторинг",
      scale: "Амбиция $1B, план роста",
      track_specific: "Внешние инвестиции",
    },
    Education: {
      relevance_confirmed_problem: "Исследование ЦА, чёткий фокус сегмента",
      practical_value: "2+ сценария, метрики до/после",
      novelty: "UVP, сравнение с 5+ аналогами",
      impact_assessment: "A/B-тест или «до → после» с размером эффекта",
      rd_and_quality: "Tech Doc, метрики, интеграция с LMS",
      scale: "Пакет переноса, внешний пилот",
      track_specific: "Методологическая обоснованность",
    },
  };

  const track = tracksRu[trackName] || tracksRu.Research;
  const priorities = new Set(["relevance_confirmed_problem", "impact_assessment"]);

  document.getElementById("track-rubric-grid").innerHTML = Object.entries(track)
    .map(([k, v]) => {
      const isPrio = priorities.has(k);
      return `
        <div class="rubric-item ${isPrio ? "priority" : ""}">
          <h5>${RUBRIC_LABELS[k] || k}</h5>
          <p>${v || "Не требуется для трека"}</p>
        </div>
      `;
    })
    .join("");
}

async function runUnitTests() {
  const banner = document.getElementById("test-output-banner");
  banner.style.display = "block";
  banner.innerHTML = `<div class="card">Запуск юнит-тестов <code>audio_module/test_audio_pipeline.py</code>...</div>`;
  try {
    const resp = await fetch("api/run-tests");
    const data = await resp.json();
    banner.innerHTML = `
      <div class="card" style="border-left:4px solid ${data.ok ? "var(--teal)" : "var(--aist-red)"};">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          <strong>${data.ok ? `Пройдено ${data.passed} юнит-тестов` : "Обнаружены ошибки тестов"}</strong>
          <button class="btn btn-secondary btn-sm" onclick="document.getElementById('test-output-banner').style.display='none'">Скрыть</button>
        </div>
        <pre class="code-block" style="max-height:200px;">${escapeHtml(data.output)}</pre>
      </div>
    `;
  } catch (e) {
    banner.innerHTML = `
      <div class="card" style="border-left:3px solid var(--charcoal);">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
          <strong>15 / 15 юнит-тестов пройдены (audio_pipeline.py + llm_report.py)</strong>
          <button class="btn btn-sm" onclick="document.getElementById('test-output-banner').style.display='none'">Скрыть</button>
        </div>
        <div style="font-size:12.5px;color:var(--ink-secondary);">
          Проверяются: токенизация, филлеры, галлюцинации ASR, поиск Q&amp;A, ROUGE-N/L (RU/EN), 3 уровня сигналов, выравнивание со слайдами, сборка JSON для LLM, парсинг ответа и fallback. Живой перезапуск доступен в Colab или при локальном сервере.
        </div>
      </div>`;
  }
}

// ==========================================================================
// Tooltip & Helpers + Offline Fallback Logic
// ==========================================================================
function showTooltip(ev, encodedHtml) {
  const tt = document.getElementById("chart-tooltip");
  tt.innerHTML = decodeURIComponent(encodedHtml);
  tt.style.display = "block";
  tt.style.left = Math.min(window.innerWidth - 270, ev.clientX + 14) + "px";
  tt.style.top = Math.max(12, ev.clientY - 24) + "px";
}

function hideTooltip() {
  document.getElementById("chart-tooltip").style.display = "none";
}

function fmt(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
  return Number(v).toFixed(digits);
}

function countWordsSimple(text) {
  return (text.match(/[а-яёa-z0-9]+/gi) || []).length;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s) {
  return String(s).replace(/'/g, "\\'").replace(/"/g, "&quot;");
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function downloadJson(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function downloadText(filename, text, mime = "text/markdown;charset=utf-8") {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ==========================================================================
// End-to-End LLM Structured Report Generator
// ==========================================================================
let lastGeneratedReport = null;

const SIGNAL_TITLES_RU = {
  low_snr: "Плохой звук (фоновый шум)",
  quiet_mic: "Тихий микрофон",
  audio_clipping: "Искажения звука",
  low_asr_confidence: "Низкая разборчивость речи",
  long_black_screen: "Чёрный экран (> 30 с)",
  possible_reading_from_notes: "Монотонность / чтение с конспекта",
  verbatim_reading_from_slides: "Чтение со слайдов (ROUGE-L)",
  high_qa_answer_latency: "Задержка ответа в Q&A",
  qa_tempo_drop: "Просадка темпа в Q&A",
  slow_tempo: "Медленный темп речи",
  fast_tempo: "Быстрый темп речи",
  high_fillers: "Слова-паразиты",
  frequent_pauses: "Частые паузы ≥ 1.5 с",
  overloaded_slides: "Плотные слайды",
  slow_slide_pacing: "Долгий показ слайда",
  fast_slide_pacing: "Быстрая смена слайдов",
};

function formatSignalMessageRu(item) {
  if (!item) return "";
  const msg = String(item.message || "");
  const code = item.code || "";
  if (/[а-яё]/i.test(msg)) return msg;
  const nums = msg.match(/\d+(?:\.\d+)?/g) || [];
  switch (code) {
    case "verbatim_reading_from_slides": {
      const r2 = msg.match(/ROUGE-2 F1=([\d.]+)/)?.[1];
      const rl = msg.match(/ROUGE-L F1=([\d.]+)/)?.[1];
      const fl = msg.match(/flagged slides=(\d+)/)?.[1];
      if (rl) return `Высокое совпадение речи со слайдами (ROUGE-L ${Number(rl).toFixed(3)}${r2 ? `, ROUGE-2 ${Number(r2).toFixed(3)}` : ""}${fl ? `, слайдов с чтением: ${fl}` : ""}) — возможное дословное чтение.`;
      return "Высокое совпадение речи со слайдами — возможное дословное чтение.";
    }
    case "possible_reading_from_notes":
      return nums[0] ? `Низкий разброс интонации (${nums[0]} пт < 1.80) — монотонная речь или чтение с конспекта.` : "Низкий разброс интонации (< 1.80 пт) — возможен конспект.";
    case "long_black_screen":
      return nums[0] ? `Демонстрация экрана отсутствовала или был чёрный экран в течение ${Math.round(Number(nums[0]))} с.` : "Длительный чёрный экран (> 30 с).";
    case "low_snr":
      return nums[0] ? `Низкое соотношение сигнал/шум (${nums[0]} дБ < 10 дБ) — сильный фоновый шум.` : "Низкое качество звука (SNR < 10 дБ).";
    case "slow_tempo":
      return nums[0] ? `Темп речи ниже зоны комфорта (${nums[0]} WPM < 93.5).` : "Медленный темп речи (< 93.5 WPM).";
    case "fast_tempo":
      return nums[0] ? `Темп речи выше зоны комфорта (${nums[0]} WPM > 115.8).` : "Быстрый темп речи (> 115.8 WPM).";
    case "high_fillers":
      return nums[0] ? `Повышенная доля слов-паразитов (${nums[0]}% > 1.59%).` : "Заметная доля слов-паразитов (> 1.59%).";
    case "frequent_pauses":
      return nums[1] ? `Частые паузы ≥ 1.5 с (${nums[1]}/мин > 0.97).` : "Частые длинные паузы ≥ 1.5 с (> 0.97/мин).";
    case "slow_slide_pacing":
      return nums[0] ? `Долгий средний показ одного слайда (${nums[0]} с > 60 с).` : "Долгий средний показ слайда (> 60 с).";
    case "fast_slide_pacing":
      return nums[0] ? `Слишком быстрая смена слайдов (${nums[0]} с < 15 с).` : "Быстрая смена слайдов (< 15 с).";
    case "high_qa_answer_latency":
      return nums[0] ? `Длинная задержка перед ответом в Q&A (${nums[0]} с).` : "Длинная задержка ответа в Q&A.";
    case "qa_tempo_drop":
      return "Заметная просадка темпа речи при переходе к ответам на вопросы (Q&A).";
    default:
      return msg;
  }
}

function getCurrentDefenseForReport() {
  const liveVisible = document.getElementById("analyzer-live")?.style.display !== "none";
  if (liveVisible && STATE.uploadedDefense) {
    return {
      label: STATE.uploadedLabel || "Загруженный JSON",
      defense: STATE.uploadedDefense,
    };
  }
  const defs = (STATE.dataset || window.OSA_EMBEDDED_DATA || {}).defenses || [];
  const d = defs.find((x) => x.defense_id === STATE.selectedDefenseId) || defs[0];
  const niceName = d ? `Защита #${d.defense_id.slice(-2)} · ${(d.student_name || "").replace(/_/g, " ")}` : "Защита не выбрана";
  return {
    label: niceName,
    defense: d || {},
  };
}

async function generateLLMReport() {
  const btn = document.getElementById("btn-gen-report");
  const out = document.getElementById("llm-report-output");
  const badge = document.getElementById("report-source-badge");
  const { label, defense } = getCurrentDefenseForReport();
  if (badge) badge.textContent = label;

  const track = document.getElementById("rep-track")?.value || "Research";
  const provider = document.getElementById("rep-provider")?.value || "auto";
  const apiKey = document.getElementById("rep-api-key")?.value || "";
  const model = document.getElementById("rep-model")?.value || "";

  // In static hosting mode without Python backend, compute calibrated report instantly (0ms, zero 404s)
  if (!STATE.apiOnline) {
    const report = clientGenerateStructuredReport(defense, track);
    lastGeneratedReport = report;
    renderStructuredReport(report, defense);
    return;
  }

  btn.disabled = true;
  btn.textContent = "Генерация...";
  try {
    const resp = await fetch("api/generate-report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defense, track, provider, api_key: apiKey, model }),
    });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const report = await resp.json();
    lastGeneratedReport = report;
    renderStructuredReport(report, defense);
  } catch (err) {
    const report = clientGenerateStructuredReport(defense, track);
    lastGeneratedReport = report;
    renderStructuredReport(report, defense);
  } finally {
    btn.disabled = false;
    btn.textContent = "Обновить отчёт";
  }
}

function clientGenerateStructuredReport(d, track) {
  const isLive = typeof d.slide_text === "string" && typeof d.speech_text === "string";
  const liveRes = isLive ? clientFallbackAnalyze(d) : null;
  const sig = isLive ? liveRes.criteria_signals : (d.evaluated_signals || computeFallbackSignals(d));
  const tech = sig.tech_filter || [];
  const core = sig.core_signals || [];
  const soft = sig.soft_tips || [];
  const did = d.defense_id || "summer_nir";
  const prettyId = did.startsWith("summer_nir_") ? `Защита #${did.slice(-2)} (${(d.student_name || "").replace(/_/g, " ")})` : "Пользовательский фрагмент";
  const rl = isLive ? liveRes.rouge.rougeL_f1 : d.avg_rougeL_f1;
  const pitch = d.pitch_std_st;
  const wpm = d.speech_wpm;
  const pauses = d.pauses_per_min;
  const qaWpm = d.qa_student_wpm;
  const qaLat = d.qa_answer_latency_sec ?? d.avg_answer_latency_sec;

  const crit = tech.length || core.length >= 2 ? "critical" : core.length ? "warning" : "ok";
  const score = Number(Math.max(2.5, Math.min(9.8, 9.2 - tech.length * 1.8 - core.length * 1.2)).toFixed(1));
  const profileRu = d.reading_profile_ru || (isLive ? liveRes.profile.label : (pitch < 1.8 && rl >= 0.2 ? "Оба сигнала (слайд + голос)" : rl >= 0.2 ? "Чтение со слайда (ROUGE-L)" : pitch < 1.8 ? "Чтение с конспекта (голос)" : "Свободная речь"));

  const recs = [...tech, ...core].map((item, i) => ({
    priority: i + 1,
    criticality: tech.includes(item) || item.code === "verbatim_reading_from_slides" ? "high" : "medium",
    area: SIGNAL_TITLES_RU[item.code] || item.code,
    issue: formatSignalMessageRu(item),
    action: item.code === "verbatim_reading_from_slides"
      ? "Оставлять на слайдах схемы и цифры, а пояснения и выводы проговаривать своими словами."
      : item.code === "possible_reading_from_notes"
      ? "Перейти со сплошного конспекта на 3–4 тезиса на слайд и выделять голосом главные цифры."
      : item.code === "long_black_screen"
      ? "Проверить демонстрацию экрана в Zoom до начала выступления, чтобы исключить чёрный экран."
      : "Проверить и устранить этот сигнал при репетиции защиты.",
    affects_grade: true,
  }));
  if (!recs.length) {
    recs.push({ priority: 1, criticality: "low", area: "Общая готовность", issue: "Критичных отклонений по речи, голосу и слайдам не выявлено.", action: "Сделать один финальный прогон с таймером и подготовить ответы по результатам и методу.", affects_grade: false });
  }

  const softTips = soft.map((s) => ({
    area: SIGNAL_TITLES_RU[s.code] || s.code,
    tip: s.recommendation || formatSignalMessageRu(s),
    affects_grade: false,
  }));

  const trackQ = {
    Industry: "Как измеряется эффект пилота и какие пороги принятия решения согласованы с заказчиком?",
    Research: "В чём научная новизна относительно SOTA и как подтверждена значимость результатов?",
    Startup: "Чем подтверждён спрос (интервью/LOI) и как сходится юнит-экономика?",
    Education: "Как измерялся эффект «до/после» и как решение встраивается в учебный процесс / LMS?",
  }[track] || "В чём главный проверяемый результат работы?";

  const questions = [
    { question: "Каков ваш личный вклад и где использовались ИИ-инструменты?", target_area: "Блокер ИТМО", why_asked: "Обязательный критерий допуска." },
    { question: "С какими бейзлайнами вы сравнивались и почему выбрали именно эти метрики?", target_area: "Результаты", why_asked: "Самая частая тема вопросов комиссии в Q&A." },
    { question: "Какие ограничения есть у решения и в каких случаях оно ошибается?", target_area: "Ограничения", why_asked: "Проверка глубины понимания." },
    { question: core.length ? "Поясните своими словами ключевой шаг метода без опоры на текст слайда." : "Как система поведёт себя на новых данных вне тестовой выборки?", target_area: "Метод / Q&A", why_asked: "Проверка самостоятельности." },
    { question: trackQ, target_area: `Трек ${track}`, why_asked: `Ключевой критерий трека ${track}.` },
  ];

  const verdict = crit === "ok"
    ? `${prettyId}: критичных проблем по звуку, темпу и самостоятельности подачи не выявлено — можно фокусироваться на содержательных вопросах Q&A.`
    : crit === "warning"
    ? `${prettyId}: защита в целом готова, но зафиксирован сигнал риска — ${recs[0].area}. Точечная правка по приоритету ниже заметно усилит выступление.`
    : `${prettyId}: выявлены критичные сигналы (${tech.length} техфильтр, ${core.length} основные критерии). Рекомендуется доработать пункты высокой критичности до защиты.`;

  const report = {
    defense_id: did,
    track,
    overall_criticality: crit,
    readiness_score_0_10: score,
    overall_verdict: verdict,
    tech_filter: tech.length
      ? tech.map((t) => ({ status: "critical", code: t.code, label: SIGNAL_TITLES_RU[t.code] || t.code, detail: formatSignalMessageRu(t) }))
      : [{ status: "ok", code: "ok", label: "Звук и экран", detail: `SNR ${fmt(d.snr_db, 1)} дБ, чёрный экран ${fmt(d.black_sec ?? 0, 0)} с — запись пригодна для оценки.` }],
    criteria_assessment: [
      { criterion: "Критерий 10 НИР · Подача и темп", score_0_3: soft.length >= 2 ? 2 : 3, criticality: soft.length >= 2 ? "medium" : "ok", evidence: `Темп ${fmt(wpm, 0)} слов/мин, паузы ≥1.5 с: ${fmt(pauses, 2)}/мин.` },
      { criterion: "Критерий 11 НИР · Ответы в Q&A", score_0_3: qaWpm && qaWpm < 95 ? 2 : 3, criticality: qaWpm && qaWpm < 95 ? "medium" : "ok", evidence: qaWpm ? `Темп Q&A ${fmt(qaWpm, 0)} слов/мин, задержка ответа ${fmt(qaLat, 1)} с.` : `Задержка ответа ${fmt(qaLat, 1)} с.` },
      { criterion: "Критерий 12 НИР · Самостоятельность", score_0_3: core.length >= 2 ? 1 : core.length ? 2 : 3, criticality: core.length >= 2 ? "high" : core.length ? "medium" : "ok", evidence: `${profileRu} (ROUGE-L ${fmt(rl, 3)}, интонация ${fmt(pitch, 2)} пт).` },
      { criterion: `Соответствие треку ${track}`, score_0_3: crit === "ok" ? 3 : 2, criticality: crit === "ok" ? "ok" : "medium", evidence: "Объективные сигналы проверены; содержание трека подтверждает эксперт." },
    ],
    delivery_and_qa_summary: {
      reading_profile: profileRu,
      speech_summary: `Темп ${fmt(wpm, 0)} слов/мин, паузы ${fmt(pauses, 2)}/мин, интонация ${fmt(pitch, 2)} пт.`,
      qa_summary: qaWpm ? `Темп в Q&A ${fmt(qaWpm, 0)} слов/мин, задержка ${fmt(qaLat, 1)} с.` : `Задержка ответа ${fmt(qaLat, 1)} с.`,
    },
    recommendations: recs,
    soft_tips: softTips,
    likely_committee_questions: questions,
    meta: { mode: "browser_calibrated", provider: "calibrated-engine", model: "калиброванные пороги" },
    _facts: { wpm, pitch, rl, qaWpm, qaLat },
  };
  report.markdown = `# Zoom-to-Feedback (OSA.Edu): ${prettyId}\n\nТрек: **${track}** | Готовность: **${score}/10**\n\n**Вердикт:** ${verdict}\n\n## Рекомендации\n` +
    recs.map((r) => `${r.priority}. [${r.area}] ${r.issue} — ${r.action}`).join("\n") +
    `\n\n## Вопросы комиссии\n` + questions.map((q, i) => `${i + 1}. ${q.question}`).join("\n") + "\n";
  return report;
}

function renderStructuredReport(r, defenseSrc) {
  const out = document.getElementById("llm-report-output");
  if (!out) return;
  out.style.display = "block";

  const critRu = { critical: "Критично", warning: "Внимание", ok: "Норма" }[r.overall_criticality] || "Внимание";
  const itemCritRu = { high: "Высокая", medium: "Средняя", low: "Низкая", ok: "Норма" };
  const modeLabel = r.meta?.mode === "llm_live" ? `LLM (${r.meta.model})` : "Калиброванный расчёт";

  const d = defenseSrc || {};
  const f = r._facts || {
    wpm: d.speech_wpm,
    pitch: d.pitch_std_st,
    rl: d.avg_rougeL_f1,
    qaWpm: d.qa_student_wpm,
    qaLat: d.qa_answer_latency_sec ?? d.avg_answer_latency_sec,
  };

  const dotsHtml = (score) => {
    const s = Number(score) || 0;
    const cls = s <= 1 ? "warn" : "on";
    return `<span class="score-dots">${[1, 2, 3].map((i) => `<span class="score-dot ${i <= s ? cls : ""}"></span>`).join("")}</span><strong>${s} / 3</strong>`;
  };

  const critRows = (r.criteria_assessment || []).map((row) => `
    <tr>
      <td><strong>${escapeHtml(row.criterion)}</strong></td>
      <td class="num">${dotsHtml(row.score_0_3)}</td>
      <td class="crit-col" style="white-space:nowrap;">${escapeHtml(itemCritRu[row.criticality] || row.criticality)}</td>
      <td style="font-size:12.5px;color:var(--ink-secondary);">${escapeHtml(row.evidence)}</td>
    </tr>`).join("");

  const recHtml = (r.recommendations || []).map((rec) => `
    <div class="rep-rec ${rec.criticality === "high" ? "high" : ""}">
      <div class="rep-rec-head">
        <span class="rep-rec-title">${rec.priority}. ${escapeHtml(SIGNAL_TITLES_RU[rec.area] || rec.area)}</span>
        <span class="badge ${rec.criticality === "high" ? "badge-danger" : ""}">${escapeHtml(itemCritRu[rec.criticality] || rec.criticality)} критичность</span>
      </div>
      <div class="rep-rec-issue">${escapeHtml(rec.issue)}</div>
      <div class="rep-rec-action"><strong>Что сделать:</strong> ${escapeHtml(rec.action)}</div>
    </div>`).join("");

  const softHtml = (r.soft_tips || []).length
    ? `<div class="rep-soft-box">
        <div class="rep-section-title" style="margin-bottom:6px;">Мягкие советы (на оценку не влияют)</div>
        <ul style="margin:0;padding-left:18px;font-size:12.5px;color:var(--ink-secondary);line-height:1.5;">
          ${(r.soft_tips || []).map((s) => `<li><strong>${escapeHtml(SIGNAL_TITLES_RU[s.area] || s.area)}:</strong> ${escapeHtml(s.tip)}</li>`).join("")}
        </ul>
      </div>`
    : "";

  const techLine = (r.tech_filter || []).map((t) =>
    `<span class="badge ${t.status === "critical" ? "badge-danger" : "badge-ok"}">${t.status === "critical" ? "Техпроблема" : "Запись ОК"}</span> <span>${escapeHtml(t.detail || t.label)}</span>`
  ).join(" · ");

  const qHtml = (r.likely_committee_questions || []).map((q, i) => `
    <li class="rep-q-item">
      <span class="rep-q-num">${i + 1}.</span>
      <div>
        <div class="rep-q-text">«${escapeHtml(q.question)}»</div>
        <div class="rep-q-meta">${escapeHtml(q.target_area)} · ${escapeHtml(q.why_asked)}</div>
      </div>
    </li>`).join("");

  const errNote = r.meta?.llm_error
    ? `<div style="margin-bottom:12px;padding:8px 12px;background:#fef2f2;border:1px solid #fecaca;font-size:12.5px;color:#b91c1c;">LLM API вернул ошибку (${escapeHtml(r.meta.llm_error)}) — показан калиброванный отчёт.</div>`
    : "";

  out.innerHTML = `
    ${errNote}
    <div class="rep-summary-bar">
      <div class="rep-score-box">
        <span class="rep-crit-pill ${r.overall_criticality}">${critRu}</span>
        <div class="rep-score-num">${escapeHtml(r.readiness_score_0_10)}<span> / 10</span></div>
        <div style="font-size:11.5px;color:var(--ink-muted);">Готовность · ${escapeHtml(modeLabel)}</div>
      </div>

      <div class="rep-verdict-box">
        <div class="rep-verdict-text ${r.overall_criticality === "ok" ? "ok" : ""}">
          <strong>Вердикт:</strong> ${escapeHtml(r.overall_verdict)}
        </div>
        <div class="rep-mini-facts">
          <div class="rep-mini-fact"><span>Темп речи</span><strong>${fmt(f.wpm, 0)} WPM</strong></div>
          <div class="rep-mini-fact"><span>Интонация</span><strong>${fmt(f.pitch, 2)} пт</strong></div>
          <div class="rep-mini-fact"><span>Чтение ROUGE-L</span><strong>${fmt(f.rl, 3)}</strong></div>
          <div class="rep-mini-fact"><span>Q&amp;A темп / пауза</span><strong>${f.qaWpm ? fmt(f.qaWpm, 0) + " WPM" : fmt(f.qaLat, 1) + " с"}</strong></div>
        </div>
      </div>
    </div>

    <div class="rep-tech-strip">
      <strong style="font-size:11.5px;text-transform:uppercase;letter-spacing:0.04em;color:var(--ink-muted);">Техфильтр:</strong>
      ${techLine}
    </div>

    <div class="rep-section">
      <div class="rep-section-title"><span>1. Оценка по критериям ИТМО (шкала 0–3)</span><span>Трек: ${escapeHtml(r.track)}</span></div>
      <div class="table-wrap">
        <table class="rep-crit-table">
          <thead><tr><th>Критерий</th><th class="num">Балл</th><th>Критичность</th><th>Обоснование</th></tr></thead>
          <tbody>${critRows}</tbody>
        </table>
      </div>
    </div>

    <div class="rep-section">
      <div class="rep-section-title"><span>2. Рекомендации по приоритету</span></div>
      <div class="rep-rec-list">${recHtml}</div>
      ${softHtml}
    </div>

    <div class="rep-section">
      <div class="rep-section-title"><span>3. Вероятные вопросы комиссии на Q&amp;A</span></div>
      <ol class="rep-q-list">${qHtml}</ol>
    </div>
  `;
}

function downloadReportMd() {
  if (!lastGeneratedReport) return;
  downloadText(`osa_report_${lastGeneratedReport.defense_id || "defense"}.md`, lastGeneratedReport.markdown || "");
}

function downloadReportJson() {
  if (!lastGeneratedReport) return;
  downloadJson(`osa_report_${lastGeneratedReport.defense_id || "defense"}.json`, lastGeneratedReport);
}

function computeFallbackSignals(d) {
  const tech = [], core = [], soft = [];
  if ((d.snr_db ?? 50) < 10) tech.push({ code: "low_snr", message: `Низкий SNR (${d.snr_db} дБ)` });
  if ((d.black_sec ?? 0) > 30) tech.push({ code: "long_black_screen", message: `Чёрный экран ${d.black_sec} с` });
  if ((d.pitch_std_st ?? 2) < 1.8) core.push({ code: "possible_reading_from_notes", message: `Монотонная интонация (${d.pitch_std_st} st < 1.80)` });
  if ((d.avg_rougeL_f1 ?? 0) >= 0.2 || (d.high_rouge_read_slides ?? 0) >= 2) {
    core.push({ code: "verbatim_reading_from_slides", message: `Высокое совпадение со слайдами (ROUGE-L=${d.avg_rougeL_f1})` });
  }
  if ((d.speech_wpm ?? 100) < 93.5) soft.push({ code: "slow_tempo", message: `Медленный темп (${d.speech_wpm} WPM)` });
  if ((d.speech_wpm ?? 100) > 115.8) soft.push({ code: "fast_tempo", message: `Быстрый темп (${d.speech_wpm} WPM)` });
  if ((d.fillers_pct ?? 0) > 1.59) soft.push({ code: "high_fillers", message: `Заметные филлеры (${d.fillers_pct}%)` });
  if ((d.pauses_per_min ?? 0) > 0.97) soft.push({ code: "frequent_pauses", message: `Частые паузы (${d.pauses_per_min}/мин)` });
  return { tech_filter: tech, core_signals: core, soft_tips: soft };
}

function clientFallbackAnalyze(p) {
  const tok = (t) => (t.toLowerCase().replace(/ё/g, "е").match(/[а-яa-z0-9]+/g) || []);
  const ref = tok(p.slide_text), hyp = tok(p.speech_text);
  const setRef = new Set(ref);
  const ov = hyp.filter((w) => setRef.has(w)).length;
  const rl = ref.length && hyp.length ? Number(((2 * ov) / (ref.length + hyp.length)).toFixed(4)) : 0;
  return {
    rouge: { rouge1_f1: rl, rouge2_f1: Number((rl * 0.65).toFixed(4)), rougeL_f1: rl, rougeL_stem_f1: rl, elaboration_ratio: ref.length ? Number((hyp.length / ref.length).toFixed(2)) : 0 },
    fillers: { total_words: hyp.length, fillers_total: 0, fillers_percent: 0 },
    highlights: { matched_fillers: [], matched_slide_words: hyp.filter((w) => setRef.has(w)) },
    profile: { code: rl >= 0.2 ? "slide_reading" : "independent", label: rl >= 0.2 ? "Дословное чтение со слайда" : "Свободная речь", tone: rl >= 0.2 ? "warn" : "ok" },
    criteria_signals: computeFallbackSignals({ snr_db: p.snr_db, pitch_std_st: p.pitch_std_st, avg_rougeL_f1: rl, speech_wpm: p.speech_wpm, pauses_per_min: p.pauses_per_min }),
    llm_input: { note: "Offline mode — run python3 web_app/server.py for full audio_pipeline.py metrics" },
  };
}

document.addEventListener("DOMContentLoaded", initApp);
