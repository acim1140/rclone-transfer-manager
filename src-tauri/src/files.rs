use crate::{
    accounts, blocking,
    engine::{self, Engine, Location, Result, Settings},
    AppState,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::State;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct FileItem {
    pub path: String,
    pub name: String,
    #[serde(default)]
    pub size: i64,
    pub is_dir: bool,
    #[serde(default)]
    pub mod_time: String,
    #[serde(default, rename = "MimeType")]
    pub mime_type: String,
    #[serde(default, rename = "ID")]
    pub id: String,
}

pub fn location_remote(
    engine: &Engine,
    settings: &Settings,
    location: &Location,
    root: bool,
) -> Result<accounts::Remote> {
    location.target(root)?;
    let remote = accounts::find(engine, settings, &location.remote)?;
    if location.drive_id.is_some() && remote.kind != "drive" {
        return Err("Shared Drive paths require a Google Drive remote.".into());
    }
    Ok(remote)
}

#[tauri::command]
pub async fn browse(state: State<'_, Arc<AppState>>, location: Location) -> Result<Vec<FileItem>> {
    let app = state.inner().clone();
    blocking(move || {
        let settings = app.settings.lock().clone();
        location_remote(&app.engine, &settings, &location, true)?;
        app.engine.json(
            &settings,
            &["lsjson", "--max-depth", "1", "--", &location.target(true)?],
        )
    })
    .await
}

pub fn leaf(name: &str) -> Result<&str> {
    engine::remote_path(name, false)?;
    if name.contains('/') || name.trim().is_empty() || name.len() > 1024 {
        return Err("Enter a single file or folder name.".into());
    }
    Ok(name)
}

pub fn join(path: &str, name: &str) -> String {
    if path.is_empty() {
        name.to_owned()
    } else {
        format!("{path}/{name}")
    }
}

#[tauri::command]
pub async fn new_folder(
    state: State<'_, Arc<AppState>>,
    location: Location,
    name: String,
) -> Result<()> {
    let app = state.inner().clone();
    blocking(move || {
        let _configuration = app
            .config_change
            .try_lock()
            .ok_or("Another remote change is running.")?;
        let settings = app.settings.lock().clone();
        location_remote(&app.engine, &settings, &location, true)?;
        let child = location.with_path(join(&location.path, leaf(&name)?));
        app.engine
            .capture_args(&settings, &["mkdir", "--", &child.target(false)?], false)?;
        Ok(())
    })
    .await
}

pub fn unique_drive_item(engine: &Engine, settings: &Settings, location: &Location) -> Result<()> {
    let (parent, name) = location
        .path
        .rsplit_once('/')
        .unwrap_or(("", &location.path));
    let target = location.with_path(parent.into()).target(true)?;
    let items: Vec<FileItem> =
        engine.json(settings, &["lsjson", "--max-depth", "1", "--", &target])?;
    if items.iter().filter(|item| item.name == name).count() > 1 {
        return Err("Google Drive contains multiple items with this name. Resolve the duplicate names in Drive first.".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteItem {
    location: Location,
    directory: bool,
    #[serde(default)]
    id: String,
}

#[tauri::command]
pub async fn delete_items(
    state: State<'_, Arc<AppState>>,
    items: Vec<DeleteItem>,
    permanent: bool,
) -> Result<()> {
    let app = state.inner().clone();
    blocking(move || {
        let _configuration = app
            .config_change
            .try_lock()
            .ok_or("Another remote change is running.")?;
        if items.is_empty() || items.len() > 1000 {
            return Err("Select between 1 and 1000 items.".into());
        }
        let settings = app.settings.lock().clone();
        if !permanent && items.iter().all(|item| !item.id.is_empty()) {
            for item in &items {
                let remote = location_remote(&app.engine, &settings, &item.location, false)?;
                if remote.kind != "drive" || app.queue.remote_busy(&item.location.remote) {
                    return Err("Finish transfers on this account before deleting items.".into());
                }
                crate::drive_api::valid_id(&item.id)?;
            }
            return tauri::async_runtime::block_on(async {
                for (index, item) in items.iter().enumerate() {
                    let drive = crate::drive_api::DriveItem { remote: item.location.remote.clone(), id: item.id.clone() };
                    crate::drive_api::request(&app, &drive, reqwest::Method::PATCH, drive.url(&[]), &[], Some(&serde_json::json!({"trashed": true}))).await.map_err(|e| format!("Removed {index} selected items before Google Drive reported: {e}"))?;
                    app.media.invalidate_item(&drive.id);
                }
                Ok(())
            });
        }
        let (executable, _) = app.engine.resolve(&settings)?;
        let mut targets = Vec::with_capacity(items.len());
        for item in items {
            let remote = location_remote(&app.engine, &settings, &item.location, false)?;
            if !permanent && remote.kind != "drive" {
                return Err("This remote does not support Google Drive Trash.".into());
            }
            if app.queue.location_busy(&item.location) {
                return Err(
                    "Finish or cancel transfers involving the item before deleting it.".into(),
                );
            }
            if remote.kind == "drive" {
                unique_drive_item(&app.engine, &settings, &item.location)?;
            }
            let mut target = item.location.target(false)?;
            if remote.kind == "drive" {
                let (connection, path) = target.split_once(':').ok_or("Invalid Drive path.")?;
                target = format!("{connection},use_trash=true:{path}");
            }
            let info = app
                .engine
                .stat(&settings, &executable, &target)?
                .ok_or("An item to delete is no longer available.")?;
            if item.directory != info.is_dir {
                return Err(
                    "An item to delete changed type. Refresh the folder and try again.".into(),
                );
            }
            targets.push((target, info.is_dir));
        }
        for (index, (target, directory)) in targets.into_iter().enumerate() {
            let mut args = vec![if directory { "purge" } else { "deletefile" }];
            args.extend(["--", &target]);
            app.engine
                .capture_args(&settings, &args, false)
                .map_err(|e| {
                    format!("Removed {index} selected items before Rclone reported: {e}")
                })?;
        }
        Ok(())
    })
    .await
}

#[derive(Serialize)]
pub struct Preview {
    mime: String,
    data: String,
}

#[tauri::command]
pub async fn preview(state: State<'_, Arc<AppState>>, location: Location) -> Result<Preview> {
    let app = state.inner().clone();
    blocking(move || {
        const LIMIT: usize = 2 * 1024 * 1024;
        let settings = app.settings.lock().clone();
        let remote = location_remote(&app.engine, &settings, &location, false)?;
        if remote.kind == "drive" {
            unique_drive_item(&app.engine, &settings, &location)?;
        }
        let (executable, _) = app.engine.resolve(&settings)?;
        let target = location.target(false)?;
        let item = app
            .engine
            .stat(&settings, &executable, &target)?
            .ok_or("File is no longer available.")?;
        if item.is_dir || item.size > LIMIT as i64 {
            return Err("Preview is available for supported files up to 2 MiB.".into());
        }
        let extension = item
            .name
            .rsplit_once('.')
            .map(|(_, ext)| ext.to_ascii_lowercase())
            .unwrap_or_default();
        let mime = match (item.mime_type.as_str(), extension.as_str()) {
            ("image/png", _) | (_, "png") => "image/png",
            ("image/jpeg", _) | (_, "jpg" | "jpeg") => "image/jpeg",
            ("image/gif", _) | (_, "gif") => "image/gif",
            ("image/webp", _) | (_, "webp") => "image/webp",
            (mime, _) if mime.starts_with("text/") => "text/plain",
            (_, "txt" | "md" | "csv" | "json" | "log" | "ini" | "xml" | "yaml" | "yml") => {
                "text/plain"
            }
            _ => return Err("Preview supports text, PNG, JPEG, GIF and WebP.".into()),
        };
        let bytes = app.engine.capture_args(
            &settings,
            &["cat", "--count", &(LIMIT + 1).to_string(), "--", &target],
            false,
        )?;
        if bytes.len() > LIMIT {
            return Err("Preview is available for supported files up to 2 MiB.".into());
        }
        let data = if mime == "text/plain" {
            String::from_utf8(bytes).map_err(|_| "This text preview requires UTF-8.")?
        } else {
            STANDARD.encode(bytes)
        };
        Ok(Preview {
            mime: mime.into(),
            data,
        })
    })
    .await
}

#[derive(Serialize)]
pub struct LocalItem {
    path: String,
    name: String,
    directory: bool,
}

#[tauri::command]
pub async fn inspect_local(paths: Vec<String>) -> Result<Vec<LocalItem>> {
    blocking(move || {
        if paths.len() > 1000 {
            return Err("Select up to 1000 local items at a time.".into());
        }
        paths
            .into_iter()
            .map(|path| {
                let parsed = engine::local_path(&path)?;
                let metadata = parsed
                    .metadata()
                    .map_err(|e| format!("Cannot access selected local item: {e}"))?;
                if !metadata.is_dir() && !metadata.is_file() {
                    return Err("Only regular files and folders can be uploaded.".into());
                }
                let name = parsed
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or("Select a file or folder below the drive root.")?;
                leaf(name)?;
                Ok(LocalItem {
                    name: name.into(),
                    path,
                    directory: metadata.is_dir(),
                })
            })
            .collect()
    })
    .await
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashEntry {
    id: String,
    name: String,
    mime_type: String,
    size: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashPage {
    #[serde(default)]
    files: Vec<TrashEntry>,
    next_page_token: Option<String>,
}
#[tauri::command]
pub async fn trash_list(state: State<'_, Arc<AppState>>, remote: String, page_token: Option<String>) -> Result<TrashPage> {
    let item = crate::drive_api::DriveItem { remote, id: "root".into() };
    let url = reqwest::Url::parse("https://www.googleapis.com/drive/v3/files").unwrap();
    let mut query = vec![("q", "trashed = true and 'me' in owners"), ("fields", "nextPageToken,files(id,name,mimeType,size)"), ("pageSize", "100"), ("corpora", "user")];
    if let Some(token) = page_token.as_deref() { query.push(("pageToken", token)); }
    crate::drive_api::decode(crate::drive_api::request(state.inner(), &item, reqwest::Method::GET, url, &query, None).await?).await
}
#[tauri::command]
pub async fn trash_change(state: State<'_, Arc<AppState>>, remote: String, ids: Vec<String>, permanent: bool, confirmed: bool) -> Result<()> {
    if ids.is_empty() || ids.len() > 100 || (permanent && !confirmed) { return Err("Confirm the selected Trash items first.".into()); }
    let app = state.inner().clone();
    blocking(move || {
        let _configuration = app.config_change.try_lock().ok_or("Another remote change is running.")?;
        if app.queue.remote_busy(&remote) { return Err("Finish transfers on this account first.".into()); }
        tauri::async_runtime::block_on(async {
            for id in ids {
                let item = crate::drive_api::DriveItem { remote: remote.clone(), id };
                item.validate()?;
                let info: serde_json::Value = crate::drive_api::decode(crate::drive_api::request(&app, &item, reqwest::Method::GET, item.url(&[]), &[("fields", "trashed,ownedByMe,capabilities(canDelete,canUntrash)")], None).await?).await?;
                let capability = if permanent { "canDelete" } else { "canUntrash" };
                if info["trashed"] != true || info["ownedByMe"] != true || info["capabilities"][capability] != true { return Err("This item is not an eligible owned Trash item.".into()); }
                let body = serde_json::json!({"trashed": false});
                crate::drive_api::request(&app, &item, if permanent { reqwest::Method::DELETE } else { reqwest::Method::PATCH }, item.url(&[]), &[], if permanent { None } else { Some(&body) }).await?;
                app.media.invalidate_item(&item.id);
            }
            Ok(())
        })
    }).await
}
