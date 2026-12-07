use parking_lot::Mutex;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock,
    },
    thread,
    time::{Duration, Instant},
};

pub type Result<T> = std::result::Result<T, String>;
pub type Process = Arc<Mutex<Child>>;
const OUTPUT_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub executable: String,
    pub config_path: String,
    pub download_directory: String,
    pub theme: Theme,
    pub language: Language,
    pub auto_show_transfers: bool,
    pub concurrency: u8,
    pub files_per_job: u8,
    pub bandwidth_kib: u32,
    pub network_bind: String,
    pub retries: u8,
    pub timeout_seconds: u32,
    pub drive_chunk_mib: u16,
    pub notifications: bool,
    pub prioritize_transfers: bool,
    pub preview_thumbnails: bool,
    pub preview_cache_mib: u8,
    #[serde(rename = "googleProfilePhoto", skip_serializing)]
    legacy_google_profile_photo: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Light,
    Dark,
    #[default]
    System,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    En,
    Id,
    #[default]
    System,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            executable: String::new(),
            config_path: String::new(),
            download_directory: String::new(),
            theme: Theme::System,
            language: Language::System,
            auto_show_transfers: true,
            concurrency: 2,
            files_per_job: 4,
            bandwidth_kib: 0,
            network_bind: String::new(),
            retries: 3,
            timeout_seconds: 60,
            drive_chunk_mib: 32,
            notifications: true,
            prioritize_transfers: true,
            preview_thumbnails: true,
            preview_cache_mib: 8,
            legacy_google_profile_photo: None,
        }
    }
}

impl Settings {
    pub fn used_legacy_default(&self) -> bool {
        self.config_path.is_empty() && self.legacy_google_profile_photo.is_some()
    }

    pub fn validate(&self) -> Result<()> {
        if !(1..=8).contains(&self.concurrency)
            || !(1..=16).contains(&self.files_per_job)
            || self.bandwidth_kib > 10_485_760
            || !(1..=10).contains(&self.retries)
            || !(5..=600).contains(&self.timeout_seconds)
            || ![8, 16, 32, 64, 128, 256].contains(&self.drive_chunk_mib)
        {
            return Err("A transfer setting is outside its allowed range.".into());
        }
        let mut network_addresses = std::collections::HashSet::new();

        for address in self.network_bind.split(',').filter(|_| {
            !self.network_bind.is_empty() && self.network_bind != "auto"
        }) {
            let ip = address.trim()
                .parse::<std::net::Ipv4Addr>()
                .map_err(|_| "Enter valid IPv4 addresses separated by commas.")?;

            if !network_addresses.insert(ip) {
                return Err("Duplicate network adapter address.".into());
            }

            if network_addresses.len() > 8 {
                return Err("Select at most eight network addresses.".into());
            }

            if ip.is_unspecified()
                || ip.is_loopback()
                || ip.is_multicast()
                || ip.is_broadcast()
            {
                return Err("Choose a valid network adapter IPv4 address.".into());
            }
        }
        if self.preview_cache_mib > 64 {
            return Err("Preview cache must be between 0 and 64 MiB.".into());
        }
        if !self.executable.is_empty() {
            let path = local_path(&self.executable)?;
            if !path.is_file()
                || (cfg!(windows)
                    && !path
                        .extension()
                        .is_some_and(|x| x.eq_ignore_ascii_case("exe")))
            {
                return Err("Choose an existing Rclone executable.".into());
            }
        }
        if !self.config_path.is_empty() {
            let path = local_path(&self.config_path)?;
            if path.file_name().is_none()
                || !(path.is_file() || (!path.exists() && path.parent().is_some_and(Path::is_dir)))
            {
                return Err(
                    "Choose an existing Rclone config file or a new path in an existing folder."
                        .into(),
                );
            }
        }
        if !self.download_directory.is_empty() && !local_path(&self.download_directory)?.is_dir() {
            return Err("Choose an existing download folder.".into());
        }
        Ok(())
    }
}

pub fn local_path(value: &str) -> Result<PathBuf> {
    let path = Path::new(value);
    if value.len() > 32_768
        || value.chars().any(char::is_control)
        || !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("An absolute local path is required.".into());
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        if !matches!(path.components().next(), Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::UNC(_, _)))
            || value.get(2..).is_some_and(|part| part.contains(':'))
        {
            return Err("Windows device paths and alternate data streams are unsupported.".into());
        }
        for component in path.components() {
            if let Component::Normal(name) = component {
                let name = name.to_string_lossy();
                let stem = name
                    .split('.')
                    .next()
                    .unwrap_or_default()
                    .trim_end()
                    .to_ascii_uppercase();
                if name.ends_with([' ', '.'])
                    || matches!(
                        stem.as_str(),
                        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                    )
                    || ["COM", "LPT"].iter().any(|p| {
                        stem.strip_prefix(p).is_some_and(|n| {
                            (n.len() == 1 && n.as_bytes()[0].is_ascii_digit())
                                || matches!(n, "¹" | "²" | "³")
                        })
                    })
                    || name.contains(['<', '>', '"', '|', '?', '*'])
                {
                    return Err("The path contains an unsupported Windows file name.".into());
                }
            }
        }
    }
    Ok(path.to_owned())
}

pub fn remote_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 128
        || name.trim() != name
        || name.starts_with('-')
        || name == "."
        || name == ".."
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || " _-.+@".contains(c))
        || (cfg!(windows) && name.len() == 1 && name.as_bytes()[0].is_ascii_alphabetic())
    {
        return Err("Use a remote name with letters, numbers, spaces or one of _ - . + @.".into());
    }
    Ok(())
}

pub fn remote_path(path: &str, allow_root: bool) -> Result<()> {
    if path.is_empty() && allow_root {
        return Ok(());
    }
    if path.len() > 32_768
        || path.contains('\\')
        || path.chars().any(char::is_control)
        || path
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err("Invalid remote path.".into());
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Location {
    pub remote: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drive_id: Option<String>,
}

impl Location {
    pub fn target(&self, allow_root: bool) -> Result<String> {
        remote_name(&self.remote)?;
        remote_path(&self.path, allow_root)?;
        if let Some(id) = &self.drive_id {
            if id.is_empty()
                || id.len() > 128
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            {
                return Err("Invalid Shared Drive ID.".into());
            }
            Ok(format!(
                "{},team_drive={id},root_folder_id=:{}",
                self.remote, self.path
            ))
        } else {
            Ok(format!("{}:{}", self.remote, self.path))
        }
    }

    pub fn with_path(&self, path: String) -> Self {
        Self {
            path,
            ..self.clone()
        }
    }
}

#[derive(Clone)]
pub struct Engine {
    bundled: Option<PathBuf>,
    default_config: PathBuf,
    config_key: Arc<Mutex<Option<String>>>,
    qa_mode: bool,
    processes: Arc<Mutex<Vec<Process>>>,
    exiting: Arc<AtomicBool>,
    resolved: Arc<Mutex<Option<Resolved>>>,
}

struct Resolved {
    preference: String,
    path: PathBuf,
    version: String,
    checked: Instant,
}

impl Engine {
    pub fn new(bundled: Option<PathBuf>, default_config: PathBuf, qa_mode: bool) -> Self {
        let config_key = read_json::<Vec<u8>>(&default_config.with_extension("dpapi.json"))
            .ok()
            .and_then(|bytes| crate::local_secrets::transform(&bytes, false).ok())
            .and_then(|bytes| String::from_utf8(bytes).ok());
        Self {
            bundled,
            default_config,
            config_key: Arc::new(Mutex::new(config_key)),
            qa_mode,
            processes: Default::default(),
            exiting: Default::default(),
            resolved: Default::default(),
        }
    }

    pub fn qa_mode(&self) -> bool {
        self.qa_mode
    }

    fn fallback_candidates(&self) -> Vec<PathBuf> {
        let exe = if cfg!(windows) {
            "rclone.exe"
        } else {
            "rclone"
        };
        let mut paths = Vec::new();
        paths.extend(
            env::var_os("PATH")
                .iter()
                .flat_map(env::split_paths)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(exe)),
        );
        #[cfg(windows)]
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let winget = PathBuf::from(local).join("Microsoft").join("WinGet");
            paths.push(winget.join("Links").join(exe));
            let mut packages: Vec<_> = fs::read_dir(winget.join("Packages"))
                .into_iter()
                .flatten()
                .flatten()
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("Rclone.Rclone_")
                })
                .collect();
            packages.sort_by_key(|item| item.file_name());
            for package in packages.into_iter().rev() {
                paths.push(package.path().join(exe));
                if let Ok(children) = fs::read_dir(package.path()) {
                    paths.extend(children.flatten().map(|entry| entry.path().join(exe)));
                }
            }
        }
        paths
    }

    pub fn resolve(&self, settings: &Settings) -> Result<(PathBuf, String)> {
        // Startup requests can arrive together. Resolve once while they share the cache.
        let mut resolved = self.resolved.lock();
        if let Some(cached) = resolved.as_ref() {
            if cached.preference == settings.executable
                && cached.path.is_file()
                && cached.checked.elapsed() < Duration::from_secs(15)
            {
                return Ok((cached.path.clone(), cached.version.clone()));
            }
        }
        let preferred = if settings.executable.is_empty() {
            self.bundled.clone()
        } else {
            Some(local_path(&settings.executable)?)
        };
        let fallbacks = std::iter::once_with(|| {
            if settings.executable.is_empty() {
                self.fallback_candidates()
            } else {
                Vec::new()
            }
        })
        .flatten();
        for path in preferred
            .into_iter()
            .chain(fallbacks)
            .filter(|path| path.is_file())
        {
            let mut command = hidden_command(&path);
            command.arg("version").env_remove("RCLONE_CONFIG");
            if let Ok(bytes) = self.capture(command, Duration::from_secs(5), 64 * 1024, false) {
                let version = String::from_utf8_lossy(&bytes);
                if let Some(line) = version
                    .lines()
                    .next()
                    .filter(|line| line.starts_with("rclone v"))
                {
                    let version = line.to_owned();
                    *resolved = Some(Resolved {
                        preference: settings.executable.clone(),
                        path: path.clone(),
                        version: version.clone(),
                        checked: Instant::now(),
                    });
                    return Ok((path, version));
                }
            }
        }
        Err("Rclone executable could not be started. Choose rclone.exe in Settings or install Rclone.".into())
    }

    pub fn command(&self, path: &Path, settings: &Settings) -> Command {
        let mut command = hidden_command(path);
        command
            .env_remove("RCLONE_LOG_FILE")
            .env_remove("RCLONE_DUMP")
            .env_remove("RCLONE_LOG_LEVEL")
            .env_remove("RCLONE_SYSLOG")
            .env_remove("RCLONE_WINDOWS_EVENT_LOG_LEVEL")
            .env_remove("RCLONE_PASSWORD_COMMAND");
        for key in std::env::vars_os().map(|(key, _)| key) {
            let upper = key.to_string_lossy().to_ascii_uppercase();
            if upper.starts_with("RCLONE_") && upper != "RCLONE_CONFIG_PASS" {
                command.env_remove(key);
            }
        }
        command.arg("--config").arg(self.config_path(settings));
        if self.uses_managed_config(settings) {
            command.env_remove("RCLONE_CONFIG_PASS");
            if let Some(key) = self.config_key.lock().as_ref() {
                command.env("RCLONE_CONFIG_PASS", key);
            }
        }
        command.args([
            "--contimeout",
            &format!("{}s", settings.timeout_seconds.min(30)),
            "--timeout",
            &format!("{}s", settings.timeout_seconds),
            "--ask-password=false",
        ]);
        command
    }

    pub fn config_path<'a>(&'a self, settings: &'a Settings) -> &'a Path {
        if settings.config_path.is_empty() {
            &self.default_config
        } else {
            Path::new(&settings.config_path)
        }
    }

    pub fn legacy_config_path(&self, settings: &Settings) -> Option<String> {
        if !settings.used_legacy_default() || self.qa_mode || self.default_config.exists() {
            return None;
        }
        let (path, _) = self.resolve(settings).ok()?;
        // Use Rclone's built-in location discovery for an upgrade. The regular
        // engine always passes an explicit app or user-selected configuration.
        let mut command = hidden_command(&path);
        command
            .env_remove("RCLONE_CONFIG")
            .arg("config")
            .arg("paths");
        let output = self
            .capture(command, Duration::from_secs(5), 16 * 1024, true)
            .ok()?;
        let path = std::str::from_utf8(&output)
            .ok()?
            .lines()
            .find_map(|line| line.strip_prefix("Config file: "))?;
        local_path(path).ok()?.is_file().then(|| path.to_owned())
    }

    fn uses_managed_config(&self, settings: &Settings) -> bool {
        settings.config_path.is_empty() || self.config_path(settings) == self.default_config
    }

    pub fn allows_google_credentials(&self, settings: &Settings) -> Result<()> {
        if self.uses_managed_config(settings) || encrypted_config(self.config_path(settings))? {
            Ok(())
        } else {
            Err("Use the app's default configuration to securely connect Google Drive.".into())
        }
    }

    // Called under the account configuration lock, before passing a token to Rclone.
    pub fn protect_managed_config(&self, settings: &Settings) -> Result<()> {
        self.allows_google_credentials(settings)?;
        if !self.uses_managed_config(settings) {
            return Ok(());
        }
        let key_path = self.default_config.with_extension("dpapi.json");
        let password = {
            let mut key = self.config_key.lock();
            if key.is_none() {
                if key_path.exists() {
                    return Err("Windows could not unlock the app's account configuration.".into());
                }
                let password = crate::google::random_key()?;
                write_json(
                    &key_path,
                    &crate::local_secrets::transform(password.as_bytes(), true)?,
                )?;
                *key = Some(password);
            }
            key.clone()
                .ok_or("Windows could not unlock the app's account configuration.")?
        };
        if encrypted_config(&self.default_config)? {
            return Ok(());
        }
        let (path, _) = self.resolve(settings)?;
        let mut command = self.command(&path, settings);
        command.args(["config", "encryption", "set"]);
        let (process, stdout, stderr) = self.spawn_with_input(
            command,
            Some(format!("{password}\n{password}\n").as_bytes()),
        )?;
        let out = thread::spawn(move || read_capped(stdout, 16 * 1024));
        let err = thread::spawn(move || read_capped(stderr, 16 * 1024));
        let status = self.wait(&process, Some(Duration::from_secs(10)));
        let _ = out.join();
        let _ = err.join();
        if !status?.success() {
            return Err("Rclone could not protect the app's account configuration.".into());
        }
        self.capture_args(settings, &["listremotes", "--json"], true)?;
        Ok(())
    }

    pub fn capture_args(
        &self,
        settings: &Settings,
        args: &[&str],
        sensitive: bool,
    ) -> Result<Vec<u8>> {
        let (path, _) = self.resolve(settings)?;
        let mut command = self.command(&path, settings);
        command.args(args);
        self.capture(
            command,
            Duration::from_secs(u64::from(settings.timeout_seconds) + 15),
            OUTPUT_LIMIT,
            sensitive,
        )
    }

    pub fn json<T: DeserializeOwned>(&self, settings: &Settings, args: &[&str]) -> Result<T> {
        let bytes = self.capture_args(settings, args, false)?;
        serde_json::from_slice(&bytes)
            .map_err(|_| "Rclone returned an unexpected JSON response.".into())
    }

    pub fn spawn(
        &self,
        command: Command,
    ) -> Result<(
        Process,
        std::process::ChildStdout,
        std::process::ChildStderr,
    )> {
        self.spawn_with_input(command, None)
    }

    fn spawn_with_input(
        &self,
        mut command: Command,
        input: Option<&[u8]>,
    ) -> Result<(
        Process,
        std::process::ChildStdout,
        std::process::ChildStderr,
    )> {
        let mut processes = self.processes.lock();
        if self.exiting.load(Ordering::Relaxed) {
            return Err("The application is shutting down.".into());
        }
        let mut child = command
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("Cannot start Rclone: {error}"))?;
        if let Some(input) = input {
            let written = child
                .stdin
                .take()
                .is_some_and(|mut stream| stream.write_all(input).is_ok());
            if !written {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Could not initialize protected Rclone configuration.".into());
            }
        }
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let shared = Arc::new(Mutex::new(child));
        processes.push(shared.clone());
        Ok((shared, stdout, stderr))
    }

    pub fn wait(&self, process: &Process, timeout: Option<Duration>) -> Result<ExitStatus> {
        let started = Instant::now();
        let result = loop {
            let status = process.lock().try_wait();
            match status {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => {}
                Err(error) => {
                    terminate(process);
                    break Err(format!("Could not wait for Rclone: {error}"));
                }
            }
            if timeout.is_some_and(|limit| started.elapsed() >= limit) {
                terminate(process);
                let _ = process.lock().wait();
                break Err("Rclone did not respond before the operation timed out.".into());
            }
            thread::sleep(Duration::from_millis(40));
        };
        self.processes
            .lock()
            .retain(|entry| !Arc::ptr_eq(entry, process));
        result
    }

    pub fn capture(
        &self,
        command: Command,
        timeout: Duration,
        max_bytes: usize,
        sensitive: bool,
    ) -> Result<Vec<u8>> {
        self.capture_inner(command, timeout, max_bytes, sensitive, false)?
            .ok_or_else(|| "Rclone did not return output.".into())
    }

    pub fn stat(
        &self,
        settings: &Settings,
        executable: &Path,
        target: &str,
    ) -> Result<Option<crate::files::FileItem>> {
        let mut command = self.command(executable, settings);
        command.args(["lsjson", "--stat", "--", target]);
        self.capture_inner(
            command,
            Duration::from_secs(u64::from(settings.timeout_seconds) + 15),
            256 * 1024,
            false,
            true,
        )?
        .map(|bytes| {
            serde_json::from_slice(&bytes)
                .map_err(|_| "Rclone returned an invalid file stat.".into())
        })
        .transpose()
    }

    fn capture_inner(
        &self,
        command: Command,
        timeout: Duration,
        max_bytes: usize,
        sensitive: bool,
        missing_ok: bool,
    ) -> Result<Option<Vec<u8>>> {
        let (process, out, err) = self.spawn(command)?;
        let stdout = thread::spawn(move || read_capped(out, max_bytes));
        let stderr = thread::spawn(move || read_capped(err, 32 * 1024));
        let status = self.wait(&process, Some(timeout));
        let output = stdout.join().map_err(|_| "Rclone output reader failed.")?;
        let errors = stderr
            .join()
            .ok()
            .and_then(std::result::Result::ok)
            .unwrap_or_default();
        let status = status?;
        if !status.success() {
            if missing_ok && matches!(status.code(), Some(3 | 4)) {
                return Ok(None);
            }
            return Err(if sensitive {
                "Rclone could not complete the authentication or read the protected configuration."
                    .into()
            } else {
                process_error(&errors, status)
            });
        }
        output
            .map(Some)
            .map_err(|error| format!("Could not read Rclone output: {error}"))
    }

    pub fn shutdown(&self) {
        self.exiting.store(true, Ordering::Relaxed);
        for process in &*self.processes.lock() {
            terminate(process);
        }
    }

    pub fn is_shutting_down(&self) -> bool {
        self.exiting.load(Ordering::Relaxed)
    }
}

fn encrypted_config(path: &Path) -> Result<bool> {
    match fs::File::open(path) {
        Ok(file) => {
            let mut prefix = Vec::new();
            file.take(1024)
                .read_to_end(&mut prefix)
                .map_err(|_| "Could not check account configuration protection.")?;
            Ok(prefix
                .split(|byte| *byte == b'\n')
                .any(|line| matches!(line, b"RCLONE_ENCRYPT_V0:" | b"RCLONE_ENCRYPT_V0:\r")))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err("Could not check account configuration protection.".into()),
    }
}

fn read_capped(mut stream: impl Read, limit: usize) -> io::Result<Vec<u8>> {
    let mut data = Vec::new();
    (&mut stream)
        .take(limit as u64 + 1)
        .read_to_end(&mut data)?;
    if data.len() > limit {
        io::copy(&mut stream, &mut io::sink())?;
        return Err(io::Error::other("output exceeds the allowed size"));
    }
    Ok(data)
}

pub fn terminate(process: &Process) {
    let _ = process.lock().kill();
}

pub fn hidden_command(path: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

pub fn sanitize(message: &str) -> String {
    static SENSITIVE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
        r#"(?i)access[_ -]?token|refresh[_ -]?token|id[_ -]?token|client[_ -]?secret|private[_ -]?key|secret[_ -]?access[_ -]?key|bearer\s|authorization\s*[:=]|oauth2?:|ya29\.|(?:[?&]|\b)(?:code|state|signature|sig|password|token|x-amz-[a-z-]+)=|"(?:password|token|secret)"\s*:|://[^/\s]+@"#
    ).expect("valid pattern")
    });
    if SENSITIVE.is_match(message) {
        let lower = message.to_ascii_lowercase();
        if lower.contains("invalid_grant")
            || lower.contains("invalid_client")
            || lower.contains("oauth")
        {
            return "Authentication failed. Reconnect this remote from Accounts.".into();
        }
        return "Rclone returned a diagnostic containing protected information.".into();
    }
    message
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .take(800)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn process_error(bytes: &[u8], status: ExitStatus) -> String {
    let output = String::from_utf8_lossy(bytes);
    let detail = sanitize(
        output
            .lines()
            .rfind(|line| !line.trim().is_empty())
            .unwrap_or_default(),
    );
    if detail.is_empty() {
        format!("Rclone exited with {status}.")
    } else {
        detail
    }
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    if file.metadata().map_err(|e| e.to_string())?.len() > OUTPUT_LIMIT as u64 {
        return Err("Stored application data exceeds its size limit.".into());
    }
    serde_json::from_reader(io::BufReader::new(file)).map_err(|e| e.to_string())
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    use std::io::Write;
    let temporary = path.with_extension("json.tmp");
    let mut file = fs::File::create(&temporary).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut file, value).map_err(|e| e.to_string())?;
    file.flush()
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string())?;
    drop(file);
    fs::rename(&temporary, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_upload_chunk_sizes_validate_without_changing_the_default() {
        assert_eq!(Settings::default().drive_chunk_mib, 32);
        assert_eq!(Settings::default().bandwidth_kib, 0);
        for drive_chunk_mib in [8, 16, 32, 64, 128, 256] {
            assert!(Settings {
                drive_chunk_mib,
                ..Settings::default()
            }
            .validate()
            .is_ok());
        }
        assert!(Settings {
            drive_chunk_mib: 12,
            ..Settings::default()
        }
        .validate()
        .is_err());
    }

    #[test]
    fn location_builds_explicit_drive_overrides_and_rejects_remote_syntax() {
        let mut location = Location {
            remote: "Cloud @ Work".into(),
            path: "Reports/2026.csv".into(),
            drive_id: Some("0Ab-c_12".into()),
        };
        assert_eq!(
            location.target(false).unwrap(),
            "Cloud @ Work,team_drive=0Ab-c_12,root_folder_id=:Reports/2026.csv"
        );
        location.path = "Reports/../private".into();
        assert!(location.target(false).is_err());
        location.path = "file.txt".into();
        location.drive_id = Some("id,backend=local".into());
        assert!(location.target(false).is_err());
        location.drive_id = None;
        location.remote = ":local".into();
        assert!(location.target(false).is_err());
    }

    #[test]
    fn diagnostics_do_not_return_oauth_material() {
        assert!(
            !sanitize("oauth2: invalid_grant refresh_token sample-secret")
                .contains("sample-secret")
        );
        assert!(!sanitize("https://example.com/?code=sample-secret").contains("sample-secret"));
        assert_eq!(sanitize("connection refused"), "connection refused");
    }

    #[test]
    fn settings_distinguish_legacy_implicit_and_explicit_profiles() {
        let implicit: Settings = serde_json::from_str(r#"{"googleProfilePhoto":false}"#).unwrap();
        let explicit: Settings = serde_json::from_str(
            r#"{"googleProfilePhoto":true,"configPath":"C:/example/rclone.conf"}"#,
        )
        .unwrap();
        assert!(implicit.used_legacy_default());
        assert!(!explicit.used_legacy_default());
        assert!(!Settings::default().used_legacy_default());
        assert!(!serde_json::to_string(&implicit)
            .unwrap()
            .contains("googleProfilePhoto"));
    }
}
