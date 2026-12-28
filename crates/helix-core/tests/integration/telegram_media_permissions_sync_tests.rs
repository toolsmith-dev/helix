use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use ogg::writing::{PacketWriteEndInfo, PacketWriter};
use rusty_opus::{Application, OpusEncoder};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use helix_core::attachments::{get_attachment, AttachmentStore};
use helix_core::automations::EXECUTION_MODE_PROMPT;
use helix_core::connectors::audio::{
    decode_audio_to_pcm16_16khz, decode_ogg_opus_to_pcm16_16khz, decode_wav_to_pcm16_16khz,
    resample_mono_f32, VoiceTranscribeError, VoiceTranscriber, TARGET_SAMPLE_RATE_HZ,
};
use helix_core::connectors::manager::{
    ACP_PERMISSION_REQUEST_EVENT, ACP_PERMISSION_RESOLVED_EVENT,
};
use helix_core::connectors::{
    add_allowed_sender, create_connector, get_connector_policy_for_session,
    list_message_links_for_session, normalize_permission_policy, set_session_origin,
    upsert_thread_binding, AddConnectorAllowedSenderInput, ConnectorRouter, ConnectorTestResult,
    CreateMessagingConnectorInput, InboundAttachment, InboundCallbackAction, InboundHandler,
    InboundMessage, MessagingConnector, OutboundActionButton, OutboundMessage, OutboundSendResult,
    PromptExecutionOutcome, PromptExecutor, UpsertThreadBindingInput, BINDING_KIND_SESSION,
    PERMISSION_POLICY_ALLOW_ALL, PERMISSION_POLICY_INTERACTIVE, PERMISSION_POLICY_SAFE,
    PLATFORM_TELEGRAM,
};
use helix_core::db::Db;
use helix_core::events::{EventHub, EventSink};
use helix_core::notifications::{
    create_notification, CreateNotificationInput, NOTIFICATION_KIND_COMPLETION,
    NOTIFICATION_KIND_ERROR, NOTIFICATION_KIND_NOTIFY_USER, NOTIFICATION_URGENCY_ACTION_NEEDED,
};
use helix_core::service::{
    self, is_read_only_tool, AcpSessionManager, PendingPermission, PromptAttachment,
};
use helix_core::task_queue::{create_queued_task, CreateQueuedTaskInput};
use helix_core::voice::VoiceManager;
use sqlx::sqlite::SqlitePoolOptions;

async fn setup_db() -> Db {
    let db = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .expect("in-memory sqlite");
    sqlx::migrate!("./migrations")
        .run(&db)
        .await
        .expect("run migrations");
    db
}

/// Helper that encodes a 48 kHz mono/stereo sine wave into a valid RFC 7845 OGG/Opus byte stream.
fn build_valid_ogg_opus(channels: u8, duration_ms: usize) -> Vec<u8> {
    let ch = channels as usize;
    let frame_size: usize = 960; // 20 ms at 48 kHz
    let num_frames = (duration_ms / 20).max(2);
    let mut encoder = OpusEncoder::new(48_000, ch, Application::Voip).expect("opus encoder");
    let pre_skip: u16 = 312;

    let mut out = Cursor::new(Vec::new());
    let mut writer = PacketWriter::new(&mut out);
    let serial = 0x1234_5678u32;

    // 1. OpusHead (19 bytes)
    let mut head = Vec::with_capacity(19);
    head.extend_from_slice(b"OpusHead");
    head.push(1); // version
    head.push(channels);
    head.extend_from_slice(&pre_skip.to_le_bytes());
    head.extend_from_slice(&48_000u32.to_le_bytes());
    head.extend_from_slice(&0i16.to_le_bytes()); // output gain
    head.push(0); // channel mapping family 0
    writer
        .write_packet(head, serial, PacketWriteEndInfo::EndPage, 0)
        .expect("write OpusHead");

    // 2. OpusTags
    let mut tags = Vec::new();
    tags.extend_from_slice(b"OpusTags");
    let vendor = b"helix-test";
    tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    tags.extend_from_slice(vendor);
    tags.extend_from_slice(&0u32.to_le_bytes());
    writer
        .write_packet(tags, serial, PacketWriteEndInfo::EndPage, 0)
        .expect("write OpusTags");

    // 3. Encoded Opus audio frames (440 Hz tone)
    let mut granule: u64 = 0;
    let mut packet_buf = [0u8; 1500];
    for f in 0..num_frames {
        let mut pcm = Vec::with_capacity(frame_size * ch);
        for i in 0..frame_size {
            let t = (f * frame_size + i) as f32 / 48_000.0;
            let sample = (2.0 * std::f32::consts::PI * 440.0 * t).sin() * 0.4;
            for _ in 0..ch {
                pcm.push(sample);
            }
        }
        let encoded_len = encoder
            .encode(&pcm, frame_size, &mut packet_buf)
            .expect("encode opus frame");
        granule += frame_size as u64;
        let end_info = if f + 1 == num_frames {
            PacketWriteEndInfo::EndStream
        } else {
            PacketWriteEndInfo::NormalPacket
        };
        writer
            .write_packet(packet_buf[..encoded_len].to_vec(), serial, end_info, granule)
            .expect("write opus audio packet");
    }

    out.into_inner()
}

/// Helper that builds a valid PCM16 WAV file at any sample rate.
fn build_valid_wav(sample_rate: u32, channels: u16, num_frames: usize) -> Vec<u8> {
    let data_len = (num_frames * channels as usize * 2) as u32;
    let mut buf = Vec::with_capacity(44 + data_len as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&(36 + data_len).to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
    buf.extend_from_slice(&channels.to_le_bytes());
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    let byte_rate = sample_rate * channels as u32 * 2;
    buf.extend_from_slice(&byte_rate.to_le_bytes());
    buf.extend_from_slice(&(channels * 2).to_le_bytes());
    buf.extend_from_slice(&16u16.to_le_bytes());
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_len.to_le_bytes());
    for i in 0..num_frames {
        let t = i as f32 / sample_rate as f32;
        let s = ((2.0 * std::f32::consts::PI * 440.0 * t).sin() * 12000.0) as i16;
        for _ in 0..channels {
            buf.extend_from_slice(&s.to_le_bytes());
        }
    }
    buf
}

#[derive(Default)]
struct RecordingConnector {
    connector_id: String,
    sent: Mutex<Vec<OutboundMessage>>,
    edited: Mutex<Vec<(String, String, String, Option<Vec<Vec<OutboundActionButton>>>)>>,
    callbacks: Mutex<Vec<(String, Option<String>)>>,
    files: Mutex<HashMap<String, (String, Vec<u8>)>>,
    next_msg_id: Mutex<i64>,
}

impl RecordingConnector {
    fn new(connector_id: &str) -> Self {
        Self {
            connector_id: connector_id.to_string(),
            next_msg_id: Mutex::new(100),
            ..Default::default()
        }
    }

    fn add_file(&self, file_id: &str, file_path: &str, bytes: Vec<u8>) {
        self.files
            .lock()
            .unwrap()
            .insert(file_id.to_string(), (file_path.to_string(), bytes));
    }
}

#[async_trait]
impl MessagingConnector for RecordingConnector {
    fn connector_id(&self) -> &str {
        &self.connector_id
    }

    fn platform(&self) -> &str {
        PLATFORM_TELEGRAM
    }

    async fn start(&self) -> Result<(), String> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), String> {
        Ok(())
    }

    async fn test_connection(&self) -> Result<ConnectorTestResult, String> {
        Ok(ConnectorTestResult {
            ok: true,
            platform: PLATFORM_TELEGRAM.to_string(),
            bot_id: Some("1".to_string()),
            bot_username: Some("helix_test_bot".to_string()),
            display_name: Some("Helix Test".to_string()),
            message: "Connected".to_string(),
        })
    }

    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        let mut id_guard = self.next_msg_id.lock().unwrap();
        *id_guard += 1;
        let ext_id = id_guard.to_string();
        self.sent.lock().unwrap().push(msg);
        Ok(OutboundSendResult {
            external_message_id: ext_id,
        })
    }

    async fn edit_message(
        &self,
        chat_id: &str,
        message_id: &str,
        text: &str,
        buttons: Option<Vec<Vec<OutboundActionButton>>>,
    ) -> Result<(), String> {
        self.edited.lock().unwrap().push((
            chat_id.to_string(),
            message_id.to_string(),
            text.to_string(),
            buttons,
        ));
        Ok(())
    }

    async fn answer_callback(
        &self,
        callback_id: &str,
        text: Option<&str>,
    ) -> Result<(), String> {
        self.callbacks
            .lock()
            .unwrap()
            .push((callback_id.to_string(), text.map(String::from)));
        Ok(())
    }

    async fn download_file(&self, file_id: &str) -> Result<(String, Vec<u8>), String> {
        self.files
            .lock()
            .unwrap()
            .get(file_id)
            .cloned()
            .ok_or_else(|| format!("mock file '{}' not found", file_id))
    }
}

struct RecordingPromptExecutor {
    calls: Mutex<Vec<(String, String, Option<Vec<PromptAttachment>>)>>,
    reply_text: String,
}

impl RecordingPromptExecutor {
    fn new(reply_text: &str) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            reply_text: reply_text.to_string(),
        }
    }
}

#[async_trait]
impl PromptExecutor for RecordingPromptExecutor {
    async fn execute_prompt(
        &self,
        _db: &Db,
        _acp_manager: &Arc<AcpSessionManager>,
        _sink: Option<Arc<dyn EventSink>>,
        session_id: &str,
        prompt: &str,
        attachments: Option<Vec<PromptAttachment>>,
        _milestone_tx: mpsc::UnboundedSender<String>,
    ) -> Result<PromptExecutionOutcome, String> {
        self.calls
            .lock()
            .unwrap()
            .push((session_id.to_string(), prompt.to_string(), attachments));
        Ok(PromptExecutionOutcome {
            response_text: self.reply_text.clone(),
            message_id: None,
        })
    }
}

struct MockVoiceTranscriber {
    result: Result<String, VoiceTranscribeError>,
    received_sample_rates: Mutex<Vec<u32>>,
    received_byte_lens: Mutex<Vec<usize>>,
}

impl MockVoiceTranscriber {
    fn ok(text: &str) -> Self {
        Self {
            result: Ok(text.to_string()),
            received_sample_rates: Mutex::new(Vec::new()),
            received_byte_lens: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl VoiceTranscriber for MockVoiceTranscriber {
    async fn transcribe_pcm16(
        &self,
        pcm16_bytes: &[u8],
        sample_rate: u32,
    ) -> Result<String, VoiceTranscribeError> {
        self.received_sample_rates.lock().unwrap().push(sample_rate);
        self.received_byte_lens
            .lock()
            .unwrap()
            .push(pcm16_bytes.len());
        self.result.clone()
    }
}

struct CollectingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl CollectingSink {
    fn new() -> Self {
        Self {
            events: Mutex::new(Vec::new()),
        }
    }
}

impl EventSink for CollectingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

#[test]
fn in_process_ogg_opus_and_wav_decoders_produce_16khz_mono_pcm16() {
    let mono_ogg = build_valid_ogg_opus(1, 160);
    let pcm_mono = decode_ogg_opus_to_pcm16_16khz(&mono_ogg).expect("decode mono ogg/opus");
    assert!(!pcm_mono.is_empty());
    assert_eq!(pcm_mono.len() % 2, 0);
    // 160ms at 48kHz = 7680 samples - 312 pre_skip = 7368 samples -> /3 = 2456 samples -> 4912 bytes
    assert!(
        pcm_mono.len() >= 4000 && pcm_mono.len() <= 5500,
        "unexpected decoded PCM16 byte len: {}",
        pcm_mono.len()
    );
    // Ensure non-silent audio energy survived decoding
    let peak = pcm_mono
        .chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]).unsigned_abs())
        .max()
        .unwrap_or(0);
    assert!(peak > 500, "decoded Opus tone should be non-silent (peak={})", peak);

    // Stereo OGG/Opus downmixes cleanly to mono 16kHz
    let stereo_ogg = build_valid_ogg_opus(2, 120);
    let pcm_stereo = decode_ogg_opus_to_pcm16_16khz(&stereo_ogg).expect("decode stereo ogg/opus");
    assert!(!pcm_stereo.is_empty());
    assert_eq!(pcm_stereo.len() % 2, 0);

    // WAV 44.1kHz stereo -> 16kHz mono PCM16
    let wav = build_valid_wav(44_100, 2, 4410); // 100 ms
    let pcm_wav = decode_wav_to_pcm16_16khz(&wav).expect("decode wav");
    assert_eq!(pcm_wav.len() % 2, 0);
    let wav_samples = pcm_wav.len() / 2;
    assert!(
        (1550..=1650).contains(&wav_samples),
        "expected ~1600 samples for 100ms @ 16kHz, got {}",
        wav_samples
    );

    // General resampler sanity check
    let resampled = resample_mono_f32(&[0.0, 0.5, 1.0, 0.5, 0.0, -0.5], 48_000, 16_000);
    assert_eq!(resampled.len(), 2);

    // Malformed OGG returns error
    assert!(decode_ogg_opus_to_pcm16_16khz(b"not an ogg file").is_err());
}

#[tokio::test]
async fn voice_message_transcribes_echoes_and_handles_missing_parakeet() {
    let db = setup_db().await;
    let tmp_dir = std::env::temp_dir().join(format!("helix-t3-voice-{}", uuid::Uuid::new_v4()));
    let mut acp_raw = AcpSessionManager::default();
    acp_raw.voice_manager = Arc::new(VoiceManager::new(tmp_dir.clone()));
    acp_raw.attachment_store = Arc::new(AttachmentStore::from_data_dir(&tmp_dir));
    let acp = Arc::new(acp_raw);

    let conn_rec = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Voice Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .expect("create connector");

    add_allowed_sender(
        &db,
        &conn_rec.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "777".to_string(),
            platform_username: Some("voiceuser".to_string()),
            display_name: Some("Voice User".to_string()),
            role: "user".to_string(),
        },
    )
    .await
    .expect("add sender");

    let ogg_bytes = build_valid_ogg_opus(1, 140);
    let rec_conn = Arc::new(RecordingConnector::new(&conn_rec.id));
    rec_conn.add_file("voice-file-1", "voice/file_1.oga", ogg_bytes.clone());

    // 1. With mock transcriber: decodes OGG/Opus -> 16kHz PCM16 -> echoes 🎙️ "..." -> dispatches prompt!
    let mock_exec = Arc::new(RecordingPromptExecutor::new("Voice command executed."));
    let mock_stt = Arc::new(MockVoiceTranscriber::ok("deploy staging now"));
    let router = ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
        .with_executor(mock_exec.clone())
        .with_voice_transcriber(mock_stt.clone())
        .with_timings(50, 50);

    let voice_msg = InboundMessage {
        connector_id: conn_rec.id.clone(),
        platform: PLATFORM_TELEGRAM.to_string(),
        external_chat_id: "777".to_string(),
        external_thread_id: None,
        external_message_id: "501".to_string(),
        sender_id: "777".to_string(),
        sender_username: Some("voiceuser".to_string()),
        sender_display_name: Some("Voice User".to_string()),
        text: String::new(),
        reply_to_message_id: None,
        attachments: vec![InboundAttachment {
            kind: "voice".to_string(),
            file_id: "voice-file-1".to_string(),
            file_name: Some("voice.ogg".to_string()),
            mime_type: Some("audio/ogg".to_string()),
            file_size: Some(ogg_bytes.len() as u64),
            duration_secs: Some(1),
        }],
        received_at: Utc::now(),
    };

    router
        .handle_message(rec_conn.clone(), voice_msg.clone())
        .await
        .expect("handle voice message");

    assert_eq!(
        *mock_stt.received_sample_rates.lock().unwrap(),
        vec![TARGET_SAMPLE_RATE_HZ]
    );
    assert!(*mock_stt.received_byte_lens.lock().unwrap().first().unwrap() > 0);

    let sent_msgs = rec_conn.sent.lock().unwrap().clone();
    assert!(
        sent_msgs
            .iter()
            .any(|m| m.text.contains("🎙️ \"deploy staging now\"")),
        "expected transcript echo in Telegram before dispatch, got: {:?}",
        sent_msgs.iter().map(|m| &m.text).collect::<Vec<_>>()
    );
    // Transcript echo must appear BEFORE the Captain response
    let echo_idx = sent_msgs
        .iter()
        .position(|m| m.text.contains("🎙️ \"deploy staging now\""))
        .unwrap();
    let reply_idx = sent_msgs
        .iter()
        .position(|m| m.text.contains("Voice command executed."))
        .unwrap();
    assert!(echo_idx < reply_idx, "transcript echo must precede Captain response");

    let exec_calls = mock_exec.calls.lock().unwrap().clone();
    assert_eq!(exec_calls.len(), 1);
    assert_eq!(exec_calls[0].1, "deploy staging now");

    // 2. With real ParakeetVoiceTranscriber when Parakeet is NOT installed:
    // replies pointing to Settings -> Voice and does NOT dispatch prompt!
    let rec_conn_missing = Arc::new(RecordingConnector::new(&conn_rec.id));
    rec_conn_missing.add_file("voice-file-1", "voice/file_1.oga", ogg_bytes);
    let exec_missing = Arc::new(RecordingPromptExecutor::new("should not run"));
    let router_missing = ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
        .with_executor(exec_missing.clone())
        .with_timings(50, 50);

    router_missing
        .handle_message(rec_conn_missing.clone(), voice_msg)
        .await
        .expect("handle missing parakeet gracefully");

    assert!(
        exec_missing.calls.lock().unwrap().is_empty(),
        "prompt must not be dispatched when Parakeet is missing"
    );
    let replies = rec_conn_missing.sent.lock().unwrap().clone();
    assert_eq!(replies.len(), 1);
    assert!(
        replies[0].text.contains("Settings") && replies[0].text.contains("Voice"),
        "expected Settings -> Voice guidance, got: {}",
        replies[0].text
    );

    // Also verify async wrapper `decode_audio_to_pcm16_16khz` works end-to-end for OGG/Opus
    let ogg2 = build_valid_ogg_opus(1, 100);
    let pcm2 = decode_audio_to_pcm16_16khz(&ogg2, Some("audio/ogg"), Some("note.ogg"))
        .await
        .expect("async decode ogg");
    assert!(!pcm2.is_empty());

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn photo_and_document_attachments_persist_via_attachment_store_and_attach_to_prompt() {
    let db = setup_db().await;
    let tmp_dir = std::env::temp_dir().join(format!("helix-t3-att-{}", uuid::Uuid::new_v4()));
    let mut acp_raw = AcpSessionManager::default();
    acp_raw.attachment_store = Arc::new(AttachmentStore::from_data_dir(&tmp_dir));
    let acp = Arc::new(acp_raw);

    let conn_rec = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Media Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .expect("create connector");

    add_allowed_sender(
        &db,
        &conn_rec.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "888".to_string(),
            platform_username: Some("mediauser".to_string()),
            display_name: None,
            role: "user".to_string(),
        },
    )
    .await
    .expect("add sender");

    // Create a minimal valid 1x1 PNG in memory
    let mut png_bytes = Vec::new();
    {
        let img = image::RgbaImage::from_pixel(2, 2, image::Rgba([255, 0, 0, 255]));
        let mut cursor = Cursor::new(&mut png_bytes);
        img.write_to(&mut cursor, image::ImageFormat::Png)
            .expect("encode png");
    }
    let doc_bytes = b"Error line 42: connection refused\n".to_vec();

    let rec_conn = Arc::new(RecordingConnector::new(&conn_rec.id));
    rec_conn.add_file("photo-hi-res", "photos/screenshot.png", png_bytes.clone());
    rec_conn.add_file("doc-log-1", "documents/crash.log", doc_bytes.clone());

    let mock_exec = Arc::new(RecordingPromptExecutor::new("Analyzed screenshot and log."));
    let router = ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), None)
        .with_executor(mock_exec.clone())
        .with_timings(50, 50);

    let msg = InboundMessage {
        connector_id: conn_rec.id.clone(),
        platform: PLATFORM_TELEGRAM.to_string(),
        external_chat_id: "888".to_string(),
        external_thread_id: None,
        external_message_id: "601".to_string(),
        sender_id: "888".to_string(),
        sender_username: Some("mediauser".to_string()),
        sender_display_name: None,
        text: "Please check this screenshot and crash log".to_string(),
        reply_to_message_id: None,
        attachments: vec![
            InboundAttachment {
                kind: "photo".to_string(),
                file_id: "photo-hi-res".to_string(),
                file_name: None,
                mime_type: None,
                file_size: Some(png_bytes.len() as u64),
                duration_secs: None,
            },
            InboundAttachment {
                kind: "document".to_string(),
                file_id: "doc-log-1".to_string(),
                file_name: Some("crash.log".to_string()),
                mime_type: Some("text/plain".to_string()),
                file_size: Some(doc_bytes.len() as u64),
                duration_secs: None,
            },
        ],
        received_at: Utc::now(),
    };

    router
        .handle_message(rec_conn.clone(), msg)
        .await
        .expect("handle media message");

    let calls = mock_exec.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, "Please check this screenshot and crash log");
    let atts = calls[0].2.clone().expect("attachments passed to executor");
    assert_eq!(atts.len(), 2);
    assert_eq!(atts[0].kind, "image");
    assert_eq!(atts[0].mime_type, "image/png");
    assert_eq!(atts[1].kind, "file");
    assert_eq!(atts[1].name.as_deref(), Some("crash.log"));

    // Verify both attachments were saved in SQLite & AttachmentStore on disk
    for att in &atts {
        let id = att.id.as_deref().expect("attachment id");
        let rec = get_attachment(&db, id)
            .await
            .expect("query attachment")
            .expect("attachment exists");
        let blob = acp
            .attachment_store
            .read_blob(&rec.blob_rel_path)
            .expect("blob readable on disk");
        assert!(!blob.is_empty());
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn dual_surface_permissions_first_wins_both_directions_and_policy_checks() {
    let db = setup_db().await;
    let acp = Arc::new(AcpSessionManager::default());
    let sink = Arc::new(CollectingSink::new());
    let sink_dyn: Arc<dyn EventSink> = sink.clone();

    // Policy normalization & is_read_only_tool check
    assert_eq!(
        normalize_permission_policy("auto_approve").unwrap(),
        PERMISSION_POLICY_ALLOW_ALL
    );
    assert_eq!(
        normalize_permission_policy("safe").unwrap(),
        PERMISSION_POLICY_SAFE
    );
    assert!(is_read_only_tool(Some("read"), "read_file"));
    assert!(!is_read_only_tool(Some("execute"), "run_command"));

    let conn_rec = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Perm Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_SAFE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .expect("create connector");

    add_allowed_sender(
        &db,
        &conn_rec.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "900".to_string(),
            platform_username: Some("approver".to_string()),
            display_name: None,
            role: "admin".to_string(),
        },
    )
    .await
    .expect("add sender");

    let session = service::create_session(&db, None, "Perm Session".to_string(), None)
        .await
        .expect("create session");
    set_session_origin(&db, &session.id, &conn_rec.id, PLATFORM_TELEGRAM)
        .await
        .expect("set origin");
    upsert_thread_binding(
        &db,
        UpsertThreadBindingInput {
            connector_id: conn_rec.id.clone(),
            external_chat_id: "900".to_string(),
            external_thread_id: None,
            session_id: session.id.clone(),
            binding_kind: Some(BINDING_KIND_SESSION.to_string()),
        },
    )
    .await
    .expect("bind session");

    assert_eq!(
        get_connector_policy_for_session(&db, &session.id)
            .await
            .as_deref(),
        Some(PERMISSION_POLICY_SAFE)
    );

    let rec_conn = Arc::new(RecordingConnector::new(&conn_rec.id));
    acp.connector_manager
        .register_active_connector(&conn_rec.id, rec_conn.clone())
        .await;

    let router = ConnectorRouter::new(db.clone(), Arc::downgrade(&acp), Some(sink_dyn.clone()));

    // --- Scenario A: Telegram resolves first (Allow Always) ---
    let req_a = uuid::Uuid::new_v4().to_string();
    let (tx_a, rx_a) = oneshot::channel();
    let payload_a = json!({
        "requestId": req_a,
        "sessionId": session.id,
        "title": "Run shell command",
        "toolName": "run_command",
        "kind": "execute",
        "rawInput": { "cmd": "cargo test" },
        "options": [
            { "optionId": "allow_once", "name": "Allow Once", "kind": "allow_once" },
            { "optionId": "reject_once", "name": "Deny", "kind": "reject_once" }
        ]
    });
    acp.pending_permissions.lock().await.insert(
        req_a.clone(),
        PendingPermission {
            session_id: session.id.clone(),
            project_id: None,
            tool_name: "run_command".to_string(),
            event_payload: payload_a.clone(),
            created_at: Utc::now(),
            tx: tx_a,
        },
    );

    // EventHub delivers acp-permission-request to ConnectorManager
    acp.connector_manager
        .handle_hub_event(&db, Some(&sink_dyn), ACP_PERMISSION_REQUEST_EVENT, &payload_a)
        .await;

    let sent_a = rec_conn.sent.lock().unwrap().clone();
    assert_eq!(sent_a.len(), 1);
    assert!(sent_a[0].text.contains("Permission Required"));
    assert!(sent_a[0].text.contains("run_command"));
    assert_eq!(sent_a[0].buttons.len(), 1);
    assert_eq!(sent_a[0].buttons[0].len(), 3);
    assert_eq!(sent_a[0].buttons[0][0].callback_data, format!("perm:{}:once", req_a));
    assert_eq!(sent_a[0].buttons[0][1].callback_data, format!("perm:{}:always", req_a));
    assert_eq!(sent_a[0].buttons[0][2].callback_data, format!("perm:{}:deny", req_a));

    // User taps "Allow Always" in Telegram
    router
        .handle_callback(
            rec_conn.clone(),
            InboundCallbackAction {
                connector_id: conn_rec.id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-a".to_string(),
                external_chat_id: "900".to_string(),
                external_message_id: Some("101".to_string()),
                sender_id: "900".to_string(),
                data: format!("perm:{}:always", req_a),
            },
        )
        .await
        .expect("handle telegram perm callback");

    let resolved_opt = rx_a.await.expect("oneshot resolved");
    assert_eq!(resolved_opt.as_deref(), Some("allow_once"));
    assert!(
        acp.session_allowed_tools
            .lock()
            .await
            .get(&session.id)
            .map(|s| s.contains("run_command"))
            .unwrap_or(false),
        "Allow Always should record session_allowed_tools rule"
    );
    // Desktop/Web UI received acp-permission-resolved event
    assert!(
        sink.events
            .lock()
            .unwrap()
            .iter()
            .any(|(ev, p)| ev == ACP_PERMISSION_RESOLVED_EVENT
                && p.get("requestId").and_then(|v| v.as_str()) == Some(req_a.as_str())),
        "expected acp-permission-resolved event for Desktop/Web UI"
    );
    // Telegram message was edited to reflect decision and remove buttons
    let edits_a = rec_conn.edited.lock().unwrap().clone();
    assert_eq!(edits_a.len(), 1);
    assert!(edits_a[0].2.contains("Allowed Always"));
    assert!(edits_a[0].2.contains("Telegram"));
    assert!(matches!(edits_a[0].3, Some(ref rows) if rows.is_empty()));

    // --- Scenario B: Desktop/Web UI resolves first (Deny) ---
    let req_b = uuid::Uuid::new_v4().to_string();
    let (tx_b, rx_b) = oneshot::channel();
    let payload_b = json!({
        "requestId": req_b,
        "sessionId": session.id,
        "title": "Delete file",
        "toolName": "delete_file",
        "kind": "delete",
        "options": [
            { "optionId": "allow_once", "name": "Allow Once", "kind": "allow_once" },
            { "optionId": "reject_once", "name": "Deny", "kind": "reject_once" }
        ]
    });
    acp.pending_permissions.lock().await.insert(
        req_b.clone(),
        PendingPermission {
            session_id: session.id.clone(),
            project_id: None,
            tool_name: "delete_file".to_string(),
            event_payload: payload_b.clone(),
            created_at: Utc::now(),
            tx: tx_b,
        },
    );

    acp.connector_manager
        .handle_hub_event(&db, Some(&sink_dyn), ACP_PERMISSION_REQUEST_EVENT, &payload_b)
        .await;

    // Desktop resolves via service::respond_permission (Deny)
    service::respond_permission(&db, &acp, req_b.clone(), Some("reject_once".to_string()), None)
        .await
        .expect("desktop respond_permission");

    let resolved_b = rx_b.await.expect("oneshot b resolved");
    assert_eq!(resolved_b.as_deref(), Some("reject_once"));

    // Give the spawned sync task a moment to edit the Telegram message
    tokio::time::sleep(Duration::from_millis(50)).await;

    let edits_b = rec_conn.edited.lock().unwrap().clone();
    assert!(
        edits_b
            .iter()
            .any(|(_, mid, txt, btns)| {
                mid == "102"
                    && txt.contains("Denied")
                    && txt.contains("Helix")
                    && matches!(btns, Some(rows) if rows.is_empty())
            }),
        "expected Telegram message 102 edited with Denied (resolved in Helix) & buttons removed, got: {:?}",
        edits_b
    );

    // Late tap on Telegram button after Desktop already resolved -> answered "Already resolved"
    router
        .handle_callback(
            rec_conn.clone(),
            InboundCallbackAction {
                connector_id: conn_rec.id.clone(),
                platform: PLATFORM_TELEGRAM.to_string(),
                callback_id: "cb-late".to_string(),
                external_chat_id: "900".to_string(),
                external_message_id: Some("102".to_string()),
                sender_id: "900".to_string(),
                data: format!("perm:{}:once", req_b),
            },
        )
        .await
        .expect("late callback handled");

    assert!(
        rec_conn
            .callbacks
            .lock()
            .unwrap()
            .iter()
            .any(|(cid, text)| cid == "cb-late" && text.as_deref() == Some("Already resolved")),
        "late Telegram callback should report Already resolved"
    );
}

#[tokio::test]
async fn event_hub_forwards_proactive_notifications_and_mirrors_desktop_replies() {
    let db = setup_db().await;
    let acp = Arc::new(AcpSessionManager::default());
    let hub = Arc::new(EventHub::with_default_capacity());
    let hub_sink: Arc<dyn EventSink> = hub.clone();

    // Start the real EventHub subscriber on ConnectorManager
    acp.connector_manager
        .start_event_listener(db.clone(), hub.subscribe(), Some(hub_sink.clone()))
        .await;

    // Connector 1: linked-only notifications, mirror_desktop_updates = true
    let conn1 = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "Linked Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: false,
            mirror_desktop_updates: true,
            config_json: "{}".to_string(),
        },
    )
    .await
    .expect("conn1");

    // Connector 2: forward_all_notifications = true, mirror_desktop_updates = false
    let conn2 = create_connector(
        &db,
        CreateMessagingConnectorInput {
            platform: PLATFORM_TELEGRAM.to_string(),
            name: "All Notifs Bot".to_string(),
            enabled: true,
            token_secret_id: None,
            default_project_id: None,
            default_agent_connection_id: None,
            permission_policy: PERMISSION_POLICY_INTERACTIVE.to_string(),
            forward_all_notifications: true,
            mirror_desktop_updates: false,
            config_json: "{}".to_string(),
        },
    )
    .await
    .expect("conn2");

    add_allowed_sender(
        &db,
        &conn2.id,
        AddConnectorAllowedSenderInput {
            platform_user_id: "2002".to_string(),
            platform_username: Some("ops".to_string()),
            display_name: None,
            role: "user".to_string(),
        },
    )
    .await
    .expect("sender conn2");

    let rec1 = Arc::new(RecordingConnector::new(&conn1.id));
    let rec2 = Arc::new(RecordingConnector::new(&conn2.id));
    acp.connector_manager
        .register_active_connector(&conn1.id, rec1.clone())
        .await;
    acp.connector_manager
        .register_active_connector(&conn2.id, rec2.clone())
        .await;

    // Create project, linked session, unlinked session, and linked task
    let project = service::create_project(
        &db,
        "Demo".to_string(),
        String::new(),
        "/tmp/demo".to_string(),
        "folder".to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("project");
    let linked_session =
        service::create_session(&db, Some(project.id.clone()), "TG Session".to_string(), None)
            .await
            .expect("linked session");
    set_session_origin(&db, &linked_session.id, &conn1.id, PLATFORM_TELEGRAM)
        .await
        .expect("origin");
    upsert_thread_binding(
        &db,
        UpsertThreadBindingInput {
            connector_id: conn1.id.clone(),
            external_chat_id: "1001".to_string(),
            external_thread_id: Some("42".to_string()),
            session_id: linked_session.id.clone(),
            binding_kind: Some(BINDING_KIND_SESSION.to_string()),
        },
    )
    .await
    .expect("bind");

    let unlinked_session =
        service::create_session(&db, Some(project.id.clone()), "Desktop Only".to_string(), None)
            .await
            .expect("unlinked session");

    let linked_task = create_queued_task(
        &db,
        None,
        CreateQueuedTaskInput {
            project_id: project.id.clone(),
            title: "Build release".to_string(),
            description: "desc".to_string(),
            prompt: "cargo build --release".to_string(),
            priority: 0,
            execution_mode: EXECUTION_MODE_PROMPT.to_string(),
            agent_connection_id: None,
            config_options_json: "{}".to_string(),
            team_preset_id: None,
            target_node_id: None,
            use_worktree: Some(true),
            max_retries: 1,
            source_provider: Some(PLATFORM_TELEGRAM.to_string()),
            source_issue_key: None,
            source_issue_url: None,
            source_issue_title: None,
            origin_connector_id: Some(conn1.id.clone()),
            origin_platform: Some(PLATFORM_TELEGRAM.to_string()),
            render_markdown: false,
        },
    )
    .await
    .expect("linked task");

    // 1. Linked session notification (notify_user + action_needed) -> goes to BOTH conn1 (linked) and conn2 (forward_all)
    let _ = create_notification(
        &db,
        Some(&hub_sink),
        CreateNotificationInput {
            project_id: Some(project.id.clone()),
            session_id: Some(linked_session.id.clone()),
            kind: Some(NOTIFICATION_KIND_NOTIFY_USER.to_string()),
            urgency: Some(NOTIFICATION_URGENCY_ACTION_NEEDED.to_string()),
            title: "Need your input".to_string(),
            body: Some("Should I push to production?".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .expect("notif 1");

    // 2. Unlinked session completion notification -> goes ONLY to conn2 (forward_all), NOT conn1
    let _ = create_notification(
        &db,
        Some(&hub_sink),
        CreateNotificationInput {
            project_id: Some(project.id.clone()),
            session_id: Some(unlinked_session.id.clone()),
            kind: Some(NOTIFICATION_KIND_COMPLETION.to_string()),
            urgency: None,
            title: "Desktop task finished".to_string(),
            body: Some("All checks green.".to_string()),
            action_payload_json: None,
        },
    )
    .await
    .expect("notif 2");

    // 3. Linked task error notification -> goes to conn1 (via queued_tasks.origin_connector_id) & conn2 (forward_all)
    let _ = create_notification(
        &db,
        Some(&hub_sink),
        CreateNotificationInput {
            project_id: Some(project.id.clone()),
            session_id: None,
            kind: Some(NOTIFICATION_KIND_ERROR.to_string()),
            urgency: None,
            title: "Task failed".to_string(),
            body: Some("Build failed on step 3".to_string()),
            action_payload_json: Some(json!({ "taskId": linked_task.id }).to_string()),
        },
    )
    .await
    .expect("notif 3");

    tokio::time::sleep(Duration::from_millis(80)).await;

    {
        let c1_msgs = rec1.sent.lock().unwrap();
        assert_eq!(c1_msgs.len(), 2, "conn1 should get linked session + linked task notifs only");
        assert!(c1_msgs[0].text.contains("Need your input"));
        assert_eq!(c1_msgs[0].external_chat_id, "1001");
        assert_eq!(c1_msgs[0].external_thread_id.as_deref(), Some("42"));
        assert!(c1_msgs[1].text.contains("Task failed"));

        let c2_msgs = rec2.sent.lock().unwrap();
        assert_eq!(c2_msgs.len(), 3, "conn2 (forward_all) should get all 3 notifications");
        assert!(c2_msgs.iter().any(|m| m.text.contains("Desktop task finished")));
    }

    // 4. Desktop-to-Telegram reply mirroring on linked_session (mirror_desktop_updates = true)
    let msg_id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)",
    )
    .bind(&msg_id)
    .bind(&linked_session.id)
    .bind("Here is the **desktop** assistant reply.")
    .bind(&now)
    .execute(&db)
    .await
    .expect("insert assistant message");

    // Emit prompt-update stop twice -> should mirror ONCE (deduped by connector_message_links)
    let stop_payload = json!({
        "session_id": linked_session.id,
        "type": "stop",
        "stopReason": "end_turn"
    });
    hub_sink.emit("prompt-update", stop_payload.clone());
    tokio::time::sleep(Duration::from_millis(80)).await;
    hub_sink.emit("prompt-update", stop_payload);
    tokio::time::sleep(Duration::from_millis(80)).await;

    let mirrored: Vec<OutboundMessage> = rec1
        .sent
        .lock()
        .unwrap()
        .iter()
        .filter(|m| m.text.contains("desktop") && m.text.contains("assistant reply"))
        .cloned()
        .collect();
    assert_eq!(
        mirrored.len(),
        1,
        "desktop reply should be mirrored exactly once to Telegram"
    );
    assert_eq!(mirrored[0].external_chat_id, "1001");
    assert_eq!(mirrored[0].external_thread_id.as_deref(), Some("42"));

    let links = list_message_links_for_session(&db, &linked_session.id, Some(20))
        .await
        .expect("list links");
    assert!(
        links.iter().any(|l| l.message_id.as_deref() == Some(msg_id.as_str())),
        "mirrored desktop reply should be recorded in connector_message_links"
    );

    // 5. When a connector turn is marked active, prompt-update stop must NOT double-send
    let msg_id2 = uuid::Uuid::new_v4().to_string();
    let later = Utc::now() + chrono::Duration::seconds(2);
    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, 'assistant', ?, ?)",
    )
    .bind(&msg_id2)
    .bind(&linked_session.id)
    .bind("Telegram-originated turn reply")
    .bind(&later)
    .execute(&db)
    .await
    .expect("insert second assistant message");

    acp.connector_manager
        .mark_connector_turn_active(&linked_session.id)
        .await;
    hub_sink.emit(
        "prompt-update",
        json!({
            "session_id": linked_session.id,
            "type": "stop",
            "stopReason": "end_turn"
        }),
    );
    tokio::time::sleep(Duration::from_millis(80)).await;
    acp.connector_manager
        .unmark_connector_turn_active(&linked_session.id)
        .await;

    assert!(
        !rec1
            .sent
            .lock()
            .unwrap()
            .iter()
            .any(|m| m.text.contains("Telegram-originated turn reply")),
        "active connector turn should not be double-mirrored"
    );
}
