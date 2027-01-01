use std::io::{self, IsTerminal, Read};
use std::sync::{Arc, Mutex};

use helix_cli::runner::execute_command;
use helix_cli::{parse_args, CliCommand, OutputFormat};

#[tokio::main]
async fn main() {
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = match parse_args(&raw_args) {
        Ok(c) => c,
        Err(err) => {
            eprintln!("Error: {}", err.message);
            std::process::exit(err.exit_code);
        }
    };

    let format = match &cmd {
        CliCommand::Run(o) => o.format,
        CliCommand::Agents(o) => o.format,
        CliCommand::Quota(o) => o.format,
        CliCommand::WorkflowValidate(o) => o.format,
        _ => OutputFormat::Text,
    };

    let stdin_text = if matches!(cmd, CliCommand::Run(_)) && !io::stdin().is_terminal() {
        let mut buf = String::new();
        if io::stdin().read_to_string(&mut buf).is_ok() && !buf.trim().is_empty() {
            Some(buf)
        } else {
            None
        }
    } else {
        None
    };

    let out = Arc::new(Mutex::new(io::stdout()));
    match execute_command(cmd, stdin_text, out).await {
        Ok(code) => std::process::exit(code),
        Err(err) => {
            if matches!(format, OutputFormat::Json | OutputFormat::Ndjson) {
                let payload = serde_json::json!({
                    "ok": false,
                    "exitCode": err.exit_code,
                    "error": err.message,
                    "details": err.details,
                });
                eprintln!("{}", payload);
            } else {
                eprintln!("Error: {}", err.message);
                if let Some(details) = err.details {
                    if let Some(arr) = details.get("validationErrors").and_then(|v| v.as_array()) {
                        for item in arr {
                            if let Some(s) = item.as_str() {
                                eprintln!("  - {s}");
                            }
                        }
                    }
                }
            }
            std::process::exit(err.exit_code);
        }
    }
}
