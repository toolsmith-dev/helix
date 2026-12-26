use std::sync::{Arc, Mutex};

use helix_core::events::EventSink;
use helix_core::voice::{
    pcm16_le_to_f32, VoiceManager, VOICE_MAX_PCM16_BYTES, VOICE_MODEL_FILES, VOICE_MODEL_ID,
    VOICE_SAMPLE_RATE_HZ,
};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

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
        "helix-voice-test-{}-{}",
        suffix,
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn pcm16_le_to_f32_normalizes_and_validates() {
    assert!(pcm16_le_to_f32(&[]).is_err());
    assert!(pcm16_le_to_f32(&[1, 2, 3]).is_err());

    let mut bytes = Vec::new();
    bytes.extend_from_slice(&0i16.to_le_bytes());
    bytes.extend_from_slice(&16384i16.to_le_bytes());
    bytes.extend_from_slice(&(-32768i16).to_le_bytes());
    let samples = pcm16_le_to_f32(&bytes).expect("valid pcm16");
    assert_eq!(samples.len(), 3);
    assert!((samples[0] - 0.0).abs() < 1e-6);
    assert!((samples[1] - 0.5).abs() < 1e-5);
    assert!((samples[2] - (-1.0)).abs() < 1e-6);

    let too_large = vec![0u8; VOICE_MAX_PCM16_BYTES + 2];
    assert!(pcm16_le_to_f32(&too_large).is_err());
}

#[tokio::test]
async fn voice_manager_status_and_delete_lifecycle() {
    let dir = temp_voice_dir("status");
    let mgr = VoiceManager::new(dir.clone());

    let initial = mgr.get_status().await;
    assert_eq!(initial.model_id, VOICE_MODEL_ID);
    assert!(!initial.installed);
    assert!(!initial.loaded);
    assert!(!initial.downloading);
    assert_eq!(initial.size_on_disk_bytes, 0);

    // Partial files should not count as installed
    std::fs::create_dir_all(mgr.model_dir()).expect("create model dir");
    std::fs::write(mgr.model_dir().join(VOICE_MODEL_FILES[0].filename), b"partial")
        .expect("write partial");
    let partial = mgr.get_status().await;
    assert!(!partial.installed);
    assert_eq!(partial.size_on_disk_bytes, 7);

    // Writing all required files marks it installed
    for spec in VOICE_MODEL_FILES {
        std::fs::write(mgr.model_dir().join(spec.filename), b"mock-weights").expect("write file");
    }
    let ready = mgr.get_status().await;
    assert!(ready.installed);
    assert_eq!(
        ready.size_on_disk_bytes,
        (VOICE_MODEL_FILES.len() * "mock-weights".len()) as u64
    );

    // Deleting removes directory and resets installed state
    let after_delete = mgr.delete_model().await.expect("delete model");
    assert!(!after_delete.installed);
    assert_eq!(after_delete.size_on_disk_bytes, 0);
    assert!(!mgr.model_dir().exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn voice_manager_rejects_bad_sample_rate_and_missing_model() {
    let dir = temp_voice_dir("transcribe-err");
    let mgr = VoiceManager::new(dir.clone());

    let bad_rate = mgr.transcribe_pcm16(&[0, 0, 1, 0], 44_100).await;
    assert!(bad_rate.is_err());
    assert!(bad_rate.unwrap_err().contains("Unsupported audio sample rate"));

    let missing_model = mgr
        .transcribe_pcm16(&[0, 0, 1, 0], VOICE_SAMPLE_RATE_HZ)
        .await;
    assert!(missing_model.is_err());
    assert!(missing_model.unwrap_err().contains("not downloaded"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn voice_manager_downloads_files_atomically_and_emits_progress() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock server");
    let addr = listener.local_addr().expect("local addr");

    let server_task = tokio::spawn(async move {
        for _ in 0..VOICE_MODEL_FILES.len() {
            let (mut socket, _) = listener.accept().await.expect("accept");
            let mut req_buf = [0u8; 1024];
            let _ = socket.read(&mut req_buf).await;
            let body = b"mock-onnx-file-payload";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(resp.as_bytes()).await.expect("write head");
            socket.write_all(body).await.expect("write body");
        }
    });

    let dir = temp_voice_dir("download");
    let base_url = format!("http://{}", addr);
    let mgr = VoiceManager::with_base_url(dir.clone(), base_url);
    let (sink, events) = CollectingSink::new();

    let status = mgr.download_model(sink).await.expect("download succeeds");
    assert!(status.installed);
    assert!(!status.downloading);
    assert_eq!(
        status.size_on_disk_bytes,
        (VOICE_MODEL_FILES.len() * b"mock-onnx-file-payload".len()) as u64
    );

    for spec in VOICE_MODEL_FILES {
        let final_path = mgr.model_dir().join(spec.filename);
        assert!(final_path.is_file(), "expected {} to exist", spec.filename);
        let part_path = mgr.model_dir().join(format!("{}.part", spec.filename));
        assert!(!part_path.exists(), "part file should be renamed away");
    }

    let recorded = events.lock().expect("lock events");
    assert!(
        recorded
            .iter()
            .any(|(name, payload)| name == "voice-model-progress"
                && payload.get("status").and_then(|v| v.as_str()) == Some("ready")),
        "expected ready progress event"
    );

    server_task.await.expect("server task finished");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn voice_manager_cleans_up_on_http_error() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock server");
    let addr = listener.local_addr().expect("local addr");

    let server_task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.expect("accept");
        let mut req_buf = [0u8; 1024];
        let _ = socket.read(&mut req_buf).await;
        let resp = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        socket.write_all(resp.as_bytes()).await.expect("write error");
    });

    let dir = temp_voice_dir("download-err");
    let mgr = VoiceManager::with_base_url(dir.clone(), format!("http://{}", addr));
    let (sink, events) = CollectingSink::new();

    let err = mgr.download_model(sink).await.unwrap_err();
    assert!(err.contains("HTTP 500"));

    let status = mgr.get_status().await;
    assert!(!status.installed);
    assert!(!status.downloading);
    assert!(status.error.is_some());

    let recorded = events.lock().expect("lock events");
    assert!(recorded.iter().any(|(name, payload)| {
        name == "voice-model-progress"
            && payload.get("status").and_then(|v| v.as_str()) == Some("error")
    }));

    server_task.await.expect("server task finished");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn voice_transcription_support_matches_target_arch() {
    let expected = !cfg!(all(target_os = "macos", target_arch = "x86_64"));
    assert_eq!(
        helix_core::voice::is_voice_transcription_supported(),
        expected
    );
}
