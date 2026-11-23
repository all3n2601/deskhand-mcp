//! Local path validation for `browser_upload_file`. The extension attaches via
//! CDP; only this process should touch the filesystem.

use std::fs;
use std::path::Path;

use serde_json::Value;

const MAX_FILES: usize = 20;

/// Absolute, existing, readable regular files for the extension's `files` param.
pub fn validated_paths_from_args(args: &Value) -> Result<Vec<String>, String> {
    let tab = args.get("tab_id").and_then(Value::as_i64);
    if tab.is_none() {
        return Err("missing required argument 'tab_id'".into());
    }
    if args.get("index").and_then(Value::as_i64).is_none() {
        return Err(
            "missing required argument 'index' — use the file input's index from browser_snapshot"
                .into(),
        );
    }
    let Some(paths) = args.get("paths").and_then(Value::as_array) else {
        return Err(
            "missing required argument 'paths' — pass one or more absolute local file paths".into(),
        );
    };
    if paths.is_empty() {
        return Err("paths must list at least one file".into());
    }
    if paths.len() > MAX_FILES {
        return Err(format!(
            "paths lists {} files — at most {MAX_FILES} are allowed",
            paths.len()
        ));
    }
    let mut out = Vec::with_capacity(paths.len());
    for entry in paths {
        let Some(raw) = entry.as_str() else {
            return Err("each path must be a string".into());
        };
        let trimmed = raw;
        if raw.contains('\0') {
            return Err("path contains a null character".into());
        }
        if trimmed.is_empty() {
            return Err("paths must not contain blank entries".into());
        }
        let path = Path::new(trimmed);
        if !path.is_absolute() {
            return Err(format!("path must be absolute, not {trimmed}"));
        }
        let meta = fs::metadata(path)
            .map_err(|_| format!("file not found or not accessible: {trimmed}"))?;
        if !meta.is_file() {
            return Err(format!("not a regular file: {trimmed}"));
        }
        fs::File::open(path).map_err(|_| format!("not readable: {trimmed}"))?;
        out.push(
            path.canonicalize()
                .unwrap_or_else(|_| path.to_path_buf())
                .to_string_lossy()
                .into_owned(),
        );
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn temp_file(name: &str, body: &[u8]) -> (std::path::PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("cu-upload-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join(name);
        let mut file = fs::File::create(&path).expect("create");
        file.write_all(body).expect("write");
        drop(file);
        (dir, path.to_string_lossy().into_owned())
    }

    #[test]
    fn rejects_missing_tab_index_and_paths() {
        assert!(
            validated_paths_from_args(&json!({}))
                .unwrap_err()
                .contains("tab_id")
        );
        assert!(
            validated_paths_from_args(&json!({ "tab_id": 1 }))
                .unwrap_err()
                .contains("index")
        );
        assert!(
            validated_paths_from_args(&json!({ "tab_id": 1, "index": 2 }))
                .unwrap_err()
                .contains("paths")
        );
    }

    #[test]
    fn accepts_a_readable_regular_file() {
        let (dir, path) = temp_file("resume.pdf", b"%PDF-1.4");
        let _ = dir;
        let got = validated_paths_from_args(&json!({ "tab_id": 1, "index": 3, "paths": [path] }))
            .expect("ok");
        assert_eq!(got.len(), 1);
        assert!(got[0].ends_with("resume.pdf"));
    }

    #[test]
    fn rejects_relative_missing_and_directory_paths() {
        assert!(
            validated_paths_from_args(&json!({ "tab_id": 1, "index": 0, "paths": ["resume.pdf"] }))
                .unwrap_err()
                .contains("absolute")
        );
        // Absolute on every OS: "/no/such/file" has no drive letter, so Windows calls it relative.
        let missing = std::env::temp_dir()
            .join("deskhand-no-such-file")
            .to_string_lossy()
            .into_owned();
        assert!(
            validated_paths_from_args(&json!({ "tab_id": 1, "index": 0, "paths": [missing] }))
                .unwrap_err()
                .contains("not found")
        );
        let path = std::env::temp_dir().to_string_lossy().into_owned();
        assert!(
            validated_paths_from_args(&json!({ "tab_id": 1, "index": 0, "paths": [path] }))
                .unwrap_err()
                .contains("not a regular file")
        );
    }

    #[test]
    fn rejects_too_many_paths() {
        let paths: Vec<String> = (0..21).map(|i| format!("/tmp/file{i}.txt")).collect();
        assert!(
            validated_paths_from_args(&json!({ "tab_id": 1, "index": 0, "paths": paths }))
                .unwrap_err()
                .contains("at most")
        );
    }
}
