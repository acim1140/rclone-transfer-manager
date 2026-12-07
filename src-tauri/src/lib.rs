mod accounts;
mod drive_api;
mod engine;
mod files;
mod google;
mod local_secrets;
mod media;
mod sharing;
mod transfers;

use engine::{Engine, Result, Settings};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::PathBuf,
    sync::Arc,
};
use tauri::{path::BaseDirectory, AppHandle, Manager, RunEvent, State};

pub struct AppState {
    engine: Engine,
    settings: Mutex<Settings>,
    config_change: Mutex<()>,
    picker_active: Mutex<()>,
    login: Mutex<Option<Arc<google::Login>>>,
    identities: Mutex<accounts::IdentityCache>,
    drive: drive_api::DriveApi,
    media: media::Media,
    sharing: tokio::sync::Mutex<()>,
    queue: transfers::Transfers,
    data_dir: PathBuf,
    log_write: Mutex<()>,
}

impl AppState {
    fn record_log(&self, message: &str) {
        let _guard = self.log_write.lock();
        let path = self.data_dir.join("application.log");
        let truncate = path.metadata().is_ok_and(|m| m.len() >= 256 * 1024);
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .write(true)
            .append(!truncate)
            .truncate(truncate)
            .open(path)
        {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let _ = writeln!(file, "{now} {}", engine::sanitize(message));
        }
    }
}

async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| "An application worker stopped unexpectedly.".to_owned())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineInfo {
    version: String,
    executable: String,
    config_path: String,
    app_version: String,
}

#[tauri::command]
async fn engine_info(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<EngineInfo> {
    let state = state.inner().clone();
    let app_version = app.package_info().version.to_string();
    blocking(move || {
        let settings = state.settings.lock().clone();
        let (path, version) = state.engine.resolve(&settings)?;
        let output = state
            .engine
            .capture_args(&settings, &["config", "paths"], false)?;
        let config_path = String::from_utf8_lossy(&output)
            .lines()
            .find_map(|line| line.strip_prefix("Config file: "))
            .unwrap_or_default()
            .to_owned();
        Ok(EngineInfo {
            version,
            executable: path.to_string_lossy().into_owned(),
            config_path,
            app_version,
        })
    })
    .await
}

#[tauri::command]
async fn network_adapters() -> Result<Vec<network::NetworkAdapter>> {
    blocking(network::discover_adapters).await
}

#[tauri::command]
fn get_settings(state: State<'_, Arc<AppState>>) -> Settings {
    state.settings.lock().clone()
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    settings: Settings,
) -> Result<Settings> {
    let model = state.inner().clone();
    blocking(move || {
        settings.validate()?;
        let _config = model
            .config_change
            .try_lock()
            .ok_or("Wait for the account configuration change to finish.")?;
        let mut stored = model.settings.lock();
        let path_changed =
            stored.executable != settings.executable || stored.config_path != settings.config_path;
        if path_changed && model.queue.has_work() {
            return Err("Finish or cancel pending transfers before changing Rclone paths.".into());
        }
        if path_changed {
            model.engine.resolve(&settings)?;
            accounts::list(&model.engine, &settings)?;
        }
        engine::write_json(&model.data_dir.join("settings.json"), &settings)?;
        *stored = settings.clone();
        drop(stored);
        if path_changed {
            model.drive.reset();
            model.media.reset();
        } else {
            model.media.trim_cache(settings.preview_cache_mib);
            if settings.prioritize_transfers && model.queue.has_work() {
                model.media.suspend();
            }
        }
        transfers::pump(&model, &app);
        Ok(settings)
    })
    .await
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Picker {
    Files,
    Folder,
    Folders,
    Executable,
    Config,
}

#[tauri::command]
async fn pick_paths(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    kind: Picker,
    indonesian: Option<bool>,
) -> Result<Vec<String>> {
    let model = state.inner().clone();
    blocking(move || {
        let _picker = model
            .picker_active
            .try_lock()
            .ok_or("A Windows file dialog is already open.")?;
        let indonesian = indonesian.unwrap_or(matches!(
            model.settings.lock().language,
            engine::Language::Id
        ));
        let title = match (kind, indonesian) {
            (Picker::Files, true) => "Pilih file untuk diunggah",
            (Picker::Folders, true) => "Pilih folder untuk diunggah",
            (Picker::Folder, true) => "Pilih folder unduhan",
            (Picker::Executable, true) => "Pilih rclone.exe",
            (Picker::Executable, false) => "Select rclone.exe",
            (Picker::Config, true) => "Pilih konfigurasi Rclone",
            (Picker::Files, false) => "Select local files to upload",
            (Picker::Folders, false) => "Select local folders to upload",
            (Picker::Folder, false) => "Select the download folder",
            (Picker::Config, false) => "Select the Rclone configuration",
        };
        let mut builder = rfd::FileDialog::new().set_title(title);
        let directory = if model.engine.qa_mode() {
            Some(model.data_dir.clone())
        } else if matches!(kind, Picker::Folder) {
            let local = model.settings.lock().download_directory.clone();
            engine::local_path(&local)
                .ok()
                .or_else(|| app.path().download_dir().ok())
        } else {
            app.path().download_dir().ok()
        };
        if let Some(directory) = directory.filter(|path| path.is_dir()) {
            builder = builder.set_directory(directory);
        }
        let builder = match app.get_webview_window("main") {
            Some(window) => builder.set_parent(&window),
            None => builder,
        };
        let paths = match kind {
            Picker::Files => builder.pick_files().unwrap_or_default(),
            Picker::Folders => builder.pick_folders().unwrap_or_default(),
            Picker::Folder => builder.pick_folder().into_iter().collect(),
            Picker::Executable => builder
                .add_filter(
                    if indonesian {
                        "Program Windows"
                    } else {
                        "Windows executable"
                    },
                    &["exe"],
                )
                .pick_file()
                .into_iter()
                .collect(),
            Picker::Config => builder
                .add_filter(
                    if indonesian {
                        "Konfigurasi Rclone"
                    } else {
                        "Rclone config"
                    },
                    &["conf", "ini"],
                )
                .pick_file()
                .into_iter()
                .collect(),
        };
        paths
            .into_iter()
            .map(|path| {
                path.into_os_string()
                    .into_string()
                    .map_err(|_| "The selected path cannot be represented as Unicode.".into())
            })
            .collect()
    })
    .await
}

#[tauri::command]
async fn application_log(state: State<'_, Arc<AppState>>) -> Result<String> {
    let model = state.inner().clone();
    blocking(move || {
        let _guard = model.log_write.lock();
        let mut bytes = Vec::new();
        match fs::File::open(model.data_dir.join("application.log")) {
            Ok(file) => {
                file.take(256 * 1024)
                    .read_to_end(&mut bytes)
                    .map_err(|e| e.to_string())?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Link {
    Repository,
    Website,
    Privacy,
    Terms,
    Download,
    Documentation,
    Support,
    GoogleConnections,
}

#[tauri::command]
fn open_link(link: Link) -> Result<()> {
    let url = match link {
        Link::Repository => "https://github.com/acim1140/rclone-transfer-manager",
        Link::Website => "https://alirdrive.my.id/",
        Link::Privacy => "https://alirdrive.my.id/privacy",
        Link::Terms => "https://alirdrive.my.id/terms",
        Link::Download => "https://alirdrive.my.id/download",
        Link::Documentation => "https://alirdrive.my.id/docs",
        Link::Support => "https://alirdrive.my.id/support",
        Link::GoogleConnections => "https://myaccount.google.com/connections",
    };
    google::open_browser(url)
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let data_dir = app.path().app_local_data_dir()?;
            let qa_dir = if cfg!(debug_assertions) {
                std::env::var_os("RTM_DEV_DATA_DIR").map(PathBuf::from)
            } else {
                None
            };
            let qa_mode = qa_dir.is_some();
            let data_dir = qa_dir.unwrap_or(data_dir);
            fs::create_dir_all(&data_dir)?;
            let settings_path = data_dir.join("settings.json");
            let (mut settings, settings_warning) = if settings_path.is_file() {
                match engine::read_json::<Settings>(&settings_path) {
                    Ok(settings) => (settings, None),
                    Err(_) => (
                        Settings::default(),
                        Some("Application settings could not be read."),
                    ),
                }
            } else {
                (Settings::default(), None)
            };
            let (queue, queue_warning) =
                transfers::Transfers::load(data_dir.join("transfers.json"), qa_mode);
            let bundled = app
                .path()
                .resolve("rclone/rclone.exe", BaseDirectory::Resource)
                .ok();
            let engine = Engine::new(bundled, data_dir.join("rclone.conf"), qa_mode);
            let mut migration_warning = None;
            if let Some(path) = engine.legacy_config_path(&settings) {
                settings.config_path = path;
                if engine::write_json(&settings_path, &settings).is_err() {
                    migration_warning = Some("Could not save the previous configuration path.");
                }
            }
            let state = Arc::new(AppState {
                engine,
                settings: Mutex::new(settings),
                config_change: Mutex::new(()),
                picker_active: Mutex::new(()),
                login: Mutex::new(None),
                identities: Mutex::new(accounts::load_identities(&data_dir)),
                drive: drive_api::DriveApi::for_qa(
                    app.config().identifier == "io.github.acim1140.rclonetransfermanager.featureqa",
                ),
                media: media::Media::default(),
                sharing: tokio::sync::Mutex::new(()),
                queue,
                data_dir,
                log_write: Mutex::new(()),
            });
            let removed = transfers::clean_stale_worker_lists(&state.data_dir);
            if removed > 0 { state.record_log(&format!("Removed {removed} stale worker list directories")); }
            if let Some(message) = settings_warning {
                state.record_log(message);
            }
            if let Some(message) = migration_warning {
                state.record_log(message);
            }
            if let Some(message) = queue_warning {
                state.record_log(&message);
            }
            app.manage(state);
            use tauri::menu::{Menu, MenuItem};
            use tauri::tray::{TrayIconBuilder, TrayIconEvent, MouseButton, MouseButtonState};
            let open = MenuItem::with_id(app, "tray-open", "Open AlirDrive", true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "tray-exit", "Exit AlirDrive", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &exit])?;
            let icon = app.default_window_icon().ok_or("Missing application icon")?.clone();
            TrayIconBuilder::with_id("alirdrive-background-tray")
                .icon(icon)
                .tooltip("AlirDrive - background transfers")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "tray-open" => show_main_window(app),
                    "tray-exit" => {
                        let state = app.state::<Arc<AppState>>();
                        if state.queue.has_work() {
                            let answer = rfd::MessageDialog::new()
                                .set_title("AlirDrive")
                                .set_description("Transfers are still pending or running. Exit and interrupt them?")
                                .set_buttons(rfd::MessageButtons::YesNo)
                                .show();
                            if answer != rfd::MessageDialogResult::Yes { return; }
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(event, TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }) {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if window.hide().is_ok() { api.prevent_close(); }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            accounts::remotes,
            accounts::account,
            accounts::cached_accounts,
            accounts::cancel_google_login,
            accounts::google_login_available,
            accounts::shared_drives,
            accounts::drive_options,
            accounts::change_account,
            files::browse,
            files::new_folder,
            files::delete_items,
            files::trash_list,
            files::trash_change,
            files::preview,
            sharing::share_details,
            sharing::share_change,
            media::drive_preview,
            media::drive_thumbnail,
            media::close_preview,
            media::preview_qa_metrics,
            files::inspect_local,
            transfers::transfer_jobs,
            transfers::delete_transfer_history,
            transfers::enqueue_transfers,
            transfers::cancel_transfer,
            transfers::pause_transfer,
            transfers::retry_transfer,
            transfers::open_download_location,
            engine_info,
            network_adapters,
            get_settings,
            save_settings,
            pick_paths,
            application_log,
            open_link
        ])
        .build(tauri::generate_context!())
        .expect("Tauri application failed to initialize");
    app.run(|app, event| {
        if matches!(event, RunEvent::Exit) {
            let state = app.state::<Arc<AppState>>();
            if let Some(login) = state.login.lock().as_ref() {
                login.cancel();
            }
            state.media.reset();
            state.engine.shutdown();
            if let Err(error) = state.queue.interrupt_on_exit() {
                state.record_log(&error);
            }
        }
    });
}

mod network;
