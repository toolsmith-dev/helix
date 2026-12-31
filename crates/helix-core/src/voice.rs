use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio::sync::{watch, Mutex as TokioMutex, Notify};
#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
use transcribe_rs::onnx::parakeet::{ParakeetModel, ParakeetParams, TimestampGranularity};
#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
use transcribe_rs::onnx::Quantization;

use crate::events::EventSink;

pub const VOICE_MODEL_ID: &str = "parakeet-tdt-0.6b-v3-int8";
pub const VOICE_MODEL_NAME: &str = "NVIDIA Parakeet TDT 0.6B v3 (INT8)";
pub const VOICE_MODEL_DEFAULT_BASE_URL: &str =
    "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/main";

pub const VOICE_SAMPLE_RATE_HZ: u32 = 16_000;
/// 5 minutes of 16 kHz mono 16-bit PCM = 16,000 * 2 * 300 = 9,600,000 bytes.
pub const VOICE_MAX_PCM16_BYTES: usize = 16_000 * 2 * 300;
pub const MODEL_IDLE_UNLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MODEL_IDLE_REAPER_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy)]
pub struct VoiceModelFileSpec {
    pub filename: &'static str,
    pub approx_bytes: u64,
}

pub const VOICE_MODEL_FILES: &[VoiceModelFileSpec] = &[
    VoiceModelFileSpec {
        filename: "encoder-model.int8.onnx",
        approx_bytes: 652_000_000,
    },
    VoiceModelFileSpec {
        filename: "decoder_joint-model.int8.onnx",
        approx_bytes: 18_200_000,
    },
    VoiceModelFileSpec {
        filename: "nemo128.onnx",
        approx_bytes: 140_000,
    },
    VoiceModelFileSpec {
        filename: "vocab.txt",
        approx_bytes: 94_000,
    },
    VoiceModelFileSpec {
        filename: "config.json",
        approx_bytes: 120,
    },
];

pub fn approx_total_model_bytes() -> u64 {
    VOICE_MODEL_FILES.iter().map(|f| f.approx_bytes).sum()
}

pub fn is_voice_transcription_supported() -> bool {
    !cfg!(all(target_os = "macos", target_arch = "x86_64"))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceModelStatus {
    pub model_id: String,
    pub model_name: String,
    pub installed: bool,
    pub loaded: bool,
    pub downloading: bool,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub size_on_disk_bytes: u64,
    pub model_dir: String,
    pub current_file: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDownloadProgressEvent {
    pub model_id: String,
    pub status: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub current_file: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscriptionResult {
    pub text: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStreamStartResult {
    pub stream_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscriptPartialEvent {
    pub session_id: String,
    pub stream_id: String,
    pub revision: u64,
    pub committed: String,
    pub tentative: String,
}

/// A single word with timestamps relative to the start of the decoded audio window.
#[derive(Debug, Clone, PartialEq)]
pub struct TimedWord {
    pub text: String,
    pub start_secs: f32,
    pub end_secs: f32,
}

impl TimedWord {
    pub fn midpoint_secs(&self) -> f32 {
        0.5 * (self.start_secs + self.end_secs)
    }
}

/// Lightweight energy (RMS) + zero-crossing rate (ZCR) VAD configuration.
#[derive(Debug, Clone, Copy)]
pub struct VadConfig {
    /// Analysis frame size in samples (default: 320 = 20ms at 16 kHz).
    pub frame_samples: usize,
    /// Minimum RMS energy for a frame to be considered speech.
    pub speech_rms_threshold: f32,
    /// High RMS energy threshold where speech is accepted regardless of ZCR (e.g. sibilants).
    pub high_energy_rms_threshold: f32,
    /// Maximum zero-crossing rate for normal-energy speech frames (filters pure hiss/static).
    pub max_speech_zcr: f32,
}

impl Default for VadConfig {
    fn default() -> Self {
        Self {
            frame_samples: 320,
            speech_rms_threshold: 0.012,
            high_energy_rms_threshold: 0.035,
            max_speech_zcr: 0.45,
        }
    }
}

/// Result of analyzing a PCM f32 chunk with the lightweight energy + ZCR VAD.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VadChunkStats {
    pub total_frames: usize,
    pub speech_frames: usize,
    pub has_speech: bool,
    /// Number of consecutive silent frames at the end of this chunk.
    pub trailing_silent_frames: usize,
    pub peak_rms: f32,
}

pub fn analyze_vad_chunk(samples: &[f32], config: &VadConfig) -> VadChunkStats {
    if samples.is_empty() || config.frame_samples == 0 {
        return VadChunkStats {
            total_frames: 0,
            speech_frames: 0,
            has_speech: false,
            trailing_silent_frames: 0,
            peak_rms: 0.0,
        };
    }

    let mut total_frames = 0usize;
    let mut speech_frames = 0usize;
    let mut trailing_silent_frames = 0usize;
    let mut peak_rms = 0.0f32;

    for frame in samples.chunks(config.frame_samples) {
        if frame.is_empty() {
            continue;
        }
        total_frames += 1;

        let mut sum_sq = 0.0f32;
        let mut zero_crossings = 0usize;
        let mut prev = frame[0];
        for (idx, &s) in frame.iter().enumerate() {
            sum_sq += s * s;
            if idx > 0 && ((s >= 0.0) != (prev >= 0.0)) {
                zero_crossings += 1;
            }
            prev = s;
        }
        let rms = (sum_sq / frame.len() as f32).sqrt();
        if rms > peak_rms {
            peak_rms = rms;
        }
        let zcr = if frame.len() > 1 {
            zero_crossings as f32 / (frame.len() - 1) as f32
        } else {
            0.0
        };

        let is_speech = rms >= config.high_energy_rms_threshold
            || (rms >= config.speech_rms_threshold && zcr <= config.max_speech_zcr);

        if is_speech {
            speech_frames += 1;
            trailing_silent_frames = 0;
        } else {
            trailing_silent_frames += 1;
        }
    }

    VadChunkStats {
        total_frames,
        speech_frames,
        has_speech: speech_frames > 0,
        trailing_silent_frames,
        peak_rms,
    }
}

/// Adaptive back-off interval: `max(min_interval_ms, ceil(1.5 * last_decode_ms))`.
pub fn compute_adaptive_decode_interval_ms(last_decode_ms: u64, min_interval_ms: u64) -> u64 {
    let scaled = ((last_decode_ms as f64) * 1.5).ceil() as u64;
    scaled.max(min_interval_ms)
}

/// Configuration for the bounded sliding-window live transcript engine.
#[derive(Debug, Clone, Copy)]
pub struct LiveTranscriptConfig {
    pub sample_rate: u32,
    /// Settled left-context retained in the decode window (seconds). Default: 6.0s.
    pub left_context_secs: f32,
    /// Minimum unsettled phrase length before settling on a pause. Default: 5.0s.
    pub min_phrase_settle_secs: f32,
    /// Pause duration (ms) that triggers phrase settling once `min_phrase_settle_secs` is reached. Default: 300ms.
    pub pause_settle_ms: u64,
    /// Hard cap on unsettled phrase length before forcing settlement (seconds). Default: 11.0s (~9-13s).
    pub max_phrase_secs: f32,
    /// Minimum interval between decode passes (ms). Default: 400ms.
    pub min_decode_interval_ms: u64,
    /// Minimum audio (ms) required before running the first decode pass. Default: 300ms.
    pub min_audio_for_first_decode_ms: u64,
    /// Midpoint timestamp tolerance (seconds) when aligning words across decode passes. Default: 0.40s.
    pub alignment_tolerance_secs: f32,
    /// Hold back the very last trailing word if its end is within this distance (seconds) of the live audio edge.
    pub edge_stability_margin_secs: f32,
    pub vad: VadConfig,
}

impl Default for LiveTranscriptConfig {
    fn default() -> Self {
        Self {
            sample_rate: VOICE_SAMPLE_RATE_HZ,
            left_context_secs: 6.0,
            min_phrase_settle_secs: 5.0,
            pause_settle_ms: 300,
            max_phrase_secs: 11.0,
            min_decode_interval_ms: 400,
            min_audio_for_first_decode_ms: 300,
            alignment_tolerance_secs: 0.40,
            edge_stability_margin_secs: 0.35,
            vad: VadConfig::default(),
        }
    }
}

/// Pure sliding-window live transcript state machine (VAD gating, phrase settling,
/// word+midpoint stitching, flicker suppression, and adaptive back-off).
pub struct LiveTranscriptEngine {
    session_id: String,
    stream_id: String,
    config: LiveTranscriptConfig,
    /// Audio buffer starting at `buffer_origin_sample`.
    audio_buffer: Vec<f32>,
    /// Absolute sample index of `audio_buffer[0]`.
    buffer_origin_sample: u64,
    /// Total samples received across the entire stream.
    total_samples_received: u64,
    /// Words permanently settled with absolute timestamps from stream start.
    settled_words: Vec<TimedWord>,
    /// Absolute timestamp (seconds) up to which words have been settled.
    settled_cursor_secs: f32,
    /// Unsettled words from the previous decode pass (for flicker suppression).
    previous_tail_words: Vec<TimedWord>,
    /// Latest committed display text (settled + steady prefix of unsettled).
    committed_text: String,
    /// Latest tentative display text (unstable trailing words).
    tentative_text: String,
    /// Monotonically increasing revision emitted on every display change.
    revision: u64,
    /// Duration (ms) of the last decode pass (for adaptive back-off).
    last_decode_ms: u64,
    /// Consecutive trailing silence duration in milliseconds.
    trailing_silence_ms: u64,
    /// Whether any speech frame has been detected after `settled_cursor_secs`.
    unsettled_has_speech: bool,
    /// Whether a decode pass has already run after speech stopped (enables 0% CPU during ongoing silence).
    decoded_after_speech_end: bool,
    /// `total_samples_received` at the time of the most recent decode pass.
    samples_at_last_decode: u64,
}

impl LiveTranscriptEngine {
    pub fn new(session_id: String, stream_id: String, config: LiveTranscriptConfig) -> Self {
        Self {
            session_id,
            stream_id,
            config,
            audio_buffer: Vec::new(),
            buffer_origin_sample: 0,
            total_samples_received: 0,
            settled_words: Vec::new(),
            settled_cursor_secs: 0.0,
            previous_tail_words: Vec::new(),
            committed_text: String::new(),
            tentative_text: String::new(),
            revision: 0,
            last_decode_ms: 0,
            trailing_silence_ms: 0,
            unsettled_has_speech: false,
            decoded_after_speech_end: false,
            samples_at_last_decode: 0,
        }
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn stream_id(&self) -> &str {
        &self.stream_id
    }

    pub fn config(&self) -> &LiveTranscriptConfig {
        &self.config
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn committed_text(&self) -> &str {
        &self.committed_text
    }

    pub fn tentative_text(&self) -> &str {
        &self.tentative_text
    }

    pub fn settled_cursor_secs(&self) -> f32 {
        self.settled_cursor_secs
    }

    pub fn buffer_duration_secs(&self) -> f32 {
        self.audio_buffer.len() as f32 / self.config.sample_rate as f32
    }

    pub fn total_duration_secs(&self) -> f32 {
        self.total_samples_received as f32 / self.config.sample_rate as f32
    }

    pub fn trailing_silence_ms(&self) -> u64 {
        self.trailing_silence_ms
    }

    pub fn next_decode_interval_ms(&self) -> u64 {
        compute_adaptive_decode_interval_ms(self.last_decode_ms, self.config.min_decode_interval_ms)
    }

    /// Append 16 kHz mono f32 samples to the stream and update VAD state.
    pub fn push_samples(&mut self, samples: &[f32]) -> Result<VadChunkStats, String> {
        let max_samples = VOICE_MAX_PCM16_BYTES / 2;
        if self
            .total_samples_received
            .saturating_add(samples.len() as u64)
            > max_samples as u64
        {
            return Err("Audio recording exceeds the 5 minute maximum length".to_string());
        }

        let stats = analyze_vad_chunk(samples, &self.config.vad);
        self.audio_buffer.extend_from_slice(samples);
        self.total_samples_received = self.total_samples_received.saturating_add(samples.len() as u64);

        let frame_ms = if self.config.sample_rate > 0 {
            ((self.config.vad.frame_samples as u64) * 1000) / (self.config.sample_rate as u64)
        } else {
            20
        };

        if stats.has_speech {
            self.unsettled_has_speech = true;
            self.decoded_after_speech_end = false;
            self.trailing_silence_ms = (stats.trailing_silent_frames as u64).saturating_mul(frame_ms);
        } else {
            let chunk_ms = if self.config.sample_rate > 0 {
                ((samples.len() as u64) * 1000) / (self.config.sample_rate as u64)
            } else {
                0
            };
            self.trailing_silence_ms = self.trailing_silence_ms.saturating_add(chunk_ms);
        }

        // Prevent unbounded buffer growth during very long silence before any speech arrives
        // or after a phrase has settled.
        self.trim_silent_prefix_if_idle();

        Ok(stats)
    }

    /// Returns true if the engine should run a decode pass right now.
    /// Returns false during pure silence or ongoing post-speech silence (0% decode CPU).
    pub fn should_decode(&self) -> bool {
        if !self.unsettled_has_speech {
            return false;
        }
        if self.total_samples_received <= self.samples_at_last_decode {
            return false;
        }
        let min_samples =
            (self.config.min_audio_for_first_decode_ms * self.config.sample_rate as u64) / 1000;
        if self.audio_buffer.len() < min_samples as usize {
            return false;
        }
        if self.decoded_after_speech_end && self.trailing_silence_ms >= self.config.pause_settle_ms
        {
            return false;
        }
        true
    }

    /// Returns true if a final decode pass is needed on stream finish.
    pub fn needs_final_decode(&self) -> bool {
        if !self.unsettled_has_speech {
            return false;
        }
        if self.audio_buffer.is_empty() {
            return false;
        }
        if self.total_samples_received > self.samples_at_last_decode {
            return true;
        }
        !self.previous_tail_words.is_empty() && !self.decoded_after_speech_end
    }

    /// Snapshot the bounded sliding decode window `(samples, window_origin_secs, total_samples_at_snapshot)`.
    pub fn snapshot_decode_window(&self) -> (Vec<f32>, f32, u64) {
        let origin_secs = self.buffer_origin_sample as f32 / self.config.sample_rate as f32;
        (
            self.audio_buffer.clone(),
            origin_secs,
            self.total_samples_received,
        )
    }

    /// Apply a decode pass result, perform alignment stitching, phrase settling,
    /// buffer trimming, and flicker suppression.
    /// Returns `Some(VoiceTranscriptPartialEvent)` if `committed` or `tentative` changed.
    pub fn apply_decode_result(
        &mut self,
        window_origin_secs: f32,
        snapshot_total_samples: u64,
        decoded_words: Vec<TimedWord>,
        decode_duration_ms: u64,
        is_final: bool,
    ) -> Option<VoiceTranscriptPartialEvent> {
        self.last_decode_ms = decode_duration_ms;
        self.samples_at_last_decode = self.samples_at_last_decode.max(snapshot_total_samples);

        let snapshot_end_secs = snapshot_total_samples as f32 / self.config.sample_rate as f32;

        // Convert window-relative timestamps to absolute stream timestamps and
        // defensively collapse any runaway TDT decoder token-repetition loops.
        let abs_words: Vec<TimedWord> = collapse_runaway_stutters(
            decoded_words
                .into_iter()
                .filter_map(|w| {
                    let text = w.text.trim().to_string();
                    if text.is_empty() {
                        return None;
                    }
                    Some(TimedWord {
                        text,
                        start_secs: (window_origin_secs + w.start_secs).max(0.0),
                        end_secs: (window_origin_secs + w.end_secs).max(0.0),
                    })
                })
                .collect(),
        );

        // 1. Stitch decoded words against already-settled left-context using
        //    word-text + midpoint-timestamp alignment so words never duplicate.
        let new_words = self.stitch_against_settled(window_origin_secs, &abs_words);

        // 2. Phrase settling: settle on >=300ms pause once phrase hits ~5s,
        //    or hard-cap at ~9-13s (default 11s), or settle all on final pass.
        let unsettled_duration_secs = (snapshot_end_secs - self.settled_cursor_secs).max(0.0);
        let in_pause = self.trailing_silence_ms >= self.config.pause_settle_ms;

        let remaining_unsettled: Vec<TimedWord> = if is_final {
            self.settled_words.extend(new_words);
            self.settled_cursor_secs = self
                .settled_words
                .last()
                .map(|w| w.end_secs.max(self.settled_cursor_secs))
                .unwrap_or(snapshot_end_secs);
            self.unsettled_has_speech = false;
            self.decoded_after_speech_end = true;
            Vec::new()
        } else if unsettled_duration_secs >= self.config.min_phrase_settle_secs && in_pause {
            self.settled_words.extend(new_words);
            let pause_secs = self.config.pause_settle_ms as f32 / 1000.0;
            self.settled_cursor_secs = self
                .settled_words
                .last()
                .map(|w| w.end_secs.max(self.settled_cursor_secs))
                .unwrap_or((snapshot_end_secs - pause_secs).max(self.settled_cursor_secs));
            self.unsettled_has_speech = false;
            self.decoded_after_speech_end = true;
            Vec::new()
        } else if unsettled_duration_secs >= self.config.max_phrase_secs {
            // Hard cap: settle everything except the last 2 trailing words so we don't
            // freeze a half-spoken word right at the live audio edge.
            let keep_tail = 2usize;
            if new_words.len() > keep_tail {
                let split_at = new_words.len() - keep_tail;
                self.settled_words.extend(new_words[..split_at].iter().cloned());
                if let Some(last_settled) = self.settled_words.last() {
                    self.settled_cursor_secs = last_settled.end_secs.max(self.settled_cursor_secs);
                }
                new_words[split_at..].to_vec()
            } else {
                // Very few words despite long duration — advance cursor defensively
                // so the window stays bounded.
                self.settled_words.extend(new_words);
                self.settled_cursor_secs = self
                    .settled_words
                    .last()
                    .map(|w| w.end_secs.max(self.settled_cursor_secs))
                    .unwrap_or((snapshot_end_secs - 1.5).max(self.settled_cursor_secs));
                Vec::new()
            }
        } else {
            if in_pause {
                self.decoded_after_speech_end = true;
            }
            new_words
        };

        // 3. Trim audio buffer to retain ~left_context_secs before settled_cursor_secs.
        self.trim_audio_buffer();

        // 4. Flicker suppression (steady trailing-word stability).
        let (steady_unsettled, tentative_words) = if is_final {
            self.previous_tail_words.clear();
            (&[][..], &[][..])
        } else {
            let common_prefix_len = common_normalized_prefix_len(
                &self.previous_tail_words,
                &remaining_unsettled,
            );
            let mut steady_len = common_prefix_len;

            // If we are not in a pause and the last steady word is right at the live audio
            // edge, keep it in tentative for one more pass to suppress trailing-word flicker.
            if !in_pause && steady_len > 0 && steady_len == remaining_unsettled.len() {
                if let Some(last) = remaining_unsettled.last() {
                    if snapshot_end_secs - last.end_secs < self.config.edge_stability_margin_secs {
                        steady_len = steady_len.saturating_sub(1);
                    }
                }
            }

            self.previous_tail_words = remaining_unsettled.clone();
            (
                &remaining_unsettled[..steady_len],
                &remaining_unsettled[steady_len..],
            )
        };

        // Recompute committed and tentative strings.
        let mut committed_all: Vec<&str> = self
            .settled_words
            .iter()
            .map(|w| w.text.as_str())
            .collect();
        committed_all.extend(steady_unsettled.iter().map(|w| w.text.as_str()));
        let new_committed = join_words(&committed_all);

        let tentative_refs: Vec<&str> = tentative_words.iter().map(|w| w.text.as_str()).collect();
        let new_tentative = join_words(&tentative_refs);

        if new_committed != self.committed_text || new_tentative != self.tentative_text {
            self.committed_text = new_committed;
            self.tentative_text = new_tentative;
            self.revision = self.revision.saturating_add(1);
            Some(VoiceTranscriptPartialEvent {
                session_id: self.session_id.clone(),
                stream_id: self.stream_id.clone(),
                revision: self.revision,
                committed: self.committed_text.clone(),
                tentative: self.tentative_text.clone(),
            })
        } else {
            None
        }
    }

    /// Finalize without running another decode pass (e.g. when audio is already fully decoded).
    pub fn finalize_without_decode(&mut self) -> String {
        if !self.previous_tail_words.is_empty() {
            self.settled_words.append(&mut self.previous_tail_words);
        }
        let all: Vec<&str> = self.settled_words.iter().map(|w| w.text.as_str()).collect();
        let final_text = join_words(&all);
        self.committed_text = final_text.clone();
        self.tentative_text.clear();
        final_text
    }

    /// Return the full finalized transcript text.
    pub fn final_text(&self) -> String {
        let all: Vec<&str> = self.settled_words.iter().map(|w| w.text.as_str()).collect();
        join_words(&all)
    }

    fn stitch_against_settled(
        &self,
        window_origin_secs: f32,
        abs_words: &[TimedWord],
    ) -> Vec<TimedWord> {
        if abs_words.is_empty() {
            return Vec::new();
        }
        if self.settled_words.is_empty() {
            return abs_words.to_vec();
        }

        let tol = self.config.alignment_tolerance_secs;

        // Collect settled words that overlap the current decode window.
        let context_settled: Vec<&TimedWord> = self
            .settled_words
            .iter()
            .filter(|w| w.midpoint_secs() >= window_origin_secs - tol)
            .collect();

        let start_idx = if !context_settled.is_empty() {
            find_alignment_split_index(&context_settled, abs_words, self.settled_cursor_secs, tol)
        } else {
            abs_words
                .iter()
                .position(|w| w.midpoint_secs() > self.settled_cursor_secs + 0.05)
                .unwrap_or(abs_words.len())
        };

        let mut candidate = abs_words[start_idx..].to_vec();

        // Defensive multi-word boundary deduplication: if timestamps drifted across a
        // sliding-window trim and the prefix of `candidate` lexically duplicates the
        // tail of `settled_words` near the boundary, strip the overlapping prefix.
        let max_overlap = self.settled_words.len().min(candidate.len()).min(6);
        let mut overlap_to_drop = 0usize;
        for k in (1..=max_overlap).rev() {
            let settled_tail = &self.settled_words[self.settled_words.len() - k..];
            let cand_head = &candidate[..k];
            let all_match = settled_tail.iter().zip(cand_head.iter()).all(|(s, c)| {
                let ns = normalize_word(&s.text);
                let nc = normalize_word(&c.text);
                !ns.is_empty() && ns == nc
            });
            if all_match {
                let max_time_gap = if k >= 2 { 1.5 } else { 0.35 };
                if let (Some(last_s), Some(first_c)) = (settled_tail.last(), cand_head.first()) {
                    if first_c.start_secs <= last_s.end_secs + max_time_gap {
                        overlap_to_drop = k;
                        break;
                    }
                }
            }
        }
        if overlap_to_drop > 0 {
            candidate.drain(..overlap_to_drop);
        }

        candidate
    }

    fn trim_audio_buffer(&mut self) {
        let keep_from_secs = (self.settled_cursor_secs - self.config.left_context_secs).max(0.0);
        let keep_from_sample = (keep_from_secs * self.config.sample_rate as f32).floor() as u64;
        if keep_from_sample > self.buffer_origin_sample {
            let drain_count = (keep_from_sample - self.buffer_origin_sample) as usize;
            let drain_count = drain_count.min(self.audio_buffer.len());
            if drain_count > 0 {
                self.audio_buffer.drain(..drain_count);
                self.buffer_origin_sample += drain_count as u64;
            }
        }
    }

    fn trim_silent_prefix_if_idle(&mut self) {
        if self.unsettled_has_speech {
            return;
        }
        // Keep at most `left_context_secs` of trailing silence when idle so memory stays bounded.
        let max_idle_samples =
            (self.config.left_context_secs * self.config.sample_rate as f32) as usize;
        if self.audio_buffer.len() > max_idle_samples {
            let drain_count = self.audio_buffer.len() - max_idle_samples;
            self.audio_buffer.drain(..drain_count);
            self.buffer_origin_sample += drain_count as u64;
            let new_origin_secs =
                self.buffer_origin_sample as f32 / self.config.sample_rate as f32;
            if new_origin_secs > self.settled_cursor_secs {
                self.settled_cursor_secs = new_origin_secs;
            }
        }
    }
}

fn normalize_word(s: &str) -> String {
    s.trim()
        .trim_matches(|c: char| !c.is_alphanumeric() && c != '\'')
        .to_ascii_lowercase()
}

/// Defensively collapse runaway consecutive word repetitions (3+ identical normalized
/// words in a row within a tight time window) caused by TDT duration-head stalls.
fn collapse_runaway_stutters(words: Vec<TimedWord>) -> Vec<TimedWord> {
    let mut out: Vec<TimedWord> = Vec::with_capacity(words.len());
    let mut i = 0;
    while i < words.len() {
        let norm = normalize_word(&words[i].text);
        if norm.is_empty() {
            out.push(words[i].clone());
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < words.len()
            && normalize_word(&words[j].text) == norm
            && (words[j].start_secs - words[j - 1].end_secs) <= 0.6
        {
            j += 1;
        }
        let run_len = j - i;
        if run_len >= 3 {
            // Collapse runaway repetition loop (e.g. "it it it it it...") to a single word.
            let mut merged = words[i].clone();
            merged.end_secs = words[j - 1].end_secs.max(merged.end_secs);
            out.push(merged);
        } else {
            out.extend_from_slice(&words[i..j]);
        }
        i = j;
    }
    out
}

fn common_normalized_prefix_len(a: &[TimedWord], b: &[TimedWord]) -> usize {
    a.iter()
        .zip(b.iter())
        .take_while(|(wa, wb)| {
            let na = normalize_word(&wa.text);
            let nb = normalize_word(&wb.text);
            !na.is_empty() && na == nb
        })
        .count()
}

fn join_words(words: &[&str]) -> String {
    let mut out = String::new();
    for raw in words {
        let w = raw.trim();
        if w.is_empty() {
            continue;
        }
        if !out.is_empty() {
            let is_standalone_punct = w.chars().all(|c| matches!(c, '.' | ',' | '?' | '!' | ';' | ':'));
            if !is_standalone_punct {
                out.push(' ');
            }
        }
        out.push_str(w);
    }
    out
}

/// Find the index in `abs_words` where genuinely new (post-settled) words begin,
/// aligning the tail of `context_settled` by normalized word text + midpoint timestamp.
fn find_alignment_split_index(
    context_settled: &[&TimedWord],
    abs_words: &[TimedWord],
    settled_cursor_secs: f32,
    tolerance_secs: f32,
) -> usize {
    let last_settled = match context_settled.last() {
        Some(w) => w,
        None => return 0,
    };
    let last_norm = normalize_word(&last_settled.text);
    let last_mid = last_settled.midpoint_secs();

    // 1. Try matching the last settled word (preferring longer matching suffixes, then closest midpoint).
    let mut best: Option<(usize, f32, usize)> = None; // (suffix_match_len, mid_diff, abs_idx)
    if !last_norm.is_empty() {
        for (i, w) in abs_words.iter().enumerate() {
            if normalize_word(&w.text) != last_norm {
                continue;
            }
            let mid_diff = (w.midpoint_secs() - last_mid).abs();
            if mid_diff > tolerance_secs {
                continue;
            }
            // Count how many preceding settled words also match in sequence.
            let mut match_len = 1usize;
            while match_len < context_settled.len() && match_len <= i {
                let s_word = context_settled[context_settled.len() - 1 - match_len];
                let a_word = &abs_words[i - match_len];
                let s_norm = normalize_word(&s_word.text);
                let a_norm = normalize_word(&a_word.text);
                if !s_norm.is_empty()
                    && s_norm == a_norm
                    && (a_word.midpoint_secs() - s_word.midpoint_secs()).abs() <= tolerance_secs
                {
                    match_len += 1;
                } else {
                    break;
                }
            }
            let replace = match best {
                None => true,
                Some((best_len, best_diff, _)) => {
                    match_len > best_len || (match_len == best_len && mid_diff < best_diff)
                }
            };
            if replace {
                best = Some((match_len, mid_diff, i));
            }
        }
    }

    if let Some((_, _, idx)) = best {
        return idx + 1;
    }

    // 2. Fallback: if the very last settled word was re-tokenized, try anchoring on the
    //    second-to-last settled word and skip anything up to settled_cursor_secs.
    if context_settled.len() >= 2 {
        let prev_settled = context_settled[context_settled.len() - 2];
        let prev_norm = normalize_word(&prev_settled.text);
        let prev_mid = prev_settled.midpoint_secs();
        if !prev_norm.is_empty() {
            let mut best_prev: Option<(f32, usize)> = None;
            for (i, w) in abs_words.iter().enumerate() {
                if normalize_word(&w.text) == prev_norm {
                    let diff = (w.midpoint_secs() - prev_mid).abs();
                    if diff <= tolerance_secs {
                        if best_prev.map(|(bd, _)| diff < bd).unwrap_or(true) {
                            best_prev = Some((diff, i));
                        }
                    }
                }
            }
            if let Some((_, anchor_idx)) = best_prev {
                let mut split = anchor_idx + 1;
                while split < abs_words.len()
                    && abs_words[split].midpoint_secs() <= settled_cursor_secs + 0.05
                {
                    split += 1;
                }
                return split;
            }
        }
    }

    // 3. Pure timestamp fallback.
    abs_words
        .iter()
        .position(|w| w.midpoint_secs() > settled_cursor_secs + 0.05)
        .unwrap_or(abs_words.len())
}

/// Type-erased word decoder used by `LiveTranscriptSession` (backed by `ParakeetModel`
/// in production, or a custom closure in integration tests).
pub type WordDecoderFn =
    Arc<dyn Fn(Vec<f32>) -> Result<Vec<TimedWord>, String> + Send + Sync + 'static>;

/// Active streaming dictation session managed by `VoiceManager`.
pub struct LiveTranscriptSession {
    engine: Arc<TokioMutex<LiveTranscriptEngine>>,
    notify: Arc<Notify>,
    cancel_tx: watch::Sender<bool>,
    worker_handle: TokioMutex<Option<tokio::task::JoinHandle<()>>>,
    decoder: WordDecoderFn,
    event_sink: Arc<dyn EventSink>,
    started_at: Instant,
}

impl LiveTranscriptSession {
    pub fn spawn(
        session_id: String,
        stream_id: String,
        config: LiveTranscriptConfig,
        decoder: WordDecoderFn,
        event_sink: Arc<dyn EventSink>,
    ) -> Arc<Self> {
        let engine = Arc::new(TokioMutex::new(LiveTranscriptEngine::new(
            session_id,
            stream_id,
            config,
        )));
        let notify = Arc::new(Notify::new());
        let (cancel_tx, mut cancel_rx) = watch::channel(false);

        let loop_engine = engine.clone();
        let loop_notify = notify.clone();
        let loop_decoder = decoder.clone();
        let loop_sink = event_sink.clone();

        let handle = tokio::spawn(async move {
            let mut last_decode_finished: Option<Instant> = None;

            loop {
                if *cancel_rx.borrow() {
                    break;
                }

                // Wait for new audio chunks or cancellation.
                let should_run_now = {
                    let eng = loop_engine.lock().await;
                    eng.should_decode()
                };

                if !should_run_now {
                    tokio::select! {
                        biased;
                        _ = cancel_rx.changed() => {
                            if *cancel_rx.borrow() {
                                break;
                            }
                        }
                        _ = loop_notify.notified() => {}
                    }
                    continue;
                }

                // Adaptive back-off: interval = max(400ms, 1.5 * last_decode_ms).
                if let Some(prev_done) = last_decode_finished {
                    let interval_ms = {
                        let eng = loop_engine.lock().await;
                        eng.next_decode_interval_ms()
                    };
                    let target = Duration::from_millis(interval_ms);
                    let elapsed = prev_done.elapsed();
                    if elapsed < target {
                        let remaining = target - elapsed;
                        tokio::select! {
                            biased;
                            _ = cancel_rx.changed() => {
                                if *cancel_rx.borrow() {
                                    break;
                                }
                            }
                            _ = tokio::time::sleep(remaining) => {}
                        }
                        if *cancel_rx.borrow() {
                            break;
                        }
                    }
                }

                // Re-check after sleep in case state changed.
                let (window_samples, window_origin_secs, snapshot_total_samples) = {
                    let eng = loop_engine.lock().await;
                    if !eng.should_decode() {
                        continue;
                    }
                    eng.snapshot_decode_window()
                };

                let decode_started = Instant::now();
                let dec = loop_decoder.clone();
                let decode_res = tokio::task::spawn_blocking(move || dec(window_samples)).await;
                let decode_ms = decode_started.elapsed().as_millis() as u64;
                last_decode_finished = Some(Instant::now());

                if *cancel_rx.borrow() {
                    break;
                }

                match decode_res {
                    Ok(Ok(words)) => {
                        let partial_event = {
                            let mut eng = loop_engine.lock().await;
                            eng.apply_decode_result(
                                window_origin_secs,
                                snapshot_total_samples,
                                words,
                                decode_ms,
                                false,
                            )
                        };
                        if let Some(payload) = partial_event {
                            emit_partial(&loop_sink, payload);
                        }
                    }
                    Ok(Err(_err)) => {
                        // Record decode duration for back-off and wait for next chunk.
                        let mut eng = loop_engine.lock().await;
                        eng.last_decode_ms = decode_ms;
                    }
                    Err(_join_err) => {
                        break;
                    }
                }
            }
        });

        Arc::new(Self {
            engine,
            notify,
            cancel_tx,
            worker_handle: TokioMutex::new(Some(handle)),
            decoder,
            event_sink,
            started_at: Instant::now(),
        })
    }

    pub async fn push_samples(&self, samples: &[f32]) -> Result<(), String> {
        {
            let mut eng = self.engine.lock().await;
            eng.push_samples(samples)?;
        }
        self.notify.notify_one();
        Ok(())
    }

    pub async fn finish(&self) -> Result<VoiceTranscriptionResult, String> {
        let _ = self.cancel_tx.send(true);
        self.notify.notify_one();

        let handle = {
            let mut guard = self.worker_handle.lock().await;
            guard.take()
        };
        if let Some(h) = handle {
            let _ = h.await;
        }

        let needs_final = {
            let eng = self.engine.lock().await;
            eng.needs_final_decode()
        };

        let text = if needs_final {
            let (window_samples, window_origin_secs, snapshot_total_samples) = {
                let eng = self.engine.lock().await;
                eng.snapshot_decode_window()
            };
            let decode_started = Instant::now();
            let dec = self.decoder.clone();
            let words = tokio::task::spawn_blocking(move || dec(window_samples))
                .await
                .map_err(|e| format!("Voice stream final decode panicked: {}", e))??;
            let decode_ms = decode_started.elapsed().as_millis() as u64;

            let (partial_event, final_text) = {
                let mut eng = self.engine.lock().await;
                let ev = eng.apply_decode_result(
                    window_origin_secs,
                    snapshot_total_samples,
                    words,
                    decode_ms,
                    true,
                );
                (ev, eng.final_text())
            };
            if let Some(payload) = partial_event {
                emit_partial(&self.event_sink, payload);
            }
            final_text
        } else {
            let mut eng = self.engine.lock().await;
            eng.finalize_without_decode()
        };

        Ok(VoiceTranscriptionResult {
            text,
            duration_ms: self.started_at.elapsed().as_millis() as u64,
        })
    }

    pub async fn cancel(&self) {
        let _ = self.cancel_tx.send(true);
        self.notify.notify_one();
        let handle = {
            let mut guard = self.worker_handle.lock().await;
            guard.take()
        };
        if let Some(h) = handle {
            h.abort();
        }
    }
}

#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
struct LoadedVoiceModel {
    model: Option<ParakeetModel>,
    last_used: Instant,
}

#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
struct LoadedVoiceModel {
    last_used: Instant,
}

impl LoadedVoiceModel {
    #[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
    fn new(model: ParakeetModel) -> Self {
        Self {
            model: Some(model),
            last_used: Instant::now(),
        }
    }

    #[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
    fn model_mut(&mut self) -> Result<&mut ParakeetModel, String> {
        self.model
            .as_mut()
            .ok_or_else(|| "Voice model is not loaded".to_string())
    }

    #[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
    fn touch(&mut self) {
        self.last_used = Instant::now();
    }
}

async fn evict_idle_model_slot(
    loaded_model: &TokioMutex<Option<LoadedVoiceModel>>,
    timeout: Duration,
    now: Instant,
) -> bool {
    let mut guard = loaded_model.lock().await;
    let stale = guard.as_ref().is_some_and(|loaded| {
        now.saturating_duration_since(loaded.last_used) >= timeout
    });
    if !stale {
        return false;
    }
    let removed = guard.take();
    drop(guard);
    drop(removed);
    true
}

#[derive(Default)]
struct VoiceDownloadState {
    downloading: bool,
    downloaded_bytes: u64,
    total_bytes: u64,
    current_file: Option<String>,
    error: Option<String>,
    cancel_tx: Option<watch::Sender<bool>>,
}

pub struct VoiceManager {
    models_root: PathBuf,
    base_url: String,
    loaded_model: Arc<TokioMutex<Option<LoadedVoiceModel>>>,
    download_state: Arc<TokioMutex<VoiceDownloadState>>,
    download_lock: Arc<TokioMutex<()>>,
    active_streams: Arc<TokioMutex<HashMap<String, Arc<LiveTranscriptSession>>>>,
    idle_unload_timeout: Duration,
    idle_reaper_interval: Duration,
    idle_reaper_handle: StdMutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for VoiceManager {
    fn drop(&mut self) {
        if let Ok(mut handle) = self.idle_reaper_handle.lock() {
            if let Some(handle) = handle.take() {
                handle.abort();
            }
        }
    }
}

impl Default for VoiceManager {
    fn default() -> Self {
        let base = std::env::temp_dir().join("helix-acp");
        Self::new(base)
    }
}

impl VoiceManager {
    pub fn new(data_dir: PathBuf) -> Self {
        Self::with_base_url(data_dir, VOICE_MODEL_DEFAULT_BASE_URL.to_string())
    }

    pub fn with_base_url(data_dir: PathBuf, base_url: String) -> Self {
        Self {
            models_root: data_dir.join("voice").join("models"),
            base_url: base_url.trim_end_matches('/').to_string(),
            loaded_model: Arc::new(TokioMutex::new(None)),
            download_state: Arc::new(TokioMutex::new(VoiceDownloadState::default())),
            download_lock: Arc::new(TokioMutex::new(())),
            active_streams: Arc::new(TokioMutex::new(HashMap::new())),
            idle_unload_timeout: MODEL_IDLE_UNLOAD_TIMEOUT,
            idle_reaper_interval: MODEL_IDLE_REAPER_INTERVAL,
            idle_reaper_handle: StdMutex::new(None),
        }
    }

    pub fn with_idle_unload_timeout(mut self, timeout: Duration) -> Self {
        self.idle_unload_timeout = timeout.max(Duration::from_millis(1));
        self
    }

    pub fn with_idle_reaper_interval(mut self, interval: Duration) -> Self {
        self.idle_reaper_interval = interval.max(Duration::from_millis(1));
        self
    }

    pub fn model_dir(&self) -> PathBuf {
        self.models_root.join(VOICE_MODEL_ID)
    }

    fn inspect_installed(&self) -> (bool, u64) {
        let dir = self.model_dir();
        let mut all_present = true;
        let mut total_size = 0u64;
        for spec in VOICE_MODEL_FILES {
            let path = dir.join(spec.filename);
            match std::fs::metadata(&path) {
                Ok(meta) if meta.is_file() && meta.len() > 0 => {
                    total_size = total_size.saturating_add(meta.len());
                }
                _ => {
                    all_present = false;
                }
            }
        }
        (all_present, total_size)
    }

    pub async fn get_status(&self) -> VoiceModelStatus {
        let (installed, size_on_disk_bytes) = self.inspect_installed();
        let loaded = self.loaded_model.lock().await.is_some();
        let dl = self.download_state.lock().await;
        let total_bytes = if dl.total_bytes > 0 {
            dl.total_bytes
        } else if installed {
            size_on_disk_bytes
        } else {
            approx_total_model_bytes()
        };
        let downloaded_bytes = if dl.downloading {
            dl.downloaded_bytes
        } else if installed {
            size_on_disk_bytes
        } else {
            0
        };
        VoiceModelStatus {
            model_id: VOICE_MODEL_ID.to_string(),
            model_name: VOICE_MODEL_NAME.to_string(),
            installed,
            loaded,
            downloading: dl.downloading,
            downloaded_bytes,
            total_bytes,
            size_on_disk_bytes,
            model_dir: self.model_dir().to_string_lossy().to_string(),
            current_file: dl.current_file.clone(),
            error: dl.error.clone(),
        }
    }

    pub async fn cancel_download(&self) -> VoiceModelStatus {
        {
            let dl = self.download_state.lock().await;
            if let Some(tx) = &dl.cancel_tx {
                let _ = tx.send(true);
            }
        }
        self.get_status().await
    }

    pub async fn unload_model(&self) {
        let mut guard = self.loaded_model.lock().await;
        let removed = guard.take();
        drop(guard);
        drop(removed);
    }

    pub async fn evict_idle_model(&self) {
        let _ = self.evict_idle_model_at(Instant::now()).await;
    }

    /// Evicts the cached model if it has been idle for at least
    /// `idle_unload_timeout` at `now`. Returns `true` if a model was unloaded.
    pub async fn evict_idle_model_at(&self, now: Instant) -> bool {
        evict_idle_model_slot(&self.loaded_model, self.idle_unload_timeout, now).await
    }

    /// Test seam: marks a synthetic model as loaded at `last_used` so idle
    /// eviction can be tested without the ~636 MB ONNX weights on disk.
    /// Never call from production code.
    #[doc(hidden)]
    pub async fn debug_set_model_loaded_at(&self, last_used: Instant) {
        {
            let mut guard = self.loaded_model.lock().await;
            #[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
            {
                *guard = Some(LoadedVoiceModel {
                    model: None,
                    last_used,
                });
            }
            #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
            {
                *guard = Some(LoadedVoiceModel { last_used });
            }
        }
        self.ensure_idle_reaper_started();
    }

    fn ensure_idle_reaper_started(&self) {
        let mut handle_guard = match self.idle_reaper_handle.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if handle_guard.is_some() {
            return;
        }
        let weak = Arc::downgrade(&self.loaded_model);
        let timeout = self.idle_unload_timeout;
        let interval = self.idle_reaper_interval.max(Duration::from_millis(1));
        let handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let Some(loaded_model) = weak.upgrade() else {
                    break;
                };
                evict_idle_model_slot(&loaded_model, timeout, Instant::now()).await;
            }
        });
        *handle_guard = Some(handle);
    }

    fn selected_voice_model_id_from_config(&self) -> Option<String> {
        let voice_root = self.models_root.parent()?;
        let raw = std::fs::read_to_string(voice_root.join("config.json")).ok()?;
        let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
        value
            .get("selectedModelId")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
    }

    pub async fn delete_model(&self) -> Result<VoiceModelStatus, String> {
        // Cancel any active streams and downloads first.
        let streams: Vec<Arc<LiveTranscriptSession>> = {
            let mut guard = self.active_streams.lock().await;
            guard.drain().map(|(_, s)| s).collect()
        };
        for stream in streams {
            stream.cancel().await;
        }
        let _ = self.cancel_download().await;
        let _dl_guard = self.download_lock.lock().await;
        self.unload_model().await;

        let dir = self.model_dir();
        if dir.exists() {
            tokio::fs::remove_dir_all(&dir)
                .await
                .map_err(|e| format!("Failed to delete voice model directory: {}", e))?;
        }
        {
            let mut dl = self.download_state.lock().await;
            dl.downloading = false;
            dl.downloaded_bytes = 0;
            dl.total_bytes = approx_total_model_bytes();
            dl.current_file = None;
            dl.error = None;
            dl.cancel_tx = None;
        }
        Ok(self.get_status().await)
    }

    pub async fn download_model(
        &self,
        event_sink: Arc<dyn EventSink>,
    ) -> Result<VoiceModelStatus, String> {
        let _dl_guard = self.download_lock.lock().await;

        let (already_installed, existing_size) = self.inspect_installed();
        if already_installed {
            emit_progress(
                &event_sink,
                VoiceDownloadProgressEvent {
                    model_id: VOICE_MODEL_ID.to_string(),
                    status: "ready".to_string(),
                    downloaded_bytes: existing_size,
                    total_bytes: existing_size,
                    percent: 100,
                    current_file: None,
                    error: None,
                },
            );
            return Ok(self.get_status().await);
        }

        let dir = self.model_dir();
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|e| format!("Failed to create voice model directory: {}", e))?;

        cleanup_part_files(&dir).await;

        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let approx_total = approx_total_model_bytes();
        {
            let mut dl = self.download_state.lock().await;
            dl.downloading = true;
            dl.downloaded_bytes = 0;
            dl.total_bytes = approx_total;
            dl.current_file = None;
            dl.error = None;
            dl.cancel_tx = Some(cancel_tx);
        }

        let client = reqwest::Client::builder()
            .user_agent("helix-acp-voice/1.0")
            .build()
            .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

        let mut completed_bytes: u64 = 0;
        let mut total_bytes: u64 = approx_total;

        // Account for any files already present from a previous interrupted run.
        for spec in VOICE_MODEL_FILES {
            let path = dir.join(spec.filename);
            if let Ok(meta) = std::fs::metadata(&path) {
                if meta.is_file() && meta.len() > 0 {
                    completed_bytes = completed_bytes.saturating_add(meta.len());
                }
            }
        }

        emit_progress(
            &event_sink,
            VoiceDownloadProgressEvent {
                model_id: VOICE_MODEL_ID.to_string(),
                status: "downloading".to_string(),
                downloaded_bytes: completed_bytes,
                total_bytes,
                percent: compute_percent(completed_bytes, total_bytes, false),
                current_file: None,
                error: None,
            },
        );

        let result: Result<(), DownloadFailure> = async {
            for spec in VOICE_MODEL_FILES {
                if *cancel_rx.borrow() {
                    return Err(DownloadFailure::Cancelled);
                }
                let final_path = dir.join(spec.filename);
                if let Ok(meta) = std::fs::metadata(&final_path) {
                    if meta.is_file() && meta.len() > 0 {
                        continue;
                    }
                }

                let url = format!("{}/{}", self.base_url, spec.filename);
                {
                    let mut dl = self.download_state.lock().await;
                    dl.current_file = Some(spec.filename.to_string());
                }

                let resp = client
                    .get(&url)
                    .send()
                    .await
                    .map_err(|e| DownloadFailure::Error(format!("Failed to download {}: {}", spec.filename, e)))?;

                if !resp.status().is_success() {
                    return Err(DownloadFailure::Error(format!(
                        "Failed to download {}: HTTP {}",
                        spec.filename,
                        resp.status()
                    )));
                }

                if let Some(content_len) = resp.content_length() {
                    if content_len > 0 {
                        total_bytes = total_bytes
                            .saturating_sub(spec.approx_bytes)
                            .saturating_add(content_len);
                        let mut dl = self.download_state.lock().await;
                        dl.total_bytes = total_bytes;
                    }
                }

                let part_path = dir.join(format!("{}.part", spec.filename));
                let mut file = tokio::fs::File::create(&part_path)
                    .await
                    .map_err(|e| DownloadFailure::Error(format!("Failed to create {}: {}", part_path.display(), e)))?;

                let mut stream = resp.bytes_stream();
                let mut file_downloaded: u64 = 0;
                let mut last_emit = Instant::now();

                loop {
                    tokio::select! {
                        biased;
                        _ = cancel_rx.changed() => {
                            if *cancel_rx.borrow() {
                                drop(file);
                                let _ = tokio::fs::remove_file(&part_path).await;
                                return Err(DownloadFailure::Cancelled);
                            }
                        }
                        chunk = stream.next() => {
                            match chunk {
                                Some(Ok(bytes)) => {
                                    file.write_all(&bytes).await.map_err(|e| {
                                        DownloadFailure::Error(format!("Failed writing {}: {}", spec.filename, e))
                                    })?;
                                    file_downloaded = file_downloaded.saturating_add(bytes.len() as u64);
                                    let current_total = completed_bytes.saturating_add(file_downloaded);
                                    if last_emit.elapsed() >= Duration::from_millis(120) {
                                        last_emit = Instant::now();
                                        {
                                            let mut dl = self.download_state.lock().await;
                                            dl.downloaded_bytes = current_total;
                                            dl.total_bytes = total_bytes.max(current_total);
                                        }
                                        emit_progress(
                                            &event_sink,
                                            VoiceDownloadProgressEvent {
                                                model_id: VOICE_MODEL_ID.to_string(),
                                                status: "downloading".to_string(),
                                                downloaded_bytes: current_total,
                                                total_bytes: total_bytes.max(current_total),
                                                percent: compute_percent(current_total, total_bytes.max(current_total), false),
                                                current_file: Some(spec.filename.to_string()),
                                                error: None,
                                            },
                                        );
                                    }
                                }
                                Some(Err(e)) => {
                                    drop(file);
                                    let _ = tokio::fs::remove_file(&part_path).await;
                                    return Err(DownloadFailure::Error(format!("Network error downloading {}: {}", spec.filename, e)));
                                }
                                None => break,
                            }
                        }
                    }
                }

                file.flush()
                    .await
                    .map_err(|e| DownloadFailure::Error(format!("Failed flushing {}: {}", spec.filename, e)))?;
                drop(file);

                if file_downloaded == 0 {
                    let _ = tokio::fs::remove_file(&part_path).await;
                    return Err(DownloadFailure::Error(format!(
                        "Downloaded {} was empty",
                        spec.filename
                    )));
                }

                tokio::fs::rename(&part_path, &final_path)
                    .await
                    .map_err(|e| DownloadFailure::Error(format!("Failed finalizing {}: {}", spec.filename, e)))?;

                completed_bytes = completed_bytes.saturating_add(file_downloaded);
                {
                    let mut dl = self.download_state.lock().await;
                    dl.downloaded_bytes = completed_bytes;
                    dl.total_bytes = total_bytes.max(completed_bytes);
                }
                emit_progress(
                    &event_sink,
                    VoiceDownloadProgressEvent {
                        model_id: VOICE_MODEL_ID.to_string(),
                        status: "downloading".to_string(),
                        downloaded_bytes: completed_bytes,
                        total_bytes: total_bytes.max(completed_bytes),
                        percent: compute_percent(completed_bytes, total_bytes.max(completed_bytes), false),
                        current_file: Some(spec.filename.to_string()),
                        error: None,
                    },
                );
            }
            Ok(())
        }
        .await;

        match result {
            Ok(()) => {
                let (_, disk_size) = self.inspect_installed();
                {
                    let mut dl = self.download_state.lock().await;
                    dl.downloading = false;
                    dl.downloaded_bytes = disk_size;
                    dl.total_bytes = disk_size;
                    dl.current_file = None;
                    dl.error = None;
                    dl.cancel_tx = None;
                }
                emit_progress(
                    &event_sink,
                    VoiceDownloadProgressEvent {
                        model_id: VOICE_MODEL_ID.to_string(),
                        status: "ready".to_string(),
                        downloaded_bytes: disk_size,
                        total_bytes: disk_size,
                        percent: 100,
                        current_file: None,
                        error: None,
                    },
                );
                Ok(self.get_status().await)
            }
            Err(DownloadFailure::Cancelled) => {
                cleanup_part_files(&dir).await;
                {
                    let mut dl = self.download_state.lock().await;
                    dl.downloading = false;
                    dl.current_file = None;
                    dl.error = None;
                    dl.cancel_tx = None;
                }
                emit_progress(
                    &event_sink,
                    VoiceDownloadProgressEvent {
                        model_id: VOICE_MODEL_ID.to_string(),
                        status: "cancelled".to_string(),
                        downloaded_bytes: completed_bytes,
                        total_bytes,
                        percent: compute_percent(completed_bytes, total_bytes, false),
                        current_file: None,
                        error: None,
                    },
                );
                Err("Voice model download cancelled".to_string())
            }
            Err(DownloadFailure::Error(msg)) => {
                cleanup_part_files(&dir).await;
                {
                    let mut dl = self.download_state.lock().await;
                    dl.downloading = false;
                    dl.current_file = None;
                    dl.error = Some(msg.clone());
                    dl.cancel_tx = None;
                }
                emit_progress(
                    &event_sink,
                    VoiceDownloadProgressEvent {
                        model_id: VOICE_MODEL_ID.to_string(),
                        status: "error".to_string(),
                        downloaded_bytes: completed_bytes,
                        total_bytes,
                        percent: compute_percent(completed_bytes, total_bytes, false),
                        current_file: None,
                        error: Some(msg.clone()),
                    },
                );
                Err(msg)
            }
        }
    }

    /// Pre-warm the local Parakeet model into memory ONLY if already installed on disk
    /// and still selected by the persisted voice config. Never downloads the model and
    /// never touches the microphone. The background idle reaper unloads it after
    /// `MODEL_IDLE_UNLOAD_TIMEOUT` of voice inactivity.
    pub async fn prewarm(&self) -> Result<VoiceModelStatus, String> {
        if !is_voice_transcription_supported() {
            return Ok(self.get_status().await);
        }

        let (installed, _) = self.inspect_installed();
        if !installed {
            return Ok(self.get_status().await);
        }

        if let Some(selected) = self.selected_voice_model_id_from_config() {
            if selected != VOICE_MODEL_ID {
                return Ok(self.get_status().await);
            }
        }

        #[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
        {
            // Fast path: if already loaded, just refresh `last_used`.
            {
                let mut guard = self.loaded_model.lock().await;
                if let Some(entry) = guard.as_mut() {
                    entry.touch();
                    drop(guard);
                    self.ensure_idle_reaper_started();
                    return Ok(self.get_status().await);
                }
            }

            let model_dir = self.model_dir();
            let loaded_arc = self.loaded_model.clone();
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                let mut guard = loaded_arc.blocking_lock();
                if let Some(entry) = guard.as_mut() {
                    entry.touch();
                    return Ok(());
                }
                let model = load_parakeet_model(&model_dir)?;
                *guard = Some(LoadedVoiceModel::new(model));
                Ok(())
            })
            .await
            .map_err(|e| format!("Voice prewarm task panicked: {}", e))??;
            self.ensure_idle_reaper_started();
        }

        Ok(self.get_status().await)
    }

    pub async fn start_stream(
        &self,
        session_id: String,
        sample_rate: u32,
        event_sink: Arc<dyn EventSink>,
    ) -> Result<VoiceStreamStartResult, String> {
        if sample_rate != VOICE_SAMPLE_RATE_HZ {
            return Err(format!(
                "Unsupported audio sample rate {} Hz (expected {} Hz)",
                sample_rate, VOICE_SAMPLE_RATE_HZ
            ));
        }

        let (installed, _) = self.inspect_installed();
        if !installed {
            return Err("Voice model is not downloaded yet".to_string());
        }

        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        {
            let _ = (session_id, event_sink);
            Err(
                "Local voice dictation (ONNX Runtime) is not supported on Intel macOS (x86_64)."
                    .to_string(),
            )
        }

        #[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
        {
            {
                let mut guard = self.loaded_model.lock().await;
                if let Some(entry) = guard.as_mut() {
                    entry.touch();
                }
            }
            self.ensure_idle_reaper_started();

            let loaded_arc = self.loaded_model.clone();
            let model_dir = self.model_dir();
            let decoder: WordDecoderFn = Arc::new(move |samples: Vec<f32>| {
                let mut guard = loaded_arc.blocking_lock();
                if guard.is_none() {
                    let model = load_parakeet_model(&model_dir)?;
                    *guard = Some(LoadedVoiceModel::new(model));
                }
                let entry = guard.as_mut().expect("model just loaded");
                let params = ParakeetParams {
                    language: None,
                    timestamp_granularity: Some(TimestampGranularity::Word),
                };
                let result = entry
                    .model_mut()?
                    .transcribe_with(&samples, &params)
                    .map_err(|e| format!("Voice transcription failed: {}", e))?;
                entry.touch();
                Ok(extract_timed_words(&result, samples.len(), VOICE_SAMPLE_RATE_HZ))
            });

            self.start_stream_with_decoder(
                session_id,
                LiveTranscriptConfig::default(),
                decoder,
                event_sink,
            )
            .await
        }
    }

    /// Start a live transcript stream with a custom word decoder (primarily for deterministic testing).
    pub async fn start_stream_with_decoder(
        &self,
        session_id: String,
        config: LiveTranscriptConfig,
        decoder: WordDecoderFn,
        event_sink: Arc<dyn EventSink>,
    ) -> Result<VoiceStreamStartResult, String> {
        let stream_id = uuid::Uuid::new_v4().to_string();
        let session = LiveTranscriptSession::spawn(
            session_id,
            stream_id.clone(),
            config,
            decoder,
            event_sink,
        );
        self.active_streams
            .lock()
            .await
            .insert(stream_id.clone(), session);
        Ok(VoiceStreamStartResult { stream_id })
    }

    pub async fn push_stream_chunk_base64(
        &self,
        stream_id: &str,
        audio_base64: &str,
    ) -> Result<(), String> {
        let trimmed = audio_base64.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let pcm_bytes = base64::engine::general_purpose::STANDARD
            .decode(trimmed)
            .map_err(|e| format!("Invalid base64 audio payload: {}", e))?;
        self.push_stream_chunk_pcm16(stream_id, &pcm_bytes).await
    }

    pub async fn push_stream_chunk_pcm16(
        &self,
        stream_id: &str,
        pcm16_bytes: &[u8],
    ) -> Result<(), String> {
        if pcm16_bytes.is_empty() {
            return Ok(());
        }
        let samples = pcm16_le_to_f32(pcm16_bytes)?;
        let session = {
            let guard = self.active_streams.lock().await;
            guard.get(stream_id).cloned()
        }
        .ok_or_else(|| format!("Voice stream '{}' not found", stream_id))?;

        session.push_samples(&samples).await
    }

    pub async fn finish_stream(&self, stream_id: &str) -> Result<VoiceTranscriptionResult, String> {
        let session = {
            let mut guard = self.active_streams.lock().await;
            guard.remove(stream_id)
        }
        .ok_or_else(|| format!("Voice stream '{}' not found", stream_id))?;

        session.finish().await
    }

    pub async fn cancel_stream(&self, stream_id: &str) -> Result<(), String> {
        let session = {
            let mut guard = self.active_streams.lock().await;
            guard.remove(stream_id)
        };
        if let Some(session) = session {
            session.cancel().await;
        }
        Ok(())
    }

    pub async fn active_stream_count(&self) -> usize {
        self.active_streams.lock().await.len()
    }

    pub async fn transcribe_base64_pcm16(
        &self,
        audio_base64: &str,
        sample_rate: u32,
    ) -> Result<VoiceTranscriptionResult, String> {
        let pcm_bytes = base64::engine::general_purpose::STANDARD
            .decode(audio_base64.trim())
            .map_err(|e| format!("Invalid base64 audio payload: {}", e))?;
        self.transcribe_pcm16(&pcm_bytes, sample_rate).await
    }

    pub async fn transcribe_pcm16(
        &self,
        pcm16_bytes: &[u8],
        sample_rate: u32,
    ) -> Result<VoiceTranscriptionResult, String> {
        if sample_rate != VOICE_SAMPLE_RATE_HZ {
            return Err(format!(
                "Unsupported audio sample rate {} Hz (expected {} Hz)",
                sample_rate, VOICE_SAMPLE_RATE_HZ
            ));
        }

        let samples = pcm16_le_to_f32(pcm16_bytes)?;
        let (installed, _) = self.inspect_installed();
        if !installed {
            return Err("Voice model is not downloaded yet".to_string());
        }

        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        {
            let _ = samples;
            Err(
                "Local voice dictation (ONNX Runtime) is not supported on Intel macOS (x86_64)."
                    .to_string(),
            )
        }

        #[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
        {
            self.ensure_idle_reaper_started();
            let model_dir = self.model_dir();
            let loaded_arc = self.loaded_model.clone();
            let started = Instant::now();

            let text = tokio::task::spawn_blocking(move || -> Result<String, String> {
                let mut guard = loaded_arc.blocking_lock();
                if guard.is_none() {
                    let model = load_parakeet_model(&model_dir)?;
                    *guard = Some(LoadedVoiceModel::new(model));
                }

                let entry = guard.as_mut().expect("model just loaded");
                let params = ParakeetParams::default();
                let result = entry
                    .model_mut()?
                    .transcribe_with(&samples, &params)
                    .map_err(|e| format!("Voice transcription failed: {}", e))?;
                entry.touch();
                Ok(result.text.trim().to_string())
            })
            .await
            .map_err(|e| format!("Voice transcription task panicked: {}", e))??;

            Ok(VoiceTranscriptionResult {
                text,
                duration_ms: started.elapsed().as_millis() as u64,
            })
        }
    }
}

enum DownloadFailure {
    Cancelled,
    Error(String),
}

pub fn pcm16_le_to_f32(bytes: &[u8]) -> Result<Vec<f32>, String> {
    if bytes.is_empty() {
        return Err("Audio recording is empty".to_string());
    }
    if bytes.len() % 2 != 0 {
        return Err("Audio PCM16 payload must have an even byte length".to_string());
    }
    if bytes.len() > VOICE_MAX_PCM16_BYTES {
        return Err("Audio recording exceeds the 5 minute maximum length".to_string());
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        let sample = i16::from_le_bytes([chunk[0], chunk[1]]);
        out.push(sample as f32 / 32768.0);
    }
    Ok(out)
}

fn compute_percent(downloaded: u64, total: u64, done: bool) -> u8 {
    if done {
        return 100;
    }
    if total == 0 {
        return 0;
    }
    let raw = ((downloaded.saturating_mul(100)) / total) as u8;
    raw.min(99)
}

fn emit_progress(sink: &Arc<dyn EventSink>, payload: VoiceDownloadProgressEvent) {
    sink.emit("voice-model-progress", json!(payload));
}

fn emit_partial(sink: &Arc<dyn EventSink>, payload: VoiceTranscriptPartialEvent) {
    sink.emit("voice-transcript-partial", json!(payload));
}

#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
fn load_parakeet_model(model_dir: &Path) -> Result<ParakeetModel, String> {
    // Use ONNX Runtime's standard CPU EP on Windows/Linux (CoreML on Apple Silicon macOS).
    // XNNPACK EP introduces numerical drift in Parakeet TDT INT8's duration head, causing
    // severe token-repetition loops ("it it it it...").
    ParakeetModel::load(model_dir, &Quantization::Int8)
        .map_err(|e| format!("Failed to load Parakeet voice model: {}", e))
}

#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
fn extract_timed_words(
    result: &transcribe_rs::TranscriptionResult,
    sample_count: usize,
    sample_rate: u32,
) -> Vec<TimedWord> {
    if let Some(segments) = &result.segments {
        let words: Vec<TimedWord> = segments
            .iter()
            .filter_map(|seg| {
                let text = seg.text.trim();
                if text.is_empty() {
                    return None;
                }
                Some(TimedWord {
                    text: text.to_string(),
                    start_secs: seg.start.max(0.0),
                    end_secs: seg.end.max(seg.start.max(0.0)),
                })
            })
            .collect();
        if !words.is_empty() {
            return words;
        }
    }

    // Defensive fallback if model returned text without word segments.
    let raw_words: Vec<&str> = result.text.split_whitespace().collect();
    if raw_words.is_empty() {
        return Vec::new();
    }
    let total_secs = if sample_rate > 0 {
        sample_count as f32 / sample_rate as f32
    } else {
        0.0
    };
    let step = total_secs / raw_words.len() as f32;
    raw_words
        .into_iter()
        .enumerate()
        .map(|(i, w)| TimedWord {
            text: w.to_string(),
            start_secs: i as f32 * step,
            end_secs: (i + 1) as f32 * step,
        })
        .collect()
}

async fn cleanup_part_files(dir: &Path) {
    if let Ok(mut entries) = tokio::fs::read_dir(dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path
                .extension()
                .and_then(|s| s.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("part"))
                .unwrap_or(false)
            {
                let _ = tokio::fs::remove_file(&path).await;
            }
        }
    }
}
