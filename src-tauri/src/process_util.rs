use std::ffi::OsStr;

/// Windows process creation flag preventing background console apps from opening a visible CMD window.
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Constructs a `std::process::Command` configured to suppress visible console windows on Windows.
#[must_use]
pub fn background_std_command<S: AsRef<OsStr>>(program: S) -> std::process::Command {
    #[cfg(target_os = "windows")]
    let mut cmd = std::process::Command::new(program);
    #[cfg(not(target_os = "windows"))]
    let cmd = std::process::Command::new(program);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

/// Constructs a `tokio::process::Command` configured to suppress visible console windows on Windows.
#[must_use]
pub fn background_tokio_command<S: AsRef<OsStr>>(program: S) -> tokio::process::Command {
    #[cfg(target_os = "windows")]
    let mut cmd = tokio::process::Command::new(program);
    #[cfg(not(target_os = "windows"))]
    let cmd = tokio::process::Command::new(program);

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                collect_rs_files(&path, out);
            } else if path.extension().and_then(OsStr::to_str) == Some("rs") {
                out.push(path);
            }
        }
    }

    #[test]
    fn create_no_window_matches_win32_constant_and_builders_work() {
        assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);
        let std_cmd = background_std_command("echo");
        assert_eq!(std_cmd.get_program(), OsStr::new("echo"));
        let tokio_cmd = background_tokio_command("echo");
        assert_eq!(tokio_cmd.as_std().get_program(), OsStr::new("echo"));
    }

    #[test]
    fn no_raw_command_new_in_production_sources() {
        let src_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        collect_rs_files(&src_dir, &mut files);
        assert!(!files.is_empty(), "expected Rust source files under src/");

        let mut violations = Vec::new();
        for file in files {
            if file.file_name().and_then(OsStr::to_str) == Some("process_util.rs") {
                continue;
            }
            let content = fs::read_to_string(&file).expect("read source file");
            let prod = content.split("#[cfg(test)]").next().unwrap_or(&content);
            for (line_idx, line) in prod.lines().enumerate() {
                let trimmed = line.trim_start();
                if trimmed.starts_with("//") {
                    continue;
                }
                if line.contains("Command::new(") {
                    let rel = file.strip_prefix(&src_dir).unwrap_or(&file);
                    violations.push(format!("{}:{}: {}", rel.display(), line_idx + 1, trimmed));
                }
            }
        }

        assert!(
            violations.is_empty(),
            "Found raw Command::new( in production sources; use process_util::background_*_command:\n{}",
            violations.join("\n")
        );
    }
}
