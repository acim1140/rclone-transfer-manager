use crate::{
    blocking,
    engine::{remote_name, Engine, Result, Settings},
    google, AppState,
};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{self, BufRead, BufReader},
    sync::{mpsc, Arc},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Manager, State};

#[derive(Clone, Deserialize, Serialize)]
pub struct Remote {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub source: String,
    #[serde(default)]
    pub description: String,
}

pub fn list(engine: &Engine, settings: &Settings) -> Result<Vec<Remote>> {
    let mut remotes: Vec<Remote> = engine.json(settings, &["listremotes", "--json"])?;
    remotes.retain(|item| {
        remote_name(&item.name).is_ok() && (engine.qa_mode() || !fixture(&item.name))
    });
    remotes.sort_by_cached_key(|item| item.name.to_lowercase());
    Ok(remotes)
}

pub fn find(engine: &Engine, settings: &Settings, name: &str) -> Result<Remote> {
    remote_name(name)?;
    list(engine, settings)?
        .into_iter()
        .find(|item| item.name == name)
        .ok_or_else(|| "This remote is missing from the active Rclone configuration.".into())
}

#[tauri::command]
pub async fn remotes(state: State<'_, Arc<AppState>>) -> Result<Vec<Remote>> {
    let app = state.inner().clone();
    blocking(move || list(&app.engine, &app.settings.lock().clone())).await
}

pub fn fixture(name: &str) -> bool {
    [
        "fixture-a",
        "fixture-b",
        "fixture-drive-options",
        "fixture-offline",
    ]
    .iter()
    .any(|candidate| name.eq_ignore_ascii_case(candidate))
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Identity {
    #[serde(default, alias = "displayName")]
    name: Option<String>,
    #[serde(default, alias = "emailAddress")]
    email: Option<String>,
    #[serde(default, alias = "photoLink")]
    photo: Option<String>,
    #[serde(default, alias = "permissionId")]
    permission_id: Option<String>,
}

impl Identity {
    fn validated(mut self) -> Self {
        self.photo = self.photo.filter(|value| {
            reqwest::Url::parse(value).is_ok_and(|url| {
                url.scheme() == "https"
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.port().is_none()
                    && url
                        .host_str()
                        .is_some_and(|host| host.ends_with(".googleusercontent.com"))
            })
        });
        self
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Quota {
    total: Option<u64>,
    used: Option<u64>,
    free: Option<i64>,
    other: Option<u64>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    identity: Option<Identity>,
    quota: Option<Quota>,
    quota_error: Option<String>,
    identity_error: Option<String>,
    unlimited: bool,
}

pub type IdentityCache = BTreeMap<String, Account>;

pub fn load_identities(directory: &std::path::Path) -> IdentityCache {
    crate::engine::read_json::<Vec<u8>>(&directory.join("identities.dpapi.json"))
        .and_then(|bytes| crate::local_secrets::transform(&bytes, false))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn cache_key(model: &AppState, settings: &Settings, name: &str) -> String {
    format!("{}\n{name}", model.engine.config_path(settings).display())
}

fn remember(model: &AppState, settings: &Settings, name: &str, account: Option<Account>) {
    let mut cache = model.identities.lock();
    let key = cache_key(model, settings, name);
    if let Some(account) = account {
        cache.insert(key, account);
    } else {
        cache.remove(&key);
    }
    let saved = serde_json::to_vec(&*cache)
        .map_err(|_| "Could not encode account information.".to_owned())
        .and_then(|data| crate::local_secrets::transform(&data, true))
        .and_then(|data| {
            crate::engine::write_json(&model.data_dir.join("identities.dpapi.json"), &data)
        });
    if saved.is_err() {
        model.record_log("Could not save the local account identity cache.");
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DriveAbout {
    user: Identity,
    storage_quota: Option<DriveQuota>,
}

#[derive(Deserialize)]
struct DriveQuota {
    limit: Option<String>,
    usage: Option<String>,
}

impl From<DriveAbout> for Account {
    fn from(about: DriveAbout) -> Self {
        let quota = about.storage_quota.map(|value| {
            let total = value
                .limit
                .as_deref()
                .and_then(|num| num.parse::<u64>().ok());
            let used = value
                .usage
                .as_deref()
                .and_then(|num| num.parse::<u64>().ok());
            let free = total.zip(used).map(|(limit, usage)| {
                i64::try_from(limit.saturating_sub(usage)).unwrap_or(i64::MAX)
            });
            let unlimited = value.limit.is_none() && used.is_some();
            (
                Quota {
                    total,
                    used,
                    free,
                    other: None,
                },
                unlimited,
            )
        });
        let (quota, unlimited) = match quota {
            Some((quota, unlimited)) => (Some(quota), unlimited),
            None => (None, false),
        };
        let identity = about.user.validated();
        let identity_error = identity
            .email
            .as_ref()
            .filter(|email| !email.trim().is_empty())
            .is_none()
            .then(|| "Google Drive did not provide an email address.".into());
        Account {
            identity: Some(identity),
            quota,
            unlimited,
            identity_error,
            quota_error: None,
        }
    }
}

enum AboutError {
    Expired,
    Unavailable(&'static str),
}

impl AboutError {
    fn message(&self) -> &'static str {
        match self {
            Self::Expired => "Google Drive access expired. Reconnect this account.",
            Self::Unavailable(message) => message,
        }
    }
}

fn google_about(access_token: &str) -> std::result::Result<DriveAbout, AboutError> {
    let client = google::HTTP
        .as_ref()
        .map_err(|_| AboutError::Unavailable("Could not initialize Google Drive."))?;
    let response = client
        .get("https://www.googleapis.com/drive/v3/about")
        .query(&[(
            "fields",
            "user(displayName,emailAddress,photoLink,permissionId),storageQuota(limit,usage)",
        )])
        .bearer_auth(access_token)
        .send()
        .map_err(|_| {
            AboutError::Unavailable("Could not contact Google Drive. Check your connection.")
        })?;
    match response.status() {
        StatusCode::OK => response.json().map_err(|_| {
            AboutError::Unavailable("Google Drive returned invalid account information.")
        }),
        StatusCode::UNAUTHORIZED => Err(AboutError::Expired),
        StatusCode::TOO_MANY_REQUESTS => Err(AboutError::Unavailable(
            "Google is limiting requests. Try again later.",
        )),
        StatusCode::FORBIDDEN => Err(AboutError::Unavailable(
            "Google Drive denied access or reached its request limit.",
        )),
        _ => Err(AboutError::Unavailable(
            "Google Drive account information is temporarily unavailable.",
        )),
    }
}

#[derive(Deserialize)]
struct StoredToken {
    access_token: String,
    refresh_token: Option<String>,
}

fn drive_credentials(
    engine: &Engine,
    settings: &Settings,
    name: &str,
    require_app_client: bool,
) -> Result<StoredToken> {
    let config = engine.capture_args(settings, &["config", "show", name], true)?;
    let config =
        std::str::from_utf8(&config).map_err(|_| "Could not read the account connection.")?;
    let setting = |key: &str| {
        config
            .lines()
            .filter_map(|line| line.split_once('='))
            .find(|(name, _)| name.trim() == key)
            .map(|(_, value)| value.trim())
    };
    if require_app_client && !setting("client_id").is_some_and(google::owns_client) {
        return Err(
            "This connection uses a different client. Revoke it in Google Account connections."
                .into(),
        );
    }
    setting("token")
        .and_then(|value| serde_json::from_str(value).ok())
        .ok_or_else(|| "Google Drive access expired. Reconnect this account.".into())
}

pub(crate) fn remote_token(engine: &Engine, settings: &Settings, name: &str) -> Result<String> {
    Ok(drive_credentials(engine, settings, name, false)?.access_token)
}

fn drive_account(engine: &Engine, settings: &Settings, name: &str) -> Result<Account> {
    let token = remote_token(engine, settings, name)?;
    let result = google_about(&token);
    let about = match result {
        // A normal Rclone request runs its OAuth token source and persists any refresh.
        // Rust only reads the result. It never independently refreshes or overwrites tokens.
        Err(AboutError::Expired) => {
            engine
                .capture_args(settings, &["about", &format!("{name}:"), "--json"], true)
                .map_err(|_| AboutError::Expired.message())?;
            google_about(&remote_token(engine, settings, name)?)
        }
        result => result,
    };
    about
        .map(Account::from)
        .map_err(|error| error.message().into())
}

#[tauri::command]
pub fn cached_accounts(state: State<'_, Arc<AppState>>) -> BTreeMap<String, Account> {
    let settings = state.settings.lock().clone();
    let prefix = format!("{}\n", state.engine.config_path(&settings).display());
    state
        .identities
        .lock()
        .iter()
        .filter_map(|(key, value)| {
            key.strip_prefix(&prefix)
                .map(|name| (name.to_owned(), value.clone()))
        })
        .collect()
}

#[tauri::command]
pub async fn account(state: State<'_, Arc<AppState>>, name: String) -> Result<Account> {
    let app = state.inner().clone();
    blocking(move || {
        let settings = app.settings.lock().clone();
        let remote = find(&app.engine, &settings, &name)?;
        if remote.kind != "drive" {
            return Ok(
                match app
                    .engine
                    .json(&settings, &["about", &format!("{name}:"), "--json"])
                {
                    Ok(quota) => Account {
                        quota: Some(quota),
                        ..Account::default()
                    },
                    Err(error) => Account {
                        quota_error: Some(error),
                        ..Account::default()
                    },
                },
            );
        }
        match drive_account(&app.engine, &settings, &name) {
            Ok(account) => {
                if account.identity_error.is_none() {
                    remember(&app, &settings, &name, Some(account.clone()));
                }
                Ok(account)
            }
            Err(error) => {
                let mut account = app
                    .identities
                    .lock()
                    .get(&cache_key(&app, &settings, &name))
                    .cloned()
                    .unwrap_or_default();
                account.identity_error = Some(error.clone());
                account.quota_error = Some(error);
                Ok(account)
            }
        }
    })
    .await
}

#[derive(Serialize, Deserialize)]
pub struct SharedDrive {
    id: String,
    name: String,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DriveOptions {
    skip_shortcuts: bool,
    skip_google_docs: bool,
}

#[tauri::command]
pub async fn drive_options(state: State<'_, Arc<AppState>>, name: String) -> Result<DriveOptions> {
    let app = state.inner().clone();
    blocking(move || {
        let settings = app.settings.lock().clone();
        let remote = find(&app.engine, &settings, &name)?;
        if remote.kind != "drive" || remote.source != "file" {
            return Err("Select a locally configured Google Drive remote.".into());
        }
        let bytes = app
            .engine
            .capture_args(&settings, &["config", "redacted", &name], true)?;
        let mut options = DriveOptions::default();
        for (key, value) in String::from_utf8_lossy(&bytes)
            .lines()
            .filter_map(|line| line.split_once('='))
        {
            let value = value.trim();
            match key.trim() {
                "skip_shortcuts" => options.skip_shortcuts = value.eq_ignore_ascii_case("true"),
                "skip_gdocs" => options.skip_google_docs = value.eq_ignore_ascii_case("true"),
                _ => {}
            }
        }
        Ok(options)
    })
    .await
}

#[tauri::command]
pub async fn shared_drives(
    state: State<'_, Arc<AppState>>,
    name: String,
) -> Result<Vec<SharedDrive>> {
    let app = state.inner().clone();
    blocking(move || {
        let settings = app.settings.lock().clone();
        if find(&app.engine, &settings, &name)?.kind != "drive" {
            return Err("Shared Drives are available on Google Drive remotes.".into());
        }
        app.engine
            .json(&settings, &["backend", "drives", &format!("{name}:")])
    })
    .await
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum AccountChange {
    Add {
        #[serde(default)]
        indonesian: bool,
    },
    Reconnect {
        name: String,
        #[serde(default)]
        indonesian: bool,
    },
    Edit {
        name: String,
        description: String,
        #[serde(default)]
        drive: Option<DriveOptions>,
    },
    Remove {
        name: String,
    },
    Revoke {
        name: String,
    },
}

fn rc_port(line: &str) -> Option<u16> {
    let log: Value = serde_json::from_str(line).ok()?;
    let port = log
        .get("msg")?
        .as_str()?
        .strip_prefix("Serving remote control on http://127.0.0.1:")?
        .strip_suffix('/')?
        .parse::<u16>()
        .ok()?;
    (port != 0).then_some(port)
}

fn save_drive(
    engine: &Engine,
    settings: &Settings,
    name: &str,
    parameters: Value,
    reconnect: bool,
) -> Result<()> {
    let password = google::random_key()?;
    let (executable, _) = engine.resolve(settings)?;
    let mut command = engine.command(&executable, settings);
    command
        .args([
            "rcd",
            "--rc-addr",
            "127.0.0.1:0",
            "--use-json-log",
            "--log-level",
            "NOTICE",
        ])
        .env("RCLONE_RC_USER", "rtm")
        .env("RCLONE_RC_PASS", &password);
    let (process, mut stdout, stderr) = engine.spawn(command)?;
    let drain = thread::spawn(move || io::copy(&mut stdout, &mut io::sink()));
    let (sender, receiver) = mpsc::sync_channel(1);
    let watcher = thread::spawn(move || {
        for line in BufReader::new(stderr)
            .lines()
            .map_while(std::result::Result::ok)
        {
            if let Some(port) = rc_port(&line) {
                let _ = sender.try_send(port);
            }
        }
    });
    let result = (|| {
        let port = receiver
            .recv_timeout(Duration::from_secs(8))
            .map_err(|_| "Could not open the local account configuration endpoint.")?;
        let http = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(10))
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "Could not initialize local account configuration.")?;
        let operation = if reconnect { "update" } else { "create" };
        http.post(format!("http://127.0.0.1:{port}/config/{operation}"))
            .basic_auth("rtm", Some(password))
            .json(&json!({
                "name": name, "type": "drive", "parameters": parameters,
                "opt": { "nonInteractive": true, "obscure": true },
            }))
            .send()
            .and_then(reqwest::blocking::Response::error_for_status)
            .map_err(|_| "Could not save the Google Drive connection locally.")?;
        Ok(())
    })();
    crate::engine::terminate(&process);
    let _ = engine.wait(&process, Some(Duration::from_secs(5)));
    let _ = drain.join();
    let _ = watcher.join();
    result
}

fn reconnect_allowed(model: &AppState, settings: &Settings, name: &str) -> Result<()> {
    let remote = find(&model.engine, settings, name)?;
    if remote.kind != "drive" || remote.source != "file" {
        return Err("Choose a locally connected Google Drive account.".into());
    }
    if model.queue.remote_busy(name) {
        return Err("Finish or cancel this account's transfers before reconnecting.".into());
    }
    Ok(())
}

fn authenticate(model: &AppState, reconnect: Option<String>, indonesian: bool) -> Result<String> {
    let login = Arc::new(google::Login::default());
    {
        let mut current = model.login.lock();
        if current.is_some() {
            return Err("Google sign-in is already running.".into());
        }
        *current = Some(login.clone());
    }
    let result = connect(model, reconnect, indonesian, &login);
    *model.login.lock() = None;
    result
}

fn connect(
    model: &AppState,
    reconnect: Option<String>,
    indonesian: bool,
    login: &google::Login,
) -> Result<String> {
    let settings = model.settings.lock().clone();
    model.engine.allows_google_credentials(&settings)?;
    if let Some(name) = &reconnect {
        reconnect_allowed(model, &settings, name)?;
    }
    let token = google::authorize(login, indonesian)?;
    let account =
        Account::from(google_about(&token.access_token).map_err(|error| error.message())?);
    let permission_id = account
        .identity
        .as_ref()
        .and_then(|user| user.permission_id.as_deref())
        .filter(|id| !id.is_empty())
        .ok_or("Google Drive did not return a stable account identity.")?;
    if let Some(error) = &account.identity_error {
        return Err(error.clone());
    }
    let managed = google::remote_id(permission_id);
    let _guard = model.config_change.lock();
    let current = model.settings.lock().clone();
    if current.config_path != settings.config_path || current.executable != settings.executable {
        return Err("Account configuration changed during sign-in. Try again.".into());
    }
    let remotes = list(&model.engine, &settings)?;
    let name = if let Some(name) = reconnect {
        reconnect_allowed(model, &settings, &name)?;
        if name != managed {
            let key = cache_key(model, &settings, &name);
            let cached = model.identities.lock().get(&key).cloned();
            let old = cached.or_else(|| drive_account(&model.engine, &settings, &name).ok());
            let original = old
                .and_then(|value| value.identity)
                .and_then(|user| user.permission_id);
            if name.starts_with("gdrive-") || original.as_deref() != Some(permission_id) {
                return Err("Choose the original Google account to reconnect.".into());
            }
        }
        name
    } else {
        let cache = model.identities.lock();
        let duplicate = remotes.iter().any(|remote| {
            remote.name.eq_ignore_ascii_case(&managed)
                || cache
                    .get(&cache_key(model, &settings, &remote.name))
                    .and_then(|account| account.identity.as_ref())
                    .and_then(|user| user.permission_id.as_deref())
                    == Some(permission_id)
        });
        if duplicate {
            return Err(
                "This Google account is already connected. Use Reconnect if needed.".into(),
            );
        }
        managed
    };
    login.commit()?;
    model.engine.protect_managed_config(&settings)?;
    let is_reconnect = remotes.iter().any(|remote| remote.name == name);
    save_drive(
        &model.engine,
        &settings,
        &name,
        google::credentials(&token)?,
        is_reconnect,
    )?;
    // Rclone reports some config write failures on stderr even when its RC call succeeds.
    if remote_token(&model.engine, &settings, &name).as_deref() != Ok(token.access_token.as_str()) {
        return Err("Could not verify the saved Google Drive connection.".into());
    }
    remember(model, &settings, &name, Some(account));
    Ok(name)
}

#[tauri::command]
pub fn cancel_google_login(state: State<'_, Arc<AppState>>) {
    if let Some(login) = state.login.lock().as_ref() {
        login.cancel();
    }
}

#[tauri::command]
pub fn google_login_available() -> bool {
    google::configured()
}

#[tauri::command]
pub async fn change_account(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    change: AccountChange,
) -> Result<Option<String>> {
    let model = state.inner().clone();
    let focus = matches!(
        change,
        AccountChange::Add { .. } | AccountChange::Reconnect { .. }
    );
    let result = blocking(move || match change {
        AccountChange::Add { indonesian } => authenticate(&model, None, indonesian).map(Some),
        AccountChange::Reconnect { name, indonesian } => authenticate(&model, Some(name), indonesian).map(Some),
        change => {
            let revoke = matches!(&change, AccountChange::Revoke { .. });
            let _guard = model.config_change.try_lock().ok_or("Another configuration change is running.")?;
            let settings = model.settings.lock().clone();
            let engine = &model.engine;
            match change {
                AccountChange::Edit { name, description, drive } => {
                    let remote = find(engine, &settings, &name)?;
                    if remote.source != "file" || description.len() > 240 || description.chars().any(char::is_control) {
                        return Err("Enter a shorter, single-line nickname.".into());
                    }
                    let description = format!("description={description}");
                    let mut extra = Vec::new();
                    if let Some(drive) = drive {
                        if remote.kind != "drive" { return Err("These options require Google Drive.".into()); }
                        if model.queue.remote_busy(&name) {
                            return Err("Finish or cancel this account's transfers before editing Drive options.".into());
                        }
                        extra.extend([format!("skip_shortcuts={}", drive.skip_shortcuts),
                            format!("skip_gdocs={}", drive.skip_google_docs)]);
                    }
                    let mut args = vec!["config", "update", &name, &description, "--non-interactive"];
                    args.extend(extra.iter().map(String::as_str));
                    engine.capture_args(&settings, &args, true)?;
                }
                AccountChange::Remove { name } | AccountChange::Revoke { name } => {
                    let remote = find(engine, &settings, &name)?;
                    if remote.source != "file" {
                        return Err("Only locally connected accounts can be removed.".into());
                    }
                    if model.queue.remote_busy(&name) {
                        return Err("Finish or cancel this account's transfers before removing it.".into());
                    }
                    if revoke {
                        if remote.kind != "drive" {
                            return Err("Only Google Drive access can be revoked here.".into());
                        }
                        let proof = drive_credentials(engine, &settings, &name, true)?;
                        let token = proof.refresh_token.as_deref().filter(|token| !token.is_empty())
                            .ok_or("The refresh token is unavailable. Revoke access in Google Account connections.")?;
                        google::revoke(token)?;
                    }
                    engine.capture_args(&settings, &["config", "delete", &name], true)?;
                    remember(&model, &settings, &name, None);
                }
                _ => unreachable!(),
            }
            Ok(None)
        }
    }).await;
    if result.is_ok() {
        state.drive.reset();
        state.media.reset();
    }
    if focus && result.is_ok() {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    #[ignore = "Requires an isolated Windows QA profile and an authorized Google test account"]
    fn rclone_refreshes_an_expired_live_qa_token() {
        use time::{format_description::well_known::Rfc3339, OffsetDateTime};

        let profile = std::env::var("RTM_LIVE_REFRESH_PROFILE")
            .expect("Set the existing live QA profile name");
        assert!(
            profile
                .strip_prefix("AlirDrive-LiveQA-")
                .is_some_and(|suffix| {
                    !suffix.is_empty() && suffix.bytes().all(|c| c.is_ascii_alphanumeric())
                }),
            "The token refresh test requires an isolated QA profile"
        );
        let root = std::env::temp_dir().join(profile);
        let executable =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/rclone/rclone.exe");
        let engine = Engine::new(Some(executable), root.join("rclone.conf"), true);
        let settings: Settings =
            crate::engine::read_json(&root.join("settings.json")).unwrap_or_default();
        assert!(
            settings.config_path.is_empty() && root.join("rclone.dpapi.json").is_file(),
            "The QA profile must use its Windows-protected managed configuration"
        );
        let remotes = list(&engine, &settings).expect("Could not open the isolated QA profile");
        assert!(remotes
            .iter()
            .all(|item| item.kind == "drive" && item.name.starts_with("gdrive-")));
        let name = &remotes
            .first()
            .expect("Connect a Google QA account before testing refresh")
            .name;
        assert!(
            drive_credentials(&engine, &settings, name, true).is_ok(),
            "The QA account must use the configured Desktop client"
        );

        let read_token = || -> Result<Value> {
            let config = engine.capture_args(&settings, &["config", "show", name], true)?;
            let config = std::str::from_utf8(&config).map_err(|_| "Invalid protected QA config")?;
            config
                .lines()
                .filter_map(|line| line.split_once('='))
                .find(|(key, _)| key.trim() == "token")
                .and_then(|(_, value)| serde_json::from_str(value.trim()).ok())
                .ok_or_else(|| "Missing protected QA token".into())
        };
        let original = read_token().expect("Could not read the protected QA token");
        let mut expired = original.clone();
        expired["expiry"] = json!("2000-01-01T00:00:00Z");
        let write_token = |value: &Value| {
            save_drive(
                &engine,
                &settings,
                name,
                json!({ "token": value.to_string() }),
                true,
            )
        };
        write_token(&expired).expect("Could not seed token expiry for the isolated QA account");

        let refreshed = (|| {
            engine.capture_args(&settings, &["about", &format!("{name}:"), "--json"], true)?;
            let token = read_token()?;
            let expiry = token["expiry"]
                .as_str()
                .and_then(|value| OffsetDateTime::parse(value, &Rfc3339).ok())
                .ok_or("Rclone did not return a valid QA token expiry")?;
            if expiry <= OffsetDateTime::now_utc() {
                return Err("The QA token still has an expired timestamp".into());
            }
            Ok::<(), String>(())
        })();
        if refreshed.is_err() {
            write_token(&original).expect("Could not restore the isolated QA token");
        }
        assert!(
            refreshed.is_ok(),
            "Rclone did not refresh the expired Google QA token"
        );
    }

    #[test]
    fn rc_address_is_ipv4_loopback_only() {
        assert_eq!(
            rc_port(r#"{"msg":"Serving remote control on http://127.0.0.1:34123/"}"#),
            Some(34123)
        );
        assert_eq!(
            rc_port(r#"{"msg":"Serving remote control on http://0.0.0.0:34123/"}"#),
            None
        );
    }

    #[test]
    fn google_quota_distinguishes_limited_unlimited_and_missing_data() {
        let account = |quota: Value| {
            Account::from(
                serde_json::from_value::<DriveAbout>(json!({
                    "user": {"emailAddress": "test@example.invalid"}, "storageQuota": quota,
                }))
                .unwrap(),
            )
        };
        let limited = account(json!({"limit": "100", "usage": "75"}));
        assert_eq!(limited.quota.unwrap().free, Some(25));
        assert!(!limited.unlimited);
        assert!(account(json!({"usage": "0"})).unlimited);
        assert!(!account(json!({})).unlimited);
        assert!(account(Value::Null).quota.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn bundled_rclone_can_read_a_dpapi_protected_local_connection() {
        let root =
            std::env::temp_dir().join(format!("rtm-config-test-{}", google::random_key().unwrap()));
        std::fs::create_dir(&root).unwrap();
        let config = root.join("rclone.conf");
        let binary =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/rclone/rclone.exe");
        let settings = Settings::default();
        let engine = Engine::new(Some(binary.clone()), config.clone(), false);
        engine.protect_managed_config(&settings).unwrap();
        let token =
            json!({"access_token": "isolated-fixture-value", "token_type": "Bearer"}).to_string();
        save_drive(
            &engine,
            &settings,
            "test-drive",
            json!({"scope": "drive", "token": token}),
            false,
        )
        .unwrap();
        let written = std::fs::read_to_string(&config).unwrap();
        assert!(written.contains("RCLONE_ENCRYPT_V0:"));
        assert!(!written.contains("isolated-fixture-value"));
        let reopened = Engine::new(Some(binary), config, false);
        assert_eq!(
            remote_token(&reopened, &settings, "test-drive").unwrap(),
            "isolated-fixture-value"
        );
        for name in ["rclone.conf", "rclone.dpapi.json"] {
            std::fs::remove_file(root.join(name)).unwrap();
        }
        std::fs::remove_dir(root).unwrap();
    }
}
