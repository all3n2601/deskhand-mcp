//! Registering the native-messaging host with a browser: one small JSON manifest per browser.
//! The host name is `dev.deskhand.engine`, distinct from any other deskhand/munim host, so
//! installing never overwrites another tool's registration.
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub const HOST_NAME: &str = "dev.deskhand.engine";

/// The Chrome extension id, fixed by the public `key` in `extension/manifest.chrome.json`
/// (checked by `extension/test/id.mjs`). Chromium browsers load the unpacked extension under this id.
pub const CHROME_EXTENSION_ID: &str = "fakedaknbclodkmheppfhhbnnobmlmhd";
/// The id the Chrome Web Store gave the published extension (the store assigns its own; the upload has no `key`). Whoever holds this
/// id can drive the user's browser through the host, so it is only ever the project's own listing:
/// <https://chromewebstore.google.com/detail/deskhand-browser-bridge/cmapicgiebjcmapmakocilhhgmehhncp>.
pub const CHROME_STORE_EXTENSION_ID: &str = "cmapicgiebjcmapmakocilhhgmehhncp";
/// The Firefox add-on id from `extension/manifest.firefox.json`.
pub const FIREFOX_EXTENSION_ID: &str = "deskhand-bridge@deskhand.dev";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Browser {
    Chrome,
    Chromium,
    /// Firefox and Firefox-based browsers that read Mozilla's directory (Zen does).
    Firefox,
}

impl Browser {
    pub fn parse(s: &str) -> Option<Self> {
        match s { "chrome" => Some(Self::Chrome), "chromium" => Some(Self::Chromium), "firefox" | "zen" => Some(Self::Firefox), _ => None }
    }

    /// The extension ids that are this project's for this browser: loaded unpacked, and from the Chrome Web Store.
    pub fn default_extension_ids(self) -> &'static [&'static str] {
        if self.is_chromium_family() { &[CHROME_EXTENSION_ID, CHROME_STORE_EXTENSION_ID] } else { &[FIREFOX_EXTENSION_ID] }
    }

    fn is_chromium_family(self) -> bool { !matches!(self, Self::Firefox) }

    /// Where this browser looks for native-messaging manifests.
    /// On Windows Chrome and Firefox read a registry value, not a directory; this is
    /// only where we store the JSON file the registry points at.
    pub fn manifest_dir(self) -> Option<PathBuf> {
        if cfg!(windows) {
            let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).or_else(|| {
                std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join("AppData").join("Local"))
            })?;
            return Some(base.join("deskhand").join("NativeMessagingHosts"));
        }
        let home = PathBuf::from(std::env::var_os("HOME")?);
        Some(if cfg!(target_os = "macos") {
            let base = home.join("Library/Application Support");
            match self {
                Self::Chrome => base.join("Google/Chrome/NativeMessagingHosts"),
                Self::Chromium => base.join("Chromium/NativeMessagingHosts"),
                Self::Firefox => base.join("Mozilla/NativeMessagingHosts"),
            }
        } else {
            match self {
                Self::Chrome => home.join(".config/google-chrome/NativeMessagingHosts"),
                Self::Chromium => home.join(".config/chromium/NativeMessagingHosts"),
                Self::Firefox => home.join(".mozilla/native-messaging-hosts"),
            }
        })
    }
}

/// The manifest. Chromium browsers name the allowed extensions by id (`chrome-extension://ID/`);
/// Firefox by the add-on id from its manifest. An empty list is refused: a host any extension
/// could talk to would let any installed extension drive the user's apps.
pub fn manifest(browser: Browser, host_path: &Path, extension_ids: &[String]) -> Result<Value, String> {
    if extension_ids.is_empty() {
        return Err("at least one extension id is required".into());
    }
    for id in extension_ids {
        if id.is_empty() || id.contains('"') || id.contains('/') || id.contains('*') || id.contains(char::is_whitespace) {
            return Err(format!("invalid extension id {id:?}"));
        }
    }
    let path = host_path.to_str().ok_or("host path is not valid UTF-8")?;
    let mut m = json!({
        "name": HOST_NAME,
        "description": "deskhand browser bridge",
        "path": path,
        "type": "stdio",
    });
    if browser.is_chromium_family() {
        m["allowed_origins"] = extension_ids.iter().map(|id| format!("chrome-extension://{id}/")).collect::<Vec<_>>().into();
    } else {
        m["allowed_extensions"] = extension_ids.to_vec().into();
    }
    Ok(m)
}

/// Where the host binary is installed: a per-user data directory that no OS privacy
/// protection guards. (macOS blocks a process the browser launches from reading `~/Desktop`,
/// `~/Documents` or `~/Downloads`, so a host left in a build directory under one of those hangs
/// forever waiting on a permission prompt nobody can see.)
pub fn default_host_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).or_else(|| {
            std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join("AppData").join("Local"))
        })?;
        return Some(base.join("deskhand").join("bin"));
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    Some(if cfg!(target_os = "macos") {
        home.join("Library/Application Support/deskhand/bin")
    } else {
        std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".local/share")).join("deskhand/bin")
    })
}

/// Copy `src` into `dest_dir` (replacing any earlier copy) and return the new path. The copy is
/// written under a temporary name and renamed into place, so a browser never sees a half-written host.
pub fn copy_host(src: &Path, dest_dir: &Path) -> Result<PathBuf, String> {
    let name = src.file_name().ok_or("host path has no file name")?;
    std::fs::create_dir_all(dest_dir).map_err(|e| format!("cannot create {}: {e}", dest_dir.display()))?;
    let dest = dest_dir.join(name);
    let tmp = dest_dir.join(format!(".{}.tmp", name.to_string_lossy()));
    std::fs::copy(src, &tmp).map_err(|e| format!("cannot copy the host binary: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, &dest).map_err(|e| format!("cannot install the host binary: {e}"))?;
    Ok(dest)
}

/// Write the manifest into `dir`, returning its path. Refuses a relative host path
/// (browsers require an absolute one) and a missing host binary.
pub fn install(browser: Browser, host_path: &Path, extension_ids: &[String], dir: &Path) -> Result<PathBuf, String> {
    if !host_path.is_absolute() {
        return Err("the host path must be absolute".into());
    }
    if !host_path.is_file() {
        return Err(format!("host binary not found at {}", host_path.display()));
    }
    let m = manifest(browser, host_path, extension_ids)?;
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let file = dir.join(format!("{HOST_NAME}.json"));
    std::fs::write(&file, serde_json::to_string_pretty(&m).unwrap_or_default() + "\n")
        .map_err(|e| format!("cannot write {}: {e}", file.display()))?;
    #[cfg(windows)]
    register_host(browser, &file)?;
    Ok(file)
}

/// Remove our manifest from `dir`. Only ever touches `dev.deskhand.engine.json`.
/// On Windows, also removes this browser's native-messaging registry value.
pub fn uninstall(browser: Browser, dir: &Path) -> Result<bool, String> {
    let file = dir.join(format!("{HOST_NAME}.json"));
    let file_removed = match std::fs::remove_file(&file) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(format!("cannot remove {}: {e}", file.display())),
    };
    #[cfg(windows)]
    let reg_removed = unregister_host(browser)?;
    #[cfg(not(windows))]
    let reg_removed = {
        let _ = browser;
        false
    };
    Ok(file_removed || reg_removed)
}

/// `HKCU\Software\<browser>\NativeMessagingHosts\dev.deskhand.engine`.
///
/// `DESKHAND_NMH_REGISTRY_ROOT` replaces the leading `Software` (for example `Software\DeskhandTest-1234`), so that every key
/// `install` and `uninstall` write or delete sits under a key of the caller's own and no browser reads it. The tests set it: without
/// it they would overwrite and delete the registration of the Chrome and Firefox the person who runs them actually uses.
#[cfg(windows)]
fn registry_path(browser: Browser) -> String {
    let base = std::env::var("DESKHAND_NMH_REGISTRY_ROOT").ok().filter(|b| !b.is_empty()).unwrap_or_else(|| "Software".to_string());
    let root = match browser {
        Browser::Chrome => r"Google\Chrome\NativeMessagingHosts",
        Browser::Chromium => r"Chromium\NativeMessagingHosts",
        Browser::Firefox => r"Mozilla\NativeMessagingHosts",
    };
    format!(r"{base}\{root}\{HOST_NAME}")
}

/// Point the browser's native-messaging key at `manifest_file`. The value is the
/// default (unnamed) `REG_SZ`, which is what Chrome and Firefox read.
#[cfg(windows)]
fn register_host(browser: Browser, manifest_file: &Path) -> Result<(), String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let path = manifest_file.to_str().ok_or("manifest path is not valid UTF-8")?;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu.create_subkey(registry_path(browser)).map_err(|e| format!("cannot create the native-messaging registry key: {e}"))?;
    key.set_value("", &path).map_err(|e| format!("cannot set the native-messaging registry value: {e}"))?;
    Ok(())
}

#[cfg(windows)]
#[cfg_attr(not(test), allow(dead_code))]
fn registered_host(browser: Browser) -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu.open_subkey(registry_path(browser)).ok()?;
    key.get_value("").ok()
}

/// Remove the key. `Ok(false)` when it was not there.
#[cfg(windows)]
fn unregister_host(browser: Browser) -> Result<bool, String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    match hkcu.delete_subkey(registry_path(browser)) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("cannot remove the native-messaging registry key: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Moves the registry root to a key of this test process's own for the life of the guard and deletes that whole key afterwards:
    /// the real `HKCU\Software\Google\Chrome\NativeMessagingHosts` is neither read nor written.
    #[cfg(windows)]
    struct ThrowawayRegistry;

    #[cfg(windows)]
    impl ThrowawayRegistry {
        fn new() -> Self {
            std::env::set_var("DESKHAND_NMH_REGISTRY_ROOT", throwaway_registry_base());
            ThrowawayRegistry
        }
    }

    #[cfg(windows)]
    impl Drop for ThrowawayRegistry {
        fn drop(&mut self) {
            let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
            let _ = hkcu.delete_subkey_all(throwaway_registry_base());
        }
    }

    /// A registry key of this test process's own, never one a browser reads.
    #[cfg(windows)]
    fn throwaway_registry_base() -> String {
        format!(r"Software\DeskhandTest-{}", std::process::id())
    }

    /// String only: no registry key is read or written. `DESKHAND_NMH_REGISTRY_ROOT` moves every key `install` and `uninstall`
    /// touch off `HKCU\Software\Google\Chrome` (and Chromium, Mozilla), so a test, or a person trying the command out, cannot
    /// overwrite or delete the registration of the browser they actually use.
    #[cfg(windows)]
    #[test]
    fn the_native_messaging_registry_root_can_be_moved_off_the_real_keys() {
        let base = throwaway_registry_base();
        std::env::set_var("DESKHAND_NMH_REGISTRY_ROOT", &base);
        assert_eq!(registry_path(Browser::Chrome), format!(r"{base}\Google\Chrome\NativeMessagingHosts\{HOST_NAME}"));
        assert_eq!(registry_path(Browser::Chromium), format!(r"{base}\Chromium\NativeMessagingHosts\{HOST_NAME}"));
        assert_eq!(registry_path(Browser::Firefox), format!(r"{base}\Mozilla\NativeMessagingHosts\{HOST_NAME}"));
    }

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("dh-install-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn chromium_manifest_lists_origins_firefox_lists_extensions() {
        let ids = vec!["abcdefghijklmnopabcdefghijklmnop".to_string()];
        let c = manifest(Browser::Chrome, Path::new("/x/host"), &ids).unwrap();
        assert_eq!(c["name"], HOST_NAME);
        assert_eq!(c["type"], "stdio");
        assert_eq!(c["allowed_origins"][0], "chrome-extension://abcdefghijklmnopabcdefghijklmnop/");
        assert!(c.get("allowed_extensions").is_none());
        let f = manifest(Browser::Firefox, Path::new("/x/host"), &["deskhand@example.org".to_string()]).unwrap();
        assert_eq!(f["allowed_extensions"][0], "deskhand@example.org");
        assert!(f.get("allowed_origins").is_none());
    }

    #[test]
    fn an_open_or_malformed_allow_list_is_refused() {
        assert!(manifest(Browser::Chrome, Path::new("/x"), &[]).is_err());
        for bad in ["", "*", "a/b", "a b", "x\"y"] {
            assert!(manifest(Browser::Chrome, Path::new("/x"), &[bad.to_string()]).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn install_writes_only_our_manifest_and_uninstall_removes_only_it() {
        let dir = tmpdir("rw");
        std::fs::create_dir_all(&dir).unwrap();
        let other = dir.join("dev.deskhand.desktop.json");
        std::fs::write(&other, "someone else's host").unwrap();
        let host = std::env::current_exe().unwrap();
        // install() writes an HKCU key on Windows: a throwaway one, not the one Chrome reads.
        #[cfg(windows)]
        let _registry = ThrowawayRegistry::new();
        let file = install(Browser::Chrome, &host, &["id".to_string()], &dir).unwrap();
        assert_eq!(file.file_name().unwrap(), "dev.deskhand.engine.json");
        let m: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(m["path"], host.to_str().unwrap());
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "someone else's host");
        #[cfg(windows)]
        assert_eq!(registered_host(Browser::Chrome).as_deref(), file.to_str());
        assert!(uninstall(Browser::Chrome, &dir).unwrap());
        assert!(!uninstall(Browser::Chrome, &dir).unwrap(), "second uninstall is a no-op");
        #[cfg(windows)]
        assert!(registered_host(Browser::Chrome).is_none(), "the registry value goes with the manifest");
        assert!(other.exists(), "must not touch other manifests");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_refuses_relative_or_missing_host_paths() {
        let dir = tmpdir("bad");
        assert!(install(Browser::Chrome, Path::new("host"), &["id".into()], &dir).is_err());
        assert!(install(Browser::Chrome, Path::new("/definitely/not/here"), &["id".into()], &dir).is_err());
        assert!(!dir.exists(), "nothing is created on failure");
    }

    #[test]
    fn copy_host_replaces_atomically_and_keeps_it_executable() {
        let dir = tmpdir("copy");
        let src = std::env::current_exe().unwrap();
        let a = copy_host(&src, &dir).unwrap();
        assert_eq!(a.file_name(), src.file_name());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&a).unwrap().permissions().mode() & 0o777, 0o755);
        }
        assert_eq!(std::fs::read(&a).unwrap().len(), std::fs::read(&src).unwrap().len());
        let b = copy_host(&src, &dir).unwrap(); // a second install replaces the first
        assert_eq!(a, b);
        assert!(std::fs::read_dir(&dir).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".tmp")), "no temp files left");
        assert!(copy_host(Path::new("/definitely/not/here"), &dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_ids_are_well_formed() {
        for id in Browser::Chrome.default_extension_ids() {
            assert_eq!(id.len(), 32);
            assert!(id.chars().all(|c| ('a'..='p').contains(&c)), "chrome ids use a-p only");
        }
        for b in [Browser::Chrome, Browser::Firefox] {
            let ids: Vec<String> = b.default_extension_ids().iter().map(|s| s.to_string()).collect();
            assert!(manifest(b, Path::new("/x"), &ids).is_ok());
        }
    }

    #[test]
    fn zen_uses_the_firefox_flavour() {
        assert_eq!(Browser::parse("zen"), Some(Browser::Firefox));
        assert_eq!(Browser::parse("safari"), None);
    }
}
