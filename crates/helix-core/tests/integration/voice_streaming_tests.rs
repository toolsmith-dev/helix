use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use helix_core::events::EventSink;
use helix_core::voice::{
    analyze_vad_chunk, compute_adaptive_decode_interval_ms, LiveTranscriptConfig,
    LiveTranscriptEngine, TimedWord, VadConfig, VoiceManager, WordDecoderFn, VOICE_SAMPLE_RATE_HZ,
};
use serde_json::Value;

struct CollectingSink {
    events: Arc<Mutex<Vec<(String, Value)>>>,
}

impl CollectingSink {
    fn new() -> (Arc<Self>, Arc<Mutex<Vec<(String, Value)>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        (
            Arc::new(Self {
                events: events.clone(),
            }),
            events,
        )
    }
}

impl EventSink for CollectingSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Ok(mut guard) = self.events.lock() {
            guard.push((event.to_string(), payload));
        }
    }
}

fn temp_voice_dir(suffix: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "helix-voice-stream-test-{}-{}",
        suffix,
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

/// Generate a synthetic 440 Hz sine wave (speech-like RMS & low ZCR) at 16 kHz.
fn synth_speech_samples(duration_ms: usize, amplitude: f32) -> Vec<f32> {
    let n = (VOICE_SAMPLE_RATE_HZ as usize * duration_ms) / 1000;
    (0..n)
        .map(|i| {
            let t = i as f32 / VOICE_SAMPLE_RATE_HZ as f32;
            (2.0 * std::f32::consts::PI * 440.0 * t).sin() * amplitude
        })
        .collect()
}

/// Generate silence (near-zero noise floor) at 16 kHz.
fn synth_silence_samples(duration_ms: usize) -> Vec<f32> {
    let n = (VOICE_SAMPLE_RATE_HZ as usize * duration_ms) / 1000;
    vec![0.0005; n]
}

fn f32_to_pcm16_le(samples: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        let clamped = s.clamp(-1.0, 1.0);
        let v = (clamped * 32767.0) as i16;
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

#[test]
fn adaptive_backoff_enforces_floor_and_scales_with_decode_time() {
    assert_eq!(compute_adaptive_decode_interval_ms(0, 400), 400);
    assert_eq!(compute_adaptive_decode_interval_ms(100, 400), 400);
    assert_eq!(compute_adaptive_decode_interval_ms(266, 400), 400);
    assert_eq!(compute_adaptive_decode_interval_ms(400, 400), 600);
    assert_eq!(compute_adaptive_decode_interval_ms(1000, 400), 1500);
}

#[test]
fn vad_gates_silence_and_detects_speech() {
    let cfg = VadConfig::default();

    let silence = synth_silence_samples(400);
    let silent_stats = analyze_vad_chunk(&silence, &cfg);
    assert!(!silent_stats.has_speech);
    assert_eq!(silent_stats.speech_frames, 0);
    assert!(silent_stats.trailing_silent_frames > 0);

    let speech = synth_speech_samples(400, 0.25);
    let speech_stats = analyze_vad_chunk(&speech, &cfg);
    assert!(speech_stats.has_speech);
    assert_eq!(speech_stats.speech_frames, speech_stats.total_frames);
    assert_eq!(speech_stats.trailing_silent_frames, 0);

    // Engine should not schedule any decode during pure silence.
    let mut engine = LiveTranscriptEngine::new(
        "sess-1".to_string(),
        "stream-1".to_string(),
        LiveTranscriptConfig::default(),
    );
    for _ in 0..5 {
        engine.push_samples(&silence).expect("push silence");
        assert!(
            !engine.should_decode(),
            "pure silence must never trigger decode"
        );
    }
    assert!(!engine.needs_final_decode());

    // Once speech arrives, engine should decode.
    engine.push_samples(&speech).expect("push speech");
    assert!(engine.should_decode());

    // After speech + >=300ms pause + one post-speech decode, ongoing silence must NOT re-decode.
    engine.push_samples(&silence).expect("push trailing silence");
    let (_, origin, total) = engine.snapshot_decode_window();
    engine.apply_decode_result(
        origin,
        total,
        vec![TimedWord {
            text: "hello".to_string(),
            start_secs: 2.0,
            end_secs: 2.35,
        }],
        120,
        false,
    );
    engine.push_samples(&silence).expect("push more silence");
    assert!(
        !engine.should_decode(),
        "ongoing silence after post-speech decode must skip inference (0% decode CPU)"
    );

    // New speech resumes decoding.
    engine.push_samples(&speech).expect("push resumed speech");
    assert!(engine.should_decode());
}

#[test]
fn sliding_window_stitching_prevents_duplicate_words_across_boundaries() {
    let mut engine = LiveTranscriptEngine::new(
        "sess-stitch".to_string(),
        "stream-stitch".to_string(),
        LiveTranscriptConfig::default(),
    );

    // Push 5.2s of speech + 400ms pause so phrase settles at pause.
    let speech_5s = synth_speech_samples(5200, 0.25);
    let pause_400ms = synth_silence_samples(400);
    engine.push_samples(&speech_5s).unwrap();
    engine.push_samples(&pause_400ms).unwrap();

    let (_, origin1, total1) = engine.snapshot_decode_window();
    let ev1 = engine
        .apply_decode_result(
            origin1,
            total1,
            vec![
                TimedWord {
                    text: "Hello".to_string(),
                    start_secs: 0.2,
                    end_secs: 0.6,
                },
                TimedWord {
                    text: "world".to_string(),
                    start_secs: 0.7,
                    end_secs: 1.2,
                },
                TimedWord {
                    text: "from".to_string(),
                    start_secs: 2.0,
                    end_secs: 2.4,
                },
                TimedWord {
                    text: "Helix".to_string(),
                    start_secs: 4.5,
                    end_secs: 5.0,
                },
            ],
            180,
            false,
        )
        .expect("first partial event");

    assert_eq!(ev1.committed, "Hello world from Helix");
    assert_eq!(ev1.tentative, "");
    assert!(engine.settled_cursor_secs() >= 5.0);

    // Push 2 more seconds of speech. Left-context (~6s) still includes earlier audio,
    // so Parakeet re-hears "Hello world from Helix" with slightly shifted timestamps
    // and punctuation, followed by "live dictation".
    let more_speech = synth_speech_samples(2000, 0.25);
    engine.push_samples(&more_speech).unwrap();

    let (_, origin2, total2) = engine.snapshot_decode_window();
    let ev2 = engine
        .apply_decode_result(
            origin2,
            total2,
            vec![
                TimedWord {
                    text: "Hello,".to_string(),
                    start_secs: 0.22 - origin2,
                    end_secs: 0.62 - origin2,
                },
                TimedWord {
                    text: "world".to_string(),
                    start_secs: 0.71 - origin2,
                    end_secs: 1.21 - origin2,
                },
                TimedWord {
                    text: "from".to_string(),
                    start_secs: 2.02 - origin2,
                    end_secs: 2.42 - origin2,
                },
                TimedWord {
                    text: "Helix,".to_string(),
                    start_secs: 4.55 - origin2,
                    end_secs: 5.05 - origin2,
                },
                TimedWord {
                    text: "live".to_string(),
                    start_secs: 5.8 - origin2,
                    end_secs: 6.2 - origin2,
                },
                TimedWord {
                    text: "dictation".to_string(),
                    start_secs: 6.3 - origin2,
                    end_secs: 7.0 - origin2,
                },
            ],
            200,
            true,
        )
        .expect("final partial event");

    assert_eq!(ev2.committed, "Hello world from Helix live dictation");
    assert_eq!(ev2.tentative, "");
    assert_eq!(engine.final_text(), "Hello world from Helix live dictation");
}

#[test]
fn flicker_suppression_stabilizes_steady_prefix_and_dims_tentative_tail() {
    let mut engine = LiveTranscriptEngine::new(
        "sess-flicker".to_string(),
        "stream-flicker".to_string(),
        LiveTranscriptConfig::default(),
    );

    // Pass 1: 1.5s speech -> nothing seen before, so all words start tentative.
    engine.push_samples(&synth_speech_samples(1500, 0.25)).unwrap();
    let (_, origin1, total1) = engine.snapshot_decode_window();
    let ev1 = engine
        .apply_decode_result(
            origin1,
            total1,
            vec![
                TimedWord {
                    text: "testing".to_string(),
                    start_secs: 0.1,
                    end_secs: 0.5,
                },
                TimedWord {
                    text: "one".to_string(),
                    start_secs: 0.6,
                    end_secs: 0.9,
                },
                TimedWord {
                    text: "two".to_string(),
                    start_secs: 1.0,
                    end_secs: 1.4,
                },
            ],
            100,
            false,
        )
        .expect("pass 1 event");
    assert_eq!(ev1.committed, "");
    assert_eq!(ev1.tentative, "testing one two");

    // Pass 2: 2.2s speech -> "testing one two" repeats steadily, "three" is new & tentative.
    engine.push_samples(&synth_speech_samples(700, 0.25)).unwrap();
    let (_, origin2, total2) = engine.snapshot_decode_window();
    let ev2 = engine
        .apply_decode_result(
            origin2,
            total2,
            vec![
                TimedWord {
                    text: "testing".to_string(),
                    start_secs: 0.1,
                    end_secs: 0.5,
                },
                TimedWord {
                    text: "one".to_string(),
                    start_secs: 0.6,
                    end_secs: 0.9,
                },
                TimedWord {
                    text: "two".to_string(),
                    start_secs: 1.0,
                    end_secs: 1.4,
                },
                TimedWord {
                    text: "three".to_string(),
                    start_secs: 1.5,
                    end_secs: 2.1,
                },
            ],
            100,
            false,
        )
        .expect("pass 2 event");
    assert_eq!(ev2.committed, "testing one two");
    assert_eq!(ev2.tentative, "three");
    assert_eq!(ev2.revision, 2);
}

#[test]
fn continuous_speech_settles_at_hard_cap_and_bounds_buffer() {
    let mut engine = LiveTranscriptEngine::new(
        "sess-cap".to_string(),
        "stream-cap".to_string(),
        LiveTranscriptConfig::default(),
    );

    // Push 12 seconds of continuous speech (above max_phrase_secs = 11.0s).
    engine.push_samples(&synth_speech_samples(12_000, 0.25)).unwrap();
    let (_, origin, total) = engine.snapshot_decode_window();

    let words: Vec<TimedWord> = (0..12)
        .map(|i| TimedWord {
            text: format!("word{}", i),
            start_secs: i as f32 + 0.1,
            end_secs: i as f32 + 0.8,
        })
        .collect();

    engine.apply_decode_result(origin, total, words, 300, false);

    // Should have settled words 0..10 (cursor ~ 9.8s) and trimmed audio buffer to retain ~6s left-context.
    assert!(engine.settled_cursor_secs() >= 9.0);
    assert!(
        engine.buffer_duration_secs() <= 9.0,
        "buffer should be trimmed around left_context + remaining tail, got {}s",
        engine.buffer_duration_secs()
    );
}

#[tokio::test]
async fn voice_manager_streaming_lifecycle_finish_and_cancel() {
    let dir = temp_voice_dir("lifecycle");
    let mgr = VoiceManager::new(dir.clone());
    let (sink, events) = CollectingSink::new();

    let decode_calls = Arc::new(AtomicUsize::new(0));
    let decode_calls_clone = decode_calls.clone();
    let decoder: WordDecoderFn = Arc::new(move |samples: Vec<f32>| {
        decode_calls_clone.fetch_add(1, Ordering::SeqCst);
        let dur = samples.len() as f32 / VOICE_SAMPLE_RATE_HZ as f32;
        if dur >= 0.8 {
            Ok(vec![
                TimedWord {
                    text: "hello".to_string(),
                    start_secs: 0.1,
                    end_secs: 0.4,
                },
                TimedWord {
                    text: "helix".to_string(),
                    start_secs: 0.45,
                    end_secs: 0.75,
                },
            ])
        } else {
            Ok(vec![TimedWord {
                text: "hello".to_string(),
                start_secs: 0.1,
                end_secs: 0.4,
            }])
        }
    });

    let mut cfg = LiveTranscriptConfig::default();
    cfg.min_decode_interval_ms = 50;

    let started = mgr
        .start_stream_with_decoder("session-abc".to_string(), cfg, decoder.clone(), sink.clone())
        .await
        .expect("start stream");
    assert_eq!(mgr.active_stream_count().await, 1);

    let chunk1 = f32_to_pcm16_le(&synth_speech_samples(500, 0.25));
    let chunk1_b64 = base64::engine::general_purpose::STANDARD.encode(&chunk1);
    mgr.push_stream_chunk_base64(&started.stream_id, &chunk1_b64)
        .await
        .expect("push chunk 1");

    tokio::time::sleep(Duration::from_millis(120)).await;

    let chunk2 = f32_to_pcm16_le(&synth_speech_samples(500, 0.25));
    mgr.push_stream_chunk_pcm16(&started.stream_id, &chunk2)
        .await
        .expect("push chunk 2");

    let finished = mgr
        .finish_stream(&started.stream_id)
        .await
        .expect("finish stream");
    assert_eq!(finished.text, "hello helix");
    assert_eq!(mgr.active_stream_count().await, 0);
    assert!(decode_calls.load(Ordering::SeqCst) >= 1);

    // Verify camelCase partial events were emitted with strictly monotonic revisions.
    let recorded = events.lock().unwrap();
    let partials: Vec<&Value> = recorded
        .iter()
        .filter(|(name, _)| name == "voice-transcript-partial")
        .map(|(_, v)| v)
        .collect();
    assert!(!partials.is_empty(), "expected voice-transcript-partial events");
    let mut prev_revision = 0u64;
    for ev in partials {
        assert_eq!(
            ev.get("sessionId").and_then(|v| v.as_str()),
            Some("session-abc")
        );
        assert_eq!(
            ev.get("streamId").and_then(|v| v.as_str()),
            Some(started.stream_id.as_str())
        );
        let revision = ev.get("revision").and_then(|v| v.as_u64()).unwrap_or(0);
        assert!(
            revision > prev_revision,
            "expected strictly monotonic revision, got {} after {}",
            revision,
            prev_revision
        );
        prev_revision = revision;
        assert!(ev.get("committed").and_then(|v| v.as_str()).is_some());
        assert!(ev.get("tentative").and_then(|v| v.as_str()).is_some());
    }
    drop(recorded);

    // Cancel lifecycle & idempotency.
    let started2 = mgr
        .start_stream_with_decoder("session-cancel".to_string(), cfg, decoder, sink)
        .await
        .expect("start second stream");
    assert_eq!(mgr.active_stream_count().await, 1);

    mgr.cancel_stream(&started2.stream_id)
        .await
        .expect("cancel stream");
    assert_eq!(mgr.active_stream_count().await, 0);

    // Second cancel is idempotent.
    mgr.cancel_stream(&started2.stream_id)
        .await
        .expect("idempotent cancel");

    // Finishing a cancelled stream returns error.
    assert!(mgr.finish_stream(&started2.stream_id).await.is_err());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn voice_prewarm_does_not_download_when_model_not_installed() {
    let dir = temp_voice_dir("prewarm");
    let mgr = VoiceManager::new(dir.clone());

    let status = mgr.prewarm().await.expect("prewarm returns status cleanly");
    assert!(!status.installed);
    assert!(!status.loaded);
    assert!(!status.downloading);
    assert!(!mgr.model_dir().exists(), "prewarm must never create/download model files");

    // start_stream should also reject missing model and bad sample rate.
    let (sink, _) = CollectingSink::new();
    let bad_rate = mgr
        .start_stream("s1".to_string(), 44_100, sink.clone())
        .await;
    assert!(bad_rate.is_err());
    assert!(bad_rate.unwrap_err().contains("Unsupported audio sample rate"));

    let missing = mgr
        .start_stream("s1".to_string(), VOICE_SAMPLE_RATE_HZ, sink)
        .await;
    assert!(missing.is_err());
    assert!(missing.unwrap_err().contains("not downloaded"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn engine_collapses_runaway_tdt_stutter_loops_and_deduplicates_multiword_boundary_overlap() {
    let mut cfg = LiveTranscriptConfig::default();
    cfg.min_phrase_settle_secs = 2.0;
    cfg.pause_settle_ms = 300;
    let mut engine = LiveTranscriptEngine::new("s-dedup".into(), "st-dedup".into(), cfg);

    // Push 2.5s of speech + 0.5s pause to settle first phrase.
    engine.push_samples(&synth_speech_samples(2500, 0.25)).unwrap();
    engine.push_samples(&vec![0.0; (VOICE_SAMPLE_RATE_HZ as usize) / 2]).unwrap();

    // Simulate a runaway TDT token loop ("it" repeated 8 times in a tight span).
    let pass1_words = vec![
        TimedWord { text: "It".into(), start_secs: 0.1, end_secs: 0.2 },
        TimedWord { text: "it".into(), start_secs: 0.2, end_secs: 0.3 },
        TimedWord { text: "it".into(), start_secs: 0.3, end_secs: 0.4 },
        TimedWord { text: "it".into(), start_secs: 0.4, end_secs: 0.5 },
        TimedWord { text: "it".into(), start_secs: 0.5, end_secs: 0.6 },
        TimedWord { text: "it".into(), start_secs: 0.6, end_secs: 0.7 },
        TimedWord { text: "seems".into(), start_secs: 0.8, end_secs: 1.1 },
        TimedWord { text: "to".into(), start_secs: 1.1, end_secs: 1.3 },
        TimedWord { text: "work".into(), start_secs: 1.3, end_secs: 1.6 },
    ];
    let (_, origin1, total1) = engine.snapshot_decode_window();
    engine.apply_decode_result(origin1, total1, pass1_words, 50, false);
    assert_eq!(engine.committed_text(), "It seems to work");

    // Push more speech and simulate a second decode whose timestamps drifted by +0.6s
    // (exceeding alignment_tolerance_secs=0.4s) so the last 2 settled words ("to work")
    // appear past settled_cursor_secs and must be stripped by multi-word boundary dedup.
    engine.push_samples(&synth_speech_samples(1500, 0.25)).unwrap();
    let (_, origin2, total2) = engine.snapshot_decode_window();
    let pass2_words = vec![
        TimedWord { text: "to".into(), start_secs: 2.2 - origin2, end_secs: 2.4 - origin2 },
        TimedWord { text: "work".into(), start_secs: 2.4 - origin2, end_secs: 2.7 - origin2 },
        TimedWord { text: "cleanly".into(), start_secs: 2.8 - origin2, end_secs: 3.3 - origin2 },
    ];
    engine.apply_decode_result(origin2, total2, pass2_words, 50, true);
    assert_eq!(engine.final_text(), "It seems to work cleanly");
}

#[test]
fn ui_settings_defaults_voice_live_streaming_off_and_roundtrips() {
    let defaults = helix_core::ui_preferences::UiSettings::default();
    assert!(!defaults.voice_live_streaming);
    assert!(!defaults.voice_prewarm_model);

    let parsed: helix_core::ui_preferences::UiSettings =
        serde_json::from_str(r#"{"voiceLiveStreaming": true, "voicePrewarmModel": true}"#)
            .expect("deserialize");
    assert!(parsed.voice_live_streaming);
    assert!(parsed.voice_prewarm_model);
    let serialized = serde_json::to_value(&parsed).expect("serialize");
    assert_eq!(serialized["voiceLiveStreaming"], serde_json::json!(true));
    assert_eq!(serialized["voicePrewarmModel"], serde_json::json!(true));
}
