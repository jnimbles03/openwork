use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use tauri::{AppHandle, Manager};

const MIGRATION_SNAPSHOT_FILENAME: &str = "migration-snapshot.v1.json";
const MIGRATION_INSTALLER_LOG: &str = "migration-install.log";

#[derive(Debug, Deserialize)]
pub struct MigrationSnapshotPayload {
    pub version: u32,
    #[serde(rename = "writtenAt")]
    pub written_at: Option<i64>,
    pub source: Option<String>,
    pub keys: HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
pub struct MigrateToElectronRequest {
    /// Full URL to the Electron artifact. On macOS we expect a .zip (not a
    /// .dmg) so we can swap the .app bundle in place without the user
    /// having to drag anything. On Windows: a .exe NSIS installer. On
    /// Linux: an AppImage.
    pub url: String,
    /// Optional sha256 to verify before we touch the filesystem.
    #[serde(default)]
    pub sha256: Option<String>,
    /// Optional electron-builder sha512 (base64) from latest-mac.yml.
    #[serde(default)]
    pub sha512: Option<String>,
    /// Optional override for where the new OpenWork bundle should land on
    /// macOS. Defaults to replacing the currently-running .app in place.
    #[serde(default)]
    pub target_app_path: Option<String>,
}

fn migration_snapshot_path(app: &AppHandle) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app_data_dir: {e}"))?;
    fs::create_dir_all(&data_dir).map_err(|e| format!("Failed to create app_data_dir: {e}"))?;
    Ok(data_dir.join(MIGRATION_SNAPSHOT_FILENAME))
}

/// Snapshot workspace-related localStorage keys into app_data_dir so the
/// next-launch Electron shell can hydrate them. Called by the last Tauri
/// release right before it kicks off the Electron installer.
#[tauri::command]
pub fn write_migration_snapshot(
    app: AppHandle,
    snapshot: MigrationSnapshotPayload,
) -> Result<(), String> {
    if snapshot.version != 1 {
        return Err(format!(
            "Unsupported migration snapshot version: {}",
            snapshot.version
        ));
    }

    let path = migration_snapshot_path(&app)?;
    let serialized = serde_json::json!({
        "version": snapshot.version,
        "writtenAt": snapshot.written_at,
        "source": snapshot.source.unwrap_or_else(|| "tauri".to_string()),
        "keys": snapshot.keys,
    });
    let contents = serde_json::to_string_pretty(&serialized)
        .map_err(|e| format!("Failed to serialize snapshot: {e}"))?;
    fs::write(&path, contents).map_err(|e| format!("Failed to write snapshot: {e}"))?;

    println!(
        "[migration] wrote {} key(s) to {}",
        snapshot.keys.len(),
        path.display()
    );

    Ok(())
}

#[cfg(target_os = "macos")]
fn current_app_bundle_path() -> Result<PathBuf, String> {
    // Tauri's running .app is <something>/Contents/MacOS/OpenWork. Walk up
    // two directories to get to <something>.app.
    let exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
    let bundle = exe
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .ok_or_else(|| "unexpected .app layout".to_string())?;
    if bundle.extension().and_then(|s| s.to_str()) != Some("app") {
        return Err(format!(
            "resolved bundle is not an .app: {}",
            bundle.display()
        ));
    }
    Ok(bundle.to_path_buf())
}

#[cfg(target_os = "macos")]
fn validate_artifact_url(raw: &str) -> Result<String, String> {
    const MAX_URL_LEN: usize = 2048;
    let url = raw.trim();
    if url.is_empty() || url.len() > MAX_URL_LEN {
        return Err("Electron artifact URL is empty or too long".to_string());
    }
    let rest = url
        .strip_prefix("https://")
        .ok_or_else(|| "Electron artifact URL must start with https://".to_string())?;

    let bytes = url.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' {
            let valid_escape = i + 2 < bytes.len()
                && bytes[i + 1].is_ascii_hexdigit()
                && bytes[i + 2].is_ascii_hexdigit();
            if !valid_escape {
                return Err("Electron artifact URL has an invalid percent-escape".to_string());
            }
            i += 3;
            continue;
        }
        let allowed = b.is_ascii_alphanumeric() || b"-._~:/?#[]@!&'()*+,;=".contains(&b);
        if !allowed {
            return Err("Electron artifact URL contains characters outside RFC 3986".to_string());
        }
        i += 1;
    }

    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("Electron artifact URL must name a host without credentials".to_string());
    }
    Ok(url.to_string())
}

#[cfg(target_os = "macos")]
fn validate_sha256(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("sha256 must be 64 hexadecimal characters".to_string());
    }
    Ok(Some(value.to_ascii_lowercase()))
}

#[cfg(target_os = "macos")]
fn validate_sha512(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let body = value.trim_end_matches('=');
    let padding = value.len() - body.len();
    let well_formed = value.len() % 4 == 0
        && padding <= 2
        && !body.is_empty()
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/');
    if !well_formed {
        return Err("sha512 must be standard base64".to_string());
    }
    Ok(Some(value.to_string()))
}

#[cfg(target_os = "macos")]
fn validate_target_app_path(path: PathBuf) -> Result<PathBuf, String> {
    use std::path::Component;
    let text = path
        .to_str()
        .ok_or_else(|| "target app path must be valid UTF-8".to_string())?;
    if text.chars().any(char::is_control) {
        return Err("target app path contains control characters".to_string());
    }
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return Err("target app path must be an absolute, normalized path".to_string());
    }
    if path.extension().and_then(|s| s.to_str()) != Some("app") {
        return Err("target app path must point to an .app bundle".to_string());
    }
    Ok(path)
}

/// Request fields are only ever read from the environment, never spliced
/// into this text, so bash treats them as data.
#[cfg(target_os = "macos")]
const MACOS_MIGRATION_SCRIPT: &str = r#"#!/bin/bash
set -euo pipefail
exec >>"$OPENWORK_MIGRATE_LOG" 2>&1
echo "[migration] script start $(date -u +%FT%TZ)"

TARGET="$OPENWORK_MIGRATE_TARGET"
URL="$OPENWORK_MIGRATE_URL"
EXPECTED_SHA256="${OPENWORK_MIGRATE_SHA256:-}"
EXPECTED_SHA512="${OPENWORK_MIGRATE_SHA512:-}"
WORK=$(mktemp -d /tmp/openwork-migrate-XXXXXX)
ZIP="$WORK/OpenWork-electron.zip"

# Wait for Tauri to fully exit before touching the .app bundle.
sleep 3

echo "[migration] downloading $URL"
curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' --output "$ZIP" "$URL"

if [ -n "$EXPECTED_SHA256" ]; then
  actual=$(shasum -a 256 "$ZIP" | awk '{print $1}')
  if [ "$actual" != "$EXPECTED_SHA256" ]; then
    echo "sha256 mismatch: got $actual, expected $EXPECTED_SHA256" >&2
    exit 1
  fi
fi

if [ -n "$EXPECTED_SHA512" ]; then
  actual_sha512=$(openssl dgst -sha512 -binary "$ZIP" | openssl base64 -A)
  if [ "$actual_sha512" != "$EXPECTED_SHA512" ]; then
    echo "sha512 mismatch: got $actual_sha512, expected $EXPECTED_SHA512" >&2
    exit 1
  fi
fi

echo "[migration] extracting"
/usr/bin/unzip -q "$ZIP" -d "$WORK"

NEW_APP=$(find "$WORK" -maxdepth 2 -name 'OpenWork.app' -type d | head -n 1)
if [ -z "$NEW_APP" ]; then
  echo "[migration] no OpenWork.app in zip" >&2
  exit 1
fi

echo "[migration] verifying signature on $NEW_APP"
/usr/bin/codesign --verify --deep --strict "$NEW_APP"

echo "[migration] swapping bundle at $TARGET"
BACKUP="$TARGET.migrate-bak"
rm -rf "$BACKUP"
mv "$TARGET" "$BACKUP"
mv "$NEW_APP" "$TARGET"

echo "[migration] launching new bundle"
/usr/bin/open "$TARGET"

echo "[migration] done $(date -u +%FT%TZ)"
"#;

#[cfg(target_os = "macos")]
struct MacosMigrationPlan {
    url: String,
    sha256: Option<String>,
    sha512: Option<String>,
    target: PathBuf,
}

#[cfg(target_os = "macos")]
fn plan_macos_migration(request: MigrateToElectronRequest) -> Result<MacosMigrationPlan, String> {
    let url = validate_artifact_url(&request.url)?;
    let sha256 = validate_sha256(request.sha256.as_deref())?;
    let sha512 = validate_sha512(request.sha512.as_deref())?;
    let target = match request.target_app_path {
        Some(path) => PathBuf::from(path),
        None => current_app_bundle_path()?,
    };
    let target = validate_target_app_path(target)?;
    Ok(MacosMigrationPlan {
        url,
        sha256,
        sha512,
        target,
    })
}

#[cfg(target_os = "macos")]
fn write_macos_migration_script(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve cache dir: {e}"))?;
    fs::create_dir_all(&cache).map_err(|e| format!("Failed to create cache dir: {e}"))?;

    let log_path = cache.join(MIGRATION_INSTALLER_LOG);
    let script_path = cache.join("openwork-migrate.sh");

    fs::write(&script_path, MACOS_MIGRATION_SCRIPT)
        .map_err(|e| format!("Failed to write script: {e}"))?;
    let mut perms = fs::metadata(&script_path)
        .map_err(|e| format!("Failed to stat script: {e}"))?
        .permissions();
    use std::os::unix::fs::PermissionsExt;
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).map_err(|e| format!("Failed to chmod script: {e}"))?;

    Ok((script_path, log_path))
}

#[cfg(target_os = "macos")]
fn spawn_macos_migration_script(
    script_path: &std::path::Path,
    log_path: &std::path::Path,
    plan: &MacosMigrationPlan,
) -> Result<(), String> {
    use std::os::unix::process::CommandExt;

    let mut command = Command::new("/usr/bin/nohup");
    command
        .arg("/bin/bash")
        .arg(script_path)
        .env_remove("BASH_ENV")
        .env_remove("ENV")
        .env("OPENWORK_MIGRATE_LOG", log_path)
        .env("OPENWORK_MIGRATE_TARGET", &plan.target)
        .env("OPENWORK_MIGRATE_URL", &plan.url);
    match &plan.sha256 {
        Some(hash) => command.env("OPENWORK_MIGRATE_SHA256", hash),
        None => command.env_remove("OPENWORK_MIGRATE_SHA256"),
    };
    match &plan.sha512 {
        Some(hash) => command.env("OPENWORK_MIGRATE_SHA512", hash),
        None => command.env_remove("OPENWORK_MIGRATE_SHA512"),
    };
    // Own process group so the script survives this process exiting.
    command
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to spawn migration script: {e}"))?;
    Ok(())
}

/// Download the Electron installer, verify it, swap the .app bundle, and
/// relaunch — then exit this Tauri process so the script can finish the
/// handoff. The previous .app is kept at `<app>.migrate-bak` for rollback.
///
/// The caller (renderer) is expected to have already invoked
/// `write_migration_snapshot` so the new Electron shell can hydrate
/// localStorage on first launch.
#[tauri::command]
pub async fn migrate_to_electron(
    app: AppHandle,
    request: MigrateToElectronRequest,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let plan = plan_macos_migration(request)?;
        let (script, log) = write_macos_migration_script(&app)?;
        spawn_macos_migration_script(&script, &log, &plan)?;
        // Give the script a moment to daemonize before we exit.
        std::thread::sleep(std::time::Duration::from_millis(400));
        app.exit(0);
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        // TODO(migration-windows): download the NSIS .exe, run with
        // /S /D=<install-dir>, wait for exit, relaunch. For now, open
        // the installer in the user's browser.
        let _ = request;
        let _ = app;
        Err("Windows migrate_to_electron is not wired yet — handle via manual install".to_string())
    }

    #[cfg(target_os = "linux")]
    {
        // TODO(migration-linux): handle AppImage + tarball installs.
        let _ = request;
        let _ = app;
        Err("Linux migrate_to_electron is not wired yet — handle via manual install".to_string())
    }
}
