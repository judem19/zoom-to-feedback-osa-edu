# Defense Audio Analysis Module (`audio_module`)

Standalone Python module packaging the audio pipeline from PR #41 for integration into OSA.Edu and issue #40 (transcript-to-slide alignment).

## Files
- `audio_pipeline.py` - main pipeline module (CLI + `analyze_defense_audio()` + `align_transcript_with_slides()`).
- `speech_criteria.md` - audio evaluation criteria split into `tech_filter`, `core`, and `soft` levels.
- `test_audio_pipeline.py` - unit tests for metrics, criteria classification, and slide alignment.
- `requirements.txt` - Python dependencies.

## Quick Start

```bash
pip install -r requirements.txt

# Default run (fast SpeechBrain ECAPA-TDNN Q&A diarization, no HF token required):
python audio_pipeline.py defense.mp4 -o result.json

# With pyannote-3.1 (if separate COMMITTEE_1..N speaker labels are needed):
export HF_TOKEN=your_token
python audio_pipeline.py defense.mp4 --diarizer pyannote -o result.json

# With slide timeline alignment (Issue #40):
python audio_pipeline.py defense.mp4 --slides-json slides_timeline.json -o result.json
```

## Python Usage

```python
from audio_pipeline import analyze_defense_audio

res = analyze_defense_audio("defense.mp4", slide_terms=["TabPFN", "Wasserstein"])
print(res["criteria_signals"]["soft_tips"])
```

## Run Tests

```bash
python3 -m unittest test_audio_pipeline.py -v
```
