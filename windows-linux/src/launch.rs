//! Launch installed applications without making app discovery part of the
//! accessibility adapters. The default route asks the OS not to activate the
//! new process; callers must explicitly request foreground activation.

use crate::deep::ResourceTarget;
use crate::platform::{DesktopError, Result};

#[cfg(windows)]
pub fn open(app: &str, activate: bool) -> Result<String> {
    use windows::Win32::UI::Shell::{SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, ShellExecuteExW};
    use windows::Win32::UI::WindowsAndMessaging::{SW_SHOWNOACTIVATE, SW_SHOWNORMAL};
    use windows::core::PCWSTR;

    let mut file: Vec<u16> = app.encode_utf16().chain(std::iter::once(0)).collect();
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC,
        lpFile: PCWSTR(file.as_mut_ptr()),
        nShow: if activate {
            SW_SHOWNORMAL.0
        } else {
            SW_SHOWNOACTIVATE.0
        },
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut info) }
        .map_err(|error| DesktopError::new(format!("could not open {app}: {error}")))?;
    Ok(format!(
        "opened {app} {}",
        if activate {
            "and activated it"
        } else {
            "in the background"
        }
    ))
}

#[cfg(target_os = "linux")]
pub fn open(app: &str, activate: bool) -> Result<String> {
    use std::path::Path;
    use std::process::{Command, Stdio};

    // Desktop launchers are free to focus a new window, and neither XDG nor
    // gtk-launch offers a portable no-activation contract. Strict mode fails
    // closed instead of making a promise the compositor may break.
    if crate::identity::background_only() {
        return Err(crate::platform::foreground_required(
            "open a new app on Linux",
        ));
    }

    let mut command = if Path::new(app).exists() || app.contains('/') {
        Command::new(app)
    } else {
        let mut command = Command::new("gtk-launch");
        command.arg(app);
        command
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
        .spawn()
        .map_err(|error| DesktopError::new(format!("could not open {app}: {error}")))?;
    let mode = if activate {
        "(the desktop may activate its first window)"
    } else {
        "in the background when supported by the desktop"
    };
    Ok(format!("opened {app} {mode}"))
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn open(app: &str, _activate: bool) -> Result<String> {
    Err(DesktopError::new(format!(
        "open_app is implemented by the native Windows/Linux server; cannot open {app} on this build target"
    )))
}

/// The success text of `open_resource`.
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
pub fn describe_opened(resource: &str, app: Option<&str>, activate: bool) -> String {
    match (app, activate) {
        (Some(app), true) => format!("opened {resource} in {app} and activated it"),
        (None, true) => format!("opened {resource} with the default app and activated it"),
        (Some(app), false) => format!("opened {resource} in {app}"),
        (None, false) => format!("opened {resource} with the default app in the background"),
    }
}

/// Open a URL or an existing path (already checked by `deep::resolve_resource`)
/// in `app`, or in the default handler when `app` is `None`.
#[cfg(windows)]
pub fn open_resource(resource: &str, app: Option<&str>, activate: bool) -> Result<String> {
    use windows::Win32::UI::Shell::{SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, ShellExecuteExW};
    use windows::Win32::UI::WindowsAndMessaging::{SW_SHOWNOACTIVATE, SW_SHOWNORMAL};
    use windows::core::PCWSTR;

    let wide = |text: &str| -> Vec<u16> { text.encode_utf16().chain(std::iter::once(0)).collect() };
    // With an app, the resource is its one argument, quoted so spaces and `&`
    // in it survive the command line. Paths cannot hold `"`; a URL that does
    // is escaped so it cannot end the argument early.
    let (file, parameters) = match app {
        Some(app) => (
            wide(app),
            Some(wide(&format!("\"{}\"", resource.replace('"', "%22")))),
        ),
        None => (wide(resource), None),
    };
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC,
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: parameters
            .as_ref()
            .map_or(PCWSTR::null(), |parameters| PCWSTR(parameters.as_ptr())),
        nShow: if activate {
            SW_SHOWNORMAL.0
        } else {
            SW_SHOWNOACTIVATE.0
        },
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut info) }
        .map_err(|error| DesktopError::new(format!("could not open {resource}: {error}")))?;
    Ok(describe_opened(resource, app, activate))
}

#[cfg(target_os = "linux")]
pub fn open_resource(resource: &str, app: Option<&str>, activate: bool) -> Result<String> {
    use std::path::Path;
    use std::process::{Command, Stdio};

    // Same reason as `open`: xdg-open and desktop launchers may focus the
    // window they open, so strict mode fails closed.
    if crate::identity::background_only() {
        return Err(crate::platform::foreground_required(
            "open a URL or file on Linux",
        ));
    }
    let mut command = match app {
        Some(app) if Path::new(app).exists() || app.contains('/') => Command::new(app),
        Some(app) => {
            let mut command = Command::new("gtk-launch");
            command.arg(app);
            command
        }
        None => Command::new("xdg-open"),
    };
    command
        .arg(resource)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
        .spawn()
        .map_err(|error| DesktopError::new(format!("could not open {resource}: {error}")))?;
    Ok(describe_opened(resource, app, activate))
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn open_resource(resource: &str, _app: Option<&str>, _activate: bool) -> Result<String> {
    Err(DesktopError::new(format!(
        "unsupported: open_resource is implemented by the native Windows/Linux server; cannot open {resource} on this build target"
    )))
}

/// A URL's scheme, lowercased.
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
fn scheme_of(url: &str) -> String {
    url.split(':')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
}

/// The name of the app that opens `target` by default, for the app policy,
/// when the system says.
#[cfg(windows)]
pub fn default_handler(target: &ResourceTarget) -> Option<String> {
    use windows::Win32::UI::Shell::{ASSOCF_NONE, ASSOCSTR_FRIENDLYAPPNAME, AssocQueryStringW};
    use windows::core::{PCWSTR, PWSTR};

    // A URL is looked up by its scheme ("https"), a file by its extension
    // (".pdf"); a folder opens in Explorer.
    let key = match target {
        ResourceTarget::Web { url, .. } => scheme_of(url),
        ResourceTarget::File { path } => {
            let extension = std::path::Path::new(path).extension()?.to_str()?;
            format!(".{extension}")
        }
    };
    let key: Vec<u16> = key.encode_utf16().chain(std::iter::once(0)).collect();
    let mut buffer = vec![0u16; 512];
    let mut length = buffer.len() as u32;
    let status = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            ASSOCSTR_FRIENDLYAPPNAME,
            PCWSTR(key.as_ptr()),
            PCWSTR::null(),
            Some(PWSTR(buffer.as_mut_ptr())),
            &mut length,
        )
    };
    if !status.is_ok() {
        return None;
    }
    let end = buffer
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(buffer.len());
    let name = String::from_utf16_lossy(&buffer[..end]).trim().to_string();
    (!name.is_empty()).then_some(name)
}

#[cfg(target_os = "linux")]
pub fn default_handler(target: &ResourceTarget) -> Option<String> {
    use std::process::Command;

    let query = |args: &[&str]| -> Option<String> {
        let output = Command::new("xdg-mime").args(args).output().ok()?;
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        (output.status.success() && !text.is_empty()).then_some(text)
    };
    let mime = match target {
        ResourceTarget::Web { url, .. } => format!("x-scheme-handler/{}", scheme_of(url)),
        ResourceTarget::File { path } => query(&["query", "filetype", path])?,
    };
    let desktop = query(&["query", "default", &mime])?;
    Some(
        desktop
            .strip_suffix(".desktop")
            .unwrap_or(&desktop)
            .to_string(),
    )
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn default_handler(_target: &ResourceTarget) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::{describe_opened, scheme_of};

    #[test]
    fn schemes_are_lowercased() {
        assert_eq!(scheme_of("HTTPS://a.example"), "https");
        assert_eq!(scheme_of("mailto:a@b"), "mailto");
    }

    #[test]
    fn opened_text_names_the_app_or_the_default() {
        assert_eq!(
            describe_opened("https://a.example", Some("Firefox"), false),
            "opened https://a.example in Firefox"
        );
        assert_eq!(
            describe_opened("/tmp/x.pdf", None, false),
            "opened /tmp/x.pdf with the default app in the background"
        );
        assert_eq!(
            describe_opened("/tmp", Some("Files"), true),
            "opened /tmp in Files and activated it"
        );
    }
}
