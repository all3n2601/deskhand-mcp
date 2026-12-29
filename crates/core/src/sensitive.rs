//! Paths that hold keys, tokens, histories or a browser's own data. One list for what the agent may hand to a web page (an upload)
//! and what it may have an app open on the screen, where `read_tree` would show it (`open_resource`).
use std::path::{Component, Path};

/// Folders and files that hold keys, tokens, histories or a browser's own data, wherever they are. Compared without regard
/// to case (a case-insensitive disk would let `.SSH` through otherwise).
pub fn sensitive_path(p: &Path) -> bool {
    const DIRS: &[&str] = &[".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".gcloud", ".config", ".password-store", ".git", "keychains", ".mozilla", ".pki", ".terraform"];
    const FILES: &[&str] = &[".env", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".bash_history", ".zsh_history", ".psql_history", ".python_history", "credentials", "credentials.json", "token.json", "secrets.json", "login data", "cookies", "cookies.sqlite", "key4.db", "logins.json", "authorized_keys", "known_hosts", ".pgpass", ".my.cnf", ".vault-token", ".s3cfg", ".boto", ".htpasswd", "htpasswd", "master.passwd", "web data", "history", "terraform.tfstate"];
    const EXTS: &[&str] = &["pem", "key", "p12", "pfx", "keychain", "keychain-db", "kdbx", "kdb", "ppk", "jks", "pkcs12", "crt", "cer", "asc", "gpg", "pgp", "ovpn", "p8", "keystore", "tfstate", "tfvars"];
    let parts: Vec<String> = p.components().filter_map(|c| match c { Component::Normal(s) => Some(s.to_string_lossy().to_lowercase()), _ => None }).collect();
    let Some((name, dirs)) = parts.split_last() else { return false };
    if dirs.iter().any(|d| DIRS.contains(&d.as_str())) || DIRS.contains(&name.as_str()) { return true; }
    if FILES.contains(&name.as_str()) || name.starts_with(".env.") || name.starts_with("id_rsa") || name.starts_with("id_dsa") || name.starts_with("id_ecdsa") || name.starts_with("id_ed25519") { return true; }
    Path::new(name).extension().and_then(|e| e.to_str()).is_some_and(|e| EXTS.contains(&e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_credentials_histories_and_browser_data_are_sensitive_wherever_they_are() {
        for p in ["/home/u/.ssh/id_ed25519", "/Users/u/.aws/credentials", "/Users/u/.config/deskhand/policy.json", "/x/proj/.env", "/x/proj/.env.production", "/x/server.PEM", "/x/Library/Keychains/login.keychain-db", "/x/.SSH/config", "/x/Login Data", "/x/.git/config"] {
            assert!(sensitive_path(Path::new(p)), "{p}");
        }
        for p in ["/Users/u/Desktop/Resume/cv.pdf", "/Users/u/notes.txt", "/tmp/a/b.csv", "/Users/u/Documents/envelope.txt", "/Users/u/.gitignore", "/Users/u/proj/README.md"] {
            assert!(!sensitive_path(Path::new(p)), "{p}");
        }
        assert!(!sensitive_path(Path::new("")));
    }
}
