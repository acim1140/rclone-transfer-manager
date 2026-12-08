use crate::{
    blocking,
    engine::{self, Engine, Location, Process, Result, Settings},
    files, AppState,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io::{self, BufRead, BufReader},
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, State};

const MAX_ACTIVE: usize = 1000;
const MAX_HISTORY: usize = 200;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Endpoint {
    Local { path: String },
    Remote { location: Location },
}

impl Endpoint {
    fn target(&self) -> Result<String> {
        match self {
            Self::Local { path } => {
                engine::local_path(path)?;
                Ok(path.clone())
            }
            Self::Remote { location } => location.target(false),
        }
    }

    fn remote(&self) -> Option<&Location> {
        match self {
            Self::Local { .. } => None,
            Self::Remote { location } => Some(location),
        }
    }

    fn name(&self) -> &str {
        match self {
            Self::Local { path } => Path::new(path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default(),
            Self::Remote { location } => location.path.rsplit('/').next().unwrap_or_default(),
        }
    }

    fn with_name(&self, name: &str) -> Result<Self> {
        match self {
            Self::Local { path } => {
                files::leaf(name)?;
                Ok(Self::Local {
                    path: Path::new(path)
                        .with_file_name(name)
                        .to_string_lossy()
                        .into_owned(),
                })
            }
            Self::Remote { location } => {
                let parent = location.path.rsplit_once('/').map_or("", |(p, _)| p);
                Ok(Self::Remote {
                    location: location.with_path(files::join(parent, files::leaf(name)?)),
                })
            }
        }
    }
}

fn paths_overlap(first: &str, second: &str, separator: char) -> bool {
    first == second
        || first
            .strip_prefix(second)
            .is_some_and(|suffix| suffix.starts_with(separator))
        || second
            .strip_prefix(first)
            .is_some_and(|suffix| suffix.starts_with(separator))
}

fn overlaps(first: &Endpoint, second: &Endpoint) -> bool {
    match (first, second) {
        (Endpoint::Remote { location: a }, Endpoint::Remote { location: b }) => {
            a.remote == b.remote && a.drive_id == b.drive_id && paths_overlap(&a.path, &b.path, '/')
        }
        (Endpoint::Local { path: a }, Endpoint::Local { path: b }) => {
            let normalize = |path: &str| {
                let path = path.replace('\\', "/");
                if cfg!(windows) {
                    path.to_lowercase()
                } else {
                    path
                }
            };
            paths_overlap(&normalize(a), &normalize(b), '/')
        }
        _ => false,
    }
}

#[derive(Copy, Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Copy,
    Move,
}

#[derive(Copy, Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Conflict {
    Skip,
    Overwrite,
    Rename,
    Fail,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    source: Endpoint,
    destination: Endpoint,
    action: Action,
    directory: bool,
    conflict: Conflict,
    #[serde(default, rename = "driveFileId", skip_serializing_if = "Option::is_none")]
    drive_file_id: Option<String>,
}

impl Request {
    fn validate(&self) -> Result<()> {
        self.source.target()?;
        self.destination.target()?;
        if self.source.name().is_empty()
            || self.destination.name().is_empty()
            || (self.source.remote().is_none() && self.destination.remote().is_none())
        {
            return Err("Choose valid transfer endpoints with at least one Rclone remote.".into());
        }
        if self.action == Action::Move && self.source.remote().is_none() {
            return Err("Move is available for remote files and folders.".into());
        }
        if overlaps(&self.source, &self.destination) {
            return Err("The source and destination overlap.".into());
        }
        Ok(())
    }

    fn conflicts(&self, other: &Self) -> bool {
        overlaps(&self.destination, &other.destination)
            || overlaps(&self.destination, &other.source)
            || overlaps(&self.source, &other.destination)
            || ((self.action == Action::Move || other.action == Action::Move)
                && overlaps(&self.source, &other.source))
            || ((self.conflict == Conflict::Rename || other.conflict == Conflict::Rename)
                && parent_target(&self.destination) == parent_target(&other.destination))
    }
}

fn parent_target(endpoint: &Endpoint) -> Option<String> {
    match endpoint {
        Endpoint::Remote { location } => location
            .with_path(
                location
                    .path
                    .rsplit_once('/')
                    .map(|(parent, _)| parent)
                    .unwrap_or_default()
                    .into(),
            )
            .target(true)
            .ok(),
        Endpoint::Local { path } => Path::new(path)
            .parent()
            .map(|parent| parent.to_string_lossy().to_lowercase()),
    }
}

#[derive(Copy, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Queued,
    Preparing,
    Running,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
    Paused,
}

impl Status {
    fn active(self) -> bool {
        matches!(self, Self::Queued | Self::Preparing | Self::Running | Self::Paused)
    }

    fn executing(self) -> bool {
        matches!(self, Self::Preparing | Self::Running)
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Progress {
    bytes: u64,
    total_bytes: u64,
    speed: f64,
    eta: Option<f64>,
    transfers: u64,
    total_transfers: u64,
    errors: u64,
    transferring: Option<Vec<FileProgress>>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct FileProgress {
    name: String,
    bytes: u64,
    size: i64,
    percentage: f64,
    speed: f64,
    eta: Option<f64>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    id: u64,
    status: Status,
    request: Request,
    created: u64,
    ended: Option<u64>,
    progress: Progress,
    failed_files: usize,
    logs: Vec<String>,
    output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    elapsed_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resolved_destination: Option<Endpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    checkpoint: Option<PathBuf>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Record {
    job: Job,
    config: String,
}

#[derive(Default)]
struct Queue {
    records: Vec<Record>,
    next: u64,
    children: HashMap<u64, Vec<Process>>,
    cancelling: HashSet<u64>,
    pausing: HashSet<u64>,
    network_assignments: HashMap<u64, String>,
    adaptive_assignments: HashMap<u64, (String, bool)>,
    network_profiles: HashMap<String, f64>,
    shared_samples: HashSet<u64>,
}

pub struct Transfers {
    file: PathBuf,
    queue: Mutex<Queue>,
}

fn timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Transfers {
    pub fn load(file: PathBuf, qa_mode: bool) -> (Self, Option<String>) {
        let (mut records, warning) = if file.exists() {
            match engine::read_json::<Vec<Record>>(&file) {
                Ok(records) => (records, None),
                Err(_) => (
                    Vec::new(),
                    Some("Transfer history could not be read.".into()),
                ),
            }
        } else {
            (Vec::new(), None)
        };
        if !qa_mode {
            records.retain(|record| {
                ![&record.job.request.source, &record.job.request.destination]
                    .iter()
                    .any(|endpoint| {
                        endpoint
                            .remote()
                            .is_some_and(|location| crate::accounts::fixture(&location.remote))
                    })
            });
        }
        let mut recovered = false;
        for record in &mut records {
            if record.job.status.active() && record.job.status != Status::Paused {
                recovered = true;
                record.job.status = Status::Interrupted;
                record.job.ended = Some(timestamp());
                record.job.progress.transferring = None;
                record.job.logs.push("The application closed before this transfer finished. Retry may recover a compatible parallel download checkpoint.".into());
            }
        }
        let next = records.iter().map(|r| r.job.id).max().unwrap_or(0);
        let transfers = Self {
            file: file.clone(),
            queue: Mutex::new(Queue {
                records,
                next,
                network_profiles: engine::read_json(&file.with_file_name("network-performance.json")).unwrap_or_default(),
                ..Default::default()
            }),
        };
        let warning = if recovered {
            transfers
                .persist(&mut transfers.queue.lock())
                .err()
                .or(warning)
        } else {
            warning
        };
        (transfers, warning)
    }

    fn persist(&self, queue: &mut Queue) -> Result<()> {
        let mut completed = 0;
        queue.records.retain(|record| {
            if record.job.status.active() {
                return true;
            }
            completed += 1;
            completed <= MAX_HISTORY
        });
        engine::write_json(&self.file, &queue.records)
            .map_err(|e| format!("Could not save transfer history: {e}"))
    }

    fn push(&self, requests: Vec<Request>, config: &str) -> Result<Vec<Job>> {
        let mut queue = self.queue.lock();
        let previous = queue.records.clone();
        if requests.is_empty()
            || queue
                .records
                .iter()
                .filter(|record| record.job.status.active())
                .count()
                + requests.len()
                > MAX_ACTIVE
        {
            return Err(
                "Select items to transfer and keep the active queue below 1000 jobs.".into(),
            );
        }
        let mut added = Vec::with_capacity(requests.len());
        for request in requests {
            queue.next += 1;
            let job = Job {
                id: queue.next,
                status: Status::Queued,
                request,
                created: timestamp(),
                ended: None,
                progress: Progress::default(),
                failed_files: 0,
                logs: Vec::new(),
                output: None,
                elapsed_seconds: None,
                resolved_destination: None,
                checkpoint: None,
            };
            added.push(job.clone());
            queue.records.insert(
                0,
                Record {
                    job,
                    config: config.into(),
                },
            );
        }
        if let Err(error) = self.persist(&mut queue) {
            queue.records = previous;
            return Err(error);
        }
        Ok(added)
    }

    pub fn has_work(&self) -> bool {
        self.queue
            .lock()
            .records
            .iter()
            .any(|r| r.job.status.active())
    }

    pub fn interrupt_on_exit(&self) -> Result<()> {
        let mut queue = self.queue.lock();
        let mut changed = false;
        for record in &mut queue.records {
            if record.job.status.active() && record.job.status != Status::Paused {
                changed = true;
                record.job.status = Status::Interrupted;
                record.job.ended = Some(timestamp());
                record.job.progress.transferring = None;
            }
        }
        if changed {
            self.persist(&mut queue)?;
        }
        Ok(())
    }

    pub fn remote_busy(&self, name: &str) -> bool {
        self.queue.lock().records.iter().any(|r| {
            r.job.status.active()
                && [&r.job.request.source, &r.job.request.destination]
                    .iter()
                    .any(|e| e.remote().is_some_and(|l| l.remote == name))
        })
    }

    pub fn location_busy(&self, location: &Location) -> bool {
        let endpoint = Endpoint::Remote {
            location: location.clone(),
        };
        self.queue.lock().records.iter().any(|r| {
            r.job.status.active()
                && [&r.job.request.source, &r.job.request.destination]
                    .iter()
                    .any(|e| overlaps(e, &endpoint))
        })
    }
}

fn publish(app: &AppHandle, job: &Job) {
    let _ = app.emit("transfer-changed", job);
}

fn log(job: &mut Job, message: String) {
    if !message.is_empty() {
        if job.logs.len() >= 40 {
            job.logs.remove(0);
        }
        if job.logs.last() != Some(&message) {
            job.logs.push(message);
        }
    }
}

#[derive(Deserialize)]
struct RcloneLog {
    #[serde(default)]
    msg: String,
    #[serde(default)]
    level: String,
    stats: Option<Progress>,
    object: Option<String>,
    size: Option<i64>,
}

pub fn pump(model: &Arc<AppState>, app: &AppHandle) {
    if model.engine.is_shutting_down() {
        return;
    }
    let settings = model.settings.lock().clone();
    let adapters = if settings.network_bind == "auto" {
        crate::network::discover_adapters().unwrap_or_default()
    } else { Vec::new() };
    let mut queue = model.queue.queue.lock();

    let active_ids: HashSet<u64> = queue.records
        .iter()
        .filter(|r| r.job.status.executing())
        .map(|r| r.job.id)
        .collect();

    queue.network_assignments.retain(|id, _| active_ids.contains(id));

    let network_addresses: Vec<String> = if settings.network_bind == "auto" {
        adapters.iter().filter(|a| a.eligible)
            .filter_map(|a| a.ipv4.first().cloned()).collect()
    } else {
        settings.network_bind
            .split(',')
            .map(str::trim)
            .filter(|address| !address.is_empty())
            .map(str::to_owned)
            .collect()
    };

    if settings.network_bind == "auto" && network_addresses.is_empty() {
        return;
    }

    while queue
        .records
        .iter()
        .filter(|r| r.job.status.executing())
        .count()
        < usize::from(settings.concurrency)
    {
        let candidate = queue.records.iter().rposition(|r| {
            r.job.status == Status::Queued
                && !queue.records.iter().any(|active| {
                    active.job.status.executing() && active.job.request.conflicts(&r.job.request)
                })
        });
        let Some(index) = candidate else { break };
        queue.records[index].job.status = Status::Preparing;
        if settings.prioritize_transfers {
            model.media.suspend();
        }
        let job = queue.records[index].job.clone();
        publish(app, &job);
        let model = model.clone();
        let app = app.clone();
        let mut settings = settings.clone();

        let upload = matches!(&job.request.source, Endpoint::Local { .. });
        let local_transfer = upload || matches!(&job.request.destination, Endpoint::Local { .. });
        let automatic = settings.network_bind == "auto";
        let chosen = if automatic && local_transfer {
            let candidates: Vec<_> = adapters.iter().filter(|a| a.eligible)
                .filter_map(|a| a.ipv4.first().map(|ip| (a, ip))).collect();
            let score = |a: &crate::network::NetworkAdapter, ip: &String| {
                let active = queue.network_assignments.values().filter(|v| *v == ip).count();
                let key = format!("{}:{}", a.id, upload);
                let rate = queue.network_profiles.get(&key).copied()
                    .filter(|v| v.is_finite() && *v > 0.0);
                // Explore unmeasured idle adapters before exploiting known rates.
                if rate.is_none() && active == 0 { return f64::INFINITY; }
                let rate = rate.unwrap_or(1_000_000.0);
                rate / (active + 1) as f64
            };
            candidates.into_iter().reduce(|best, next| {
                if score(next.0, next.1) > score(best.0, best.1) { next } else { best }
            }).map(|(_, ip)| ip)
        } else { network_addresses.iter().min_by_key(|address| {
            queue.network_assignments
                .values()
                .filter(|assigned| assigned.as_str() == address.as_str())
                .count()
        }) };
        if let Some(address) = chosen {
            settings.network_bind = address.clone();
            if automatic && local_transfer && settings.bandwidth_kib == 0 {
                if let Some(adapter) = adapters.iter().find(|a| a.ipv4.contains(address)) {
                    let overlapping: Vec<u64> = queue.network_assignments.iter()
                        .filter(|(_, ip)| *ip == address).map(|(id, _)| *id).collect();
                    if !overlapping.is_empty() {
                        queue.shared_samples.extend(overlapping);
                        queue.shared_samples.insert(job.id);
                    }
                    queue.adaptive_assignments.insert(job.id, (adapter.id.clone(), upload));
                }
            } else {
                let overlapping: Vec<u64> = queue.network_assignments.iter()
                    .filter(|(_, ip)| *ip == address).map(|(id, _)| *id).collect();
                queue.shared_samples.extend(overlapping);
            }
            queue.network_assignments.insert(job.id, address.clone());
        }

        thread::spawn(move || run_job(model, app, settings, job));
    }
}

fn same_config_path(first: &str, second: &str) -> bool {
    let (first, second) = (Path::new(first), Path::new(second));
    first == second
        || matches!((first.canonicalize(), second.canonicalize()), (Ok(first), Ok(second)) if first == second)
}

fn protect_config(path: &Path, config: &str, folder: bool) -> Result<()> {
    let config = Path::new(config);
    let real_path = path.canonicalize().or_else(|_| {
        let parent = path
            .parent()
            .ok_or_else(|| io::Error::other("path has no parent"))?;
        Ok::<_, io::Error>(
            parent
                .canonicalize()?
                .join(path.file_name().unwrap_or_default()),
        )
    });
    if let (Ok(path), Ok(config)) = (real_path, config.canonicalize()) {
        if path == config || (folder && config.starts_with(path)) {
            return Err("The Rclone configuration cannot be transferred or overwritten.".into());
        }
    }
    Ok(())
}

fn protect_app_data(path: &Path, data_dir: &Path, folder: bool) -> Result<()> {
    let data_dir = data_dir
        .canonicalize()
        .unwrap_or_else(|_| data_dir.to_owned());
    let nearest_existing = path
        .ancestors()
        .find_map(|ancestor| {
            ancestor.canonicalize().ok().and_then(|resolved| {
                path.strip_prefix(ancestor)
                    .ok()
                    .map(|suffix| resolved.join(suffix))
            })
        })
        .unwrap_or_else(|| path.to_owned());
    if nearest_existing.starts_with(&data_dir) || (folder && data_dir.starts_with(nearest_existing))
    {
        return Err("Application account data cannot be transferred or overwritten.".into());
    }
    Ok(())
}

fn exists(
    engine: &Engine,
    settings: &Settings,
    executable: &Path,
    endpoint: &Endpoint,
) -> Result<Option<bool>> {
    match endpoint {
        Endpoint::Local { path } => match Path::new(path).metadata() {
            Ok(info) => Ok(Some(info.is_dir())),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("Cannot inspect destination: {error}")),
        },
        Endpoint::Remote { .. } => Ok(engine
            .stat(settings, executable, &endpoint.target()?)?
            .map(|item| item.is_dir)),
    }
}

fn rename_candidate(endpoint: &Endpoint, directory: bool, index: u32) -> Result<Endpoint> {
    let name = endpoint.name();
    let candidate = match name.rsplit_once('.') {
        Some((stem, suffix)) if !directory && !stem.is_empty() => {
            format!("{stem} ({index}).{suffix}")
        }
        _ => format!("{name} ({index})"),
    };
    endpoint.with_name(&candidate)
}

fn cancelled(model: &AppState, id: u64) -> bool {
    let q = model.queue.queue.lock();
    q.cancelling.contains(&id) || q.pausing.contains(&id)
}


// Conservative parallel download: only new, uniquely named Drive binary files.
fn parallel_download(model: &Arc<AppState>, app: &AppHandle, settings: &Settings,
    job: &Job, _executable: &Path, destination: &Endpoint, source_target: &str) -> Result<Option<String>> {
    use std::io::{Read, Write, Seek, SeekFrom};
    use sha2::{Digest, Sha256};
    use std::collections::VecDeque;
    let request = &job.request;
    let (Some(location), Endpoint::Local { path }) = (request.source.remote(), destination) else { return Ok(None) };
    if request.directory || request.action != Action::Copy || settings.bandwidth_kib != 0 || Path::new(path).exists() { return Ok(None) }
    if model.settings.lock().network_bind != "auto" { return Ok(None) }
    if files::location_remote(&model.engine, settings, location, false)?.kind != "drive" { return Ok(None) }
    let adapters = crate::network::discover_adapters().unwrap_or_default();
    if adapters.iter().filter(|a| a.eligible && !a.ipv4.is_empty()).count() < 1 { return Ok(None) }
    {
        let q = model.queue.queue.lock();
        if q.records.iter().any(|r| r.job.id != job.id && r.job.status.executing()) { return Ok(None) }
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Meta { size: i64, #[serde(rename="ID")] id: String, hashes: HashMap<String,String> }
    files::unique_drive_item(&model.engine, settings, location)?;
    let meta: Meta = match model.engine.json(settings, &["lsjson", "--stat", "--hash", "--", source_target]) { Ok(m) => m, Err(_) => return Ok(None) };
    let Some(hash) = meta.hashes.iter().find(|(k,v)| k.eq_ignore_ascii_case("sha256") && v.len()==64).map(|(_,v)| v.to_lowercase()) else { return Ok(None) };
    if meta.size < 128*1024*1024 || meta.id.is_empty() { return Ok(None) }
    let total = meta.size as u64;
    let item = crate::drive_api::DriveItem { remote: location.remote.clone(), id: meta.id.clone() };
    if tauri::async_runtime::block_on(crate::drive_api::DriveApi::token(model, &item, None)).is_err() { return Ok(None); }
    let url = item.url(&[]);
    let dest = Path::new(path);
    let parent = dest.parent().ok_or("Missing destination folder")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    // Stable identity across retry jobs, scoped to config, source and destination.
    let identity = serde_json::to_vec(&(model.engine.config_path(settings), source_target, path, &meta.id, total, &hash)).map_err(|e|e.to_string())?;
    let key = Sha256::digest(&identity).iter().map(|b|format!("{b:02x}")).collect::<String>();
    let temp = parent.join(format!(".alirdrive-resume-{key}"));
    let manifest = temp.join("identity.json");
    let assembled = temp.join("complete");
    let safe = |p: &Path, directory: bool| -> Result<()> {
        let m = std::fs::symlink_metadata(p).map_err(|e|e.to_string())?;
        if m.file_type().is_symlink() || (directory && !m.is_dir()) || (!directory && !m.is_file()) { return Err("Unsafe resume path".into()); }
        #[cfg(windows)]
        { use std::os::windows::fs::MetadataExt; if m.file_attributes() & 0x400 != 0 { return Err("Resume reparse point rejected".into()); } }
        Ok(())
    };
    let fresh = match std::fs::create_dir(&temp) {
        Ok(()) => true,
        Err(e) if e.kind()==io::ErrorKind::AlreadyExists => false,
        Err(e) => return Err(e.to_string()),
    };
    if fresh {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&manifest).map_err(|e|e.to_string())?;
        f.write_all(&identity).and_then(|_|f.sync_all()).map_err(|e|e.to_string())?;
        let f = std::fs::OpenOptions::new().write(true).create_new(true).open(&assembled).map_err(|e|e.to_string())?;
        f.set_len(total).and_then(|_|f.sync_all()).map_err(|e|e.to_string())?;
    } else {
        safe(&temp,true)?; safe(&manifest,false)?; safe(&assembled,false)?;
        if std::fs::read(&manifest).map_err(|e|e.to_string())? != identity || std::fs::metadata(&assembled).map_err(|e|e.to_string())?.len()!=total { return Err("Resume checkpoint does not match source".into()); }
    }
    struct Cleanup<'a> { path: PathBuf, model: &'a AppState, id: u64, complete: bool }
    impl Drop for Cleanup<'_> { fn drop(&mut self) { if self.complete || self.model.queue.queue.lock().cancelling.contains(&self.id) { let _ = std::fs::remove_dir_all(&self.path); } } }
    let mut cleanup = Cleanup { path: temp.clone(), model, id: job.id, complete: false };
    {
        let mut q = model.queue.queue.lock();
        q.shared_samples.insert(job.id);
        if let Some(r) = q.records.iter_mut().find(|r| r.job.id==job.id) {
            r.job.resolved_destination=Some(destination.clone()); r.job.status=Status::Running;
            r.job.checkpoint = Some(temp.clone());
            log(&mut r.job,"Parallel V5.3: HTTP segmented checkpoint recovery".into()); publish(app,&r.job);
        }
        model.queue.persist(&mut q)?;
    }
    let chunk = 32 * 1024 * 1024u64;
    let mut remaining = VecDeque::new();
    let mut recovered = 0u64;
    for offset in (0..total).step_by(chunk as usize) {
        let count = chunk.min(total-offset);
        let marker = temp.join(format!("range-{offset}.done"));
        if marker.exists() {
            safe(&marker,false)?;
            if std::fs::read(&marker).map_err(|e|e.to_string())? == count.to_le_bytes() { recovered += count; continue; }
            std::fs::remove_file(&marker).map_err(|e|e.to_string())?;
        }
        remaining.push_back((offset,count));
    }
    let pending = Mutex::new((remaining, 0usize, recovered));
    if recovered > 0 {
        let mut q = model.queue.queue.lock();
        if let Some(r) = q.records.iter_mut().find(|r|r.job.id==job.id) {
            r.job.progress.bytes=recovered; r.job.progress.total_bytes=total;
            log(&mut r.job,format!("Resumed {recovered} checkpoint bytes")); publish(app,&r.job);
        }
    }
    let started = Instant::now();
    let boost = std::env::var("ALIRDRIVE_NETWORK_BOOST").as_deref() == Ok("1");
    let mut single_slots = 2usize;
    let mut previous_rate = 0.0f64;
    let mut previous_slots = 2usize;
    let mut probing = true;
    let mut stalled_rounds = 0u32;
    let live = Mutex::new(HashMap::<u64,u64>::new());
    let last_update = Mutex::new(Instant::now());
    while pending.lock().2 < total {
        if cancelled(model,job.id) || model.engine.is_shutting_down() { return Err("Transfer cancelled.".into()); }
        let before = pending.lock().2;
        let current = crate::network::discover_adapters().unwrap_or_default();
        let mut current_links: Vec<_> = current.iter().filter(|a| a.eligible)
            .filter_map(|a| a.ipv4.first().cloned()).collect();
        current_links.sort(); current_links.dedup();
        if current_links.is_empty() {
            let mut q = model.queue.queue.lock();
            if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
                r.job.progress.speed = 0.0;
                r.job.progress.eta = None;
                log(&mut r.job, "Waiting for network connection".into());
                publish(app, &r.job);
            }
            drop(q);
            stalled_rounds = 0;
            thread::sleep(std::time::Duration::from_secs(2));
            continue;
        }
        let token = tauri::async_runtime::block_on(crate::drive_api::DriveApi::token(model, &item, None))?;
        let adaptive = boost && current_links.len() == 1;
        let round_start = Instant::now();
        let round_slots = if adaptive { single_slots } else if current_links.len() == 1 { 4 } else { 2 };
        if adaptive {
            let mut q = model.queue.queue.lock();
            if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
                log(&mut r.job, format!("Network Boost V6.2: HTTP/1.1, {round_slots} streams")); publish(app, &r.job);
            }
        }
        let result: Result<()> = thread::scope(|scope| {
        let mut workers = Vec::new();
        let slots = round_slots;
        for ip in current_links.iter().take(4).flat_map(|ip| std::iter::repeat_n(ip, slots)) {
            let token = &token;
            let url = &url;
            let live = &live;
            let last_update = &last_update;
            let pending = &pending;
            let assembled = &assembled;
            let temp = &temp;
            workers.push(scope.spawn(move || -> Result<()> {
                let mut out = std::fs::OpenOptions::new().write(true).open(assembled).map_err(|e|e.to_string())?;
                let address = ip.parse::<std::net::IpAddr>().map_err(|_| "Invalid adapter address")?;
                let client = reqwest::Client::builder().https_only(true).http1_only().tcp_nodelay(true)
                    .redirect(reqwest::redirect::Policy::none()).local_address(address)
                    .connect_timeout(std::time::Duration::from_secs(8))
                    .read_timeout(std::time::Duration::from_secs(15))
                    .build().map_err(|_| "Cannot initialize range client")?;
                let mut completed = 0usize;
                loop {
                    if adaptive && completed >= 1 { return Ok(()); }
                    if cancelled(model,job.id) || model.engine.is_shutting_down() { return Err("Transfer cancelled.".into()); }
                    let task = {
                        let mut p = pending.lock();
                        if let Some(task) = p.0.pop_front() { p.1 += 1; Some(task) }
                        else { return Ok(()); }
                    };
                    let Some((offset,count)) = task else { thread::sleep(std::time::Duration::from_millis(100)); continue; };
                    let attempt = (|| -> Result<()> {
                        out.seek(SeekFrom::Start(offset)).map_err(|e|e.to_string())?;
                        tauri::async_runtime::block_on(async {
                            let end = offset + count - 1;
                            let expected = format!("bytes {offset}-{end}/{total}");
                            let mut response = client.get(url.clone())
                                .query(&[("alt","media"),("supportsAllDrives","true")])
                                .header(reqwest::header::RANGE, format!("bytes={offset}-{end}"))
                                .header(reqwest::header::ACCEPT_ENCODING, "identity")
                                .bearer_auth(token.as_ref()).send().await.map_err(|_| crate::drive_api::NETWORK)?;
                            if response.status() != reqwest::StatusCode::PARTIAL_CONTENT
                                || response.headers().get(reqwest::header::CONTENT_RANGE).and_then(|v|v.to_str().ok()) != Some(expected.as_str()) {
                                return Err("Unexpected HTTP range response".into());
                            }
                            let mut n = 0u64;
                            while let Some(bytes) = response.chunk().await.map_err(|_| crate::drive_api::NETWORK)? {
                                if cancelled(model,job.id) || model.engine.is_shutting_down() { return Err("Transfer cancelled.".into()); }
                                n += bytes.len() as u64;
                                if n > count { return Err("Incorrect range length".into()); }
                                out.write_all(&bytes).map_err(|e|e.to_string())?;
                                live.lock().insert(offset,n);
                                let mut last = last_update.lock();
                                if last.elapsed().as_millis() >= 250 {
                                    let committed = pending.lock().2;
                                    let bytes = (committed + live.lock().values().sum::<u64>()).min(total);
                                    let mut q = model.queue.queue.lock();
                                    if let Some(r) = q.records.iter_mut().find(|r|r.job.id==job.id) {
                                        r.job.progress.bytes=bytes; r.job.progress.total_bytes=total;
                                        r.job.progress.speed=bytes.saturating_sub(recovered) as f64/started.elapsed().as_secs_f64().max(0.001);
                                        publish(app,&r.job);
                                    }
                                    *last = Instant::now();
                                }
                            }
                            if n != count { return Err("Incorrect range length".into()); }
                            Ok::<(),String>(())
                        })?;
                        out.sync_data().map_err(|e|e.to_string())?;
                        let marker = temp.join(format!("range-{offset}.done"));
                        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&marker).map_err(|e|e.to_string())?;
                        if let Err(e) = f.write_all(&count.to_le_bytes()).and_then(|_|f.sync_all()) {
                            drop(f); let _ = std::fs::remove_file(&marker); return Err(e.to_string());
                        }
                        Ok(())
                    })();
                    let mut p = pending.lock(); p.1 -= 1;
                    live.lock().remove(&offset);
                    if let Err(error) = attempt {
                        p.0.push_front((offset,count));
                        let mut q = model.queue.queue.lock();
                        if let Some(r) = q.records.iter_mut().find(|r| r.job.id==job.id) {
                            log(&mut r.job, format!("Range requeued at {offset}: {}", engine::sanitize(&error))); publish(app,&r.job);
                        }
                        return Err(error);
                    }
                    p.2 += count;
                    completed += 1;
                    let bytes = (p.2 + live.lock().values().sum::<u64>()).min(total);
                    let mut q = model.queue.queue.lock();
                    if let Some(r) = q.records.iter_mut().find(|r|r.job.id==job.id) {
                        r.job.progress.bytes=bytes; r.job.progress.total_bytes=total;
                        r.job.progress.speed=bytes.saturating_sub(recovered) as f64/started.elapsed().as_secs_f64().max(0.001);
                        publish(app,&r.job);
                    }
                }
            }));
        }
        for worker in workers { let _ = worker.join().map_err(|_| "Range worker panicked".to_string())?; }
        Ok(())
    });
        result?;
        let delta = pending.lock().2.saturating_sub(before);
        if adaptive && delta >= (round_slots as u64) * chunk && probing {
            let rate = delta as f64 / round_start.elapsed().as_secs_f64().max(0.001);
            if previous_rate == 0.0 {
                previous_rate = rate;
                previous_slots = single_slots;
                single_slots = 4;
            } else {
                if rate < previous_rate * 1.10 { single_slots = previous_slots; }
                probing = false;
            }
        }
        if pending.lock().2 == before {
            stalled_rounds += 1;
            if stalled_rounds >= 12 { return Err("No network progress after 12 recovery rounds".into()); }
            {
                let mut q = model.queue.queue.lock();
                if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
                    r.job.progress.speed = 0.0;
                    r.job.progress.eta = None;
                    log(&mut r.job, "Network stalled; retrying pending ranges".into());
                    publish(app, &r.job);
                }
            }
            thread::sleep(std::time::Duration::from_secs(2));
        } else { stalled_rounds = 0; }
    }
    let mut input=std::fs::OpenOptions::new().read(true).write(true).open(&assembled).map_err(|e|e.to_string())?;
    input.sync_all().map_err(|e|e.to_string())?;
    let mut digest=Sha256::new(); let mut buf=vec![0u8;256*1024];
    loop { if cancelled(model,job.id) {return Err("Transfer cancelled.".into())} let n=input.read(&mut buf).map_err(|e|e.to_string())?; if n==0 {break} digest.update(&buf[..n]); }
    drop(input);
    if digest.finalize().iter().map(|b| format!("{:02x}", b)).collect::<String>()!=hash {return Err("Parallel download SHA-256 mismatch".into())}
    let mut verification_failures = 0u32;
    let after: Meta = loop {
        if cancelled(model, job.id) || model.engine.is_shutting_down() { return Err("Transfer cancelled.".into()); }
        let online = crate::network::discover_adapters().unwrap_or_default().iter().any(|a| a.eligible && !a.ipv4.is_empty());
        if online {
            let checked: Result<Meta> = (|| {
                files::unique_drive_item(&model.engine, settings, location)?;
                model.engine.json(settings, &["lsjson", "--stat", "--hash", "--", source_target])
            })();
            match checked {
                Ok(meta) => break meta,
                Err(error) => {
                    verification_failures += 1;
                    if verification_failures >= 12 { return Err(error); }
                }
            }
        } else { verification_failures = 0; }
        {
            let mut q = model.queue.queue.lock();
            if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
                r.job.progress.speed = 0.0;
                r.job.progress.eta = None;
                log(&mut r.job, "Waiting for network to verify remote file".into());
                publish(app, &r.job);
            }
        }
        thread::sleep(std::time::Duration::from_secs(2));
    };
    if after.id!=meta.id || after.size!=meta.size || after.hashes!=meta.hashes {return Err("Remote file changed during download".into())}
    let mut q=model.queue.queue.lock(); if q.cancelling.contains(&job.id) || q.pausing.contains(&job.id) || model.engine.is_shutting_down() {return Err("Transfer cancelled.".into())}
    std::fs::hard_link(&assembled,dest).map_err(|e|format!("Cannot safely publish download: {e}"))?;
    if let Some(r)=q.records.iter_mut().find(|r|r.job.id==job.id) {r.job.progress.bytes=total;r.job.progress.total_bytes=total;r.job.progress.transfers=1;r.job.progress.total_transfers=1;r.job.progress.speed=total.saturating_sub(recovered) as f64/started.elapsed().as_secs_f64().max(0.001);log(&mut r.job,"Parallel download SHA-256 verified".into());publish(app,&r.job);}
    cleanup.complete = true;
    Ok(Some(destination.name().to_owned()))
}

// Only owned worker lists are eligible; download checkpoints are never scanned here.
#[cfg(windows)]
fn worker_list_lock(path: &Path, create: bool) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).write(true).create_new(create).share_mode(0).open(path)
}

#[cfg(windows)]
pub(crate) fn clean_stale_worker_lists(data_dir: &Path) -> usize {
    use std::os::windows::fs::MetadataExt;
    let safe = |p: &Path, dir: bool| std::fs::symlink_metadata(p).is_ok_and(|m| {
        m.file_attributes() & 0x400 == 0 && if dir { m.is_dir() } else { m.is_file() }
    });
    if !data_dir.ancestors().all(|p| safe(p, true)) { return 0; }
    let Ok(entries) = std::fs::read_dir(data_dir) else { return 0; };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(suffix) = name.to_str().and_then(|n| n.strip_prefix("folder-lists-")) else { continue; };
        if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') { continue; }
        let dir = entry.path();
        let owner = dir.join(".alirdrive-worker-owner-v1");
        if !safe(&dir, true) || !safe(&owner, false) { continue; }
        let old = std::fs::metadata(&owner).and_then(|m| m.modified()).ok()
            .and_then(|t| t.elapsed().ok()).is_some_and(|age| age.as_secs() >= 86400);
        if !old { continue; }
        let Ok(lock) = worker_list_lock(&owner, false) else { continue; };
        let Ok(children) = std::fs::read_dir(&dir) else { continue; };
        let mut lists = Vec::new();
        let mut valid = true;
        for child in children {
            let Ok(child) = child else { valid = false; break; };
            let path = child.path();
            if path == owner { continue; }
            let numbered = child.file_name().to_str().and_then(|n| n.strip_suffix(".txt")).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
            if !numbered || !safe(&path, false) { valid = false; break; }
            lists.push(path);
        }
        if !valid { continue; }
        if !lists.iter().all(|p| std::fs::remove_file(p).is_ok()) { continue; }
        drop(lock);
        if std::fs::remove_file(&owner).is_ok() && std::fs::remove_dir(&dir).is_ok() { removed += 1; }
    }
    removed
}

#[cfg(not(windows))]
pub(crate) fn clean_stale_worker_lists(_data_dir: &Path) -> usize { 0 }

// V3C.2: conservative folder copies, with disjoint file lists per adapter.
#[allow(clippy::too_many_arguments)]
fn parallel_folder(model: &Arc<AppState>, app: &AppHandle, settings: &Settings, job: &Job,
    executable: &Path, destination: &Endpoint, source_target: &str, existing: Option<bool>) -> Result<Option<String>> {
    let req = &job.request;
    if !req.directory || req.conflict != Conflict::Skip || req.action != Action::Copy || settings.bandwidth_kib != 0
        || model.settings.lock().network_bind != "auto" { return Ok(None); }
    // Existing local folders may be resumed with checksum + immutable workers.
    // Keep existing remote folders on the original path until upload recovery is audited.
    if existing.is_some() && !matches!(destination, Endpoint::Local { .. }) { return Ok(None); }
    let upload = matches!(&req.source, Endpoint::Local { .. });
    let remote = if upload { destination.remote() } else { req.source.remote() };
    let Some(remote) = remote else { return Ok(None); };
    if files::location_remote(&model.engine, settings, remote, false)?.kind != "drive" { return Ok(None); }
    let mut links = crate::network::discover_adapters().unwrap_or_default();
    links.retain(|a| a.eligible && !a.ipv4.is_empty());
    links.truncate(4);
    if links.len() < 2 {
        let mut q = model.queue.queue.lock();
        if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
            log(&mut r.job, "Folder fallback: fewer than two eligible adapters".into());
            publish(app, &r.job);
        }
        return Ok(None);
    }
    { let q = model.queue.queue.lock(); if q.records.iter().any(|r| r.job.id != job.id && r.job.status.executing()) { return Ok(None); } }
    #[derive(Deserialize)]
    #[serde(rename_all="PascalCase")]
    struct Item { path: String, size: i64, is_dir: bool }
    let mut items: Vec<Item> = match model.engine.json(settings, &["lsjson", "-R", "--", source_target]) { Ok(v) => v, Err(_) => return Ok(None) };
    let mut seen = HashSet::new();
    for item in &items {
        if engine::remote_path(&item.path,false).is_err() || item.path.contains(':') || item.path.contains('\r') || item.path.contains('\n') || !seen.insert(item.path.to_lowercase()) { return Ok(None); }
        if !item.is_dir && item.size < 0 { return Ok(None); }
    }
    // Upload directories are created serially before parallel file workers start.
    let upload_dirs: Vec<String> = if upload { items.iter().filter(|i| i.is_dir).map(|i| i.path.clone()).collect() } else { Vec::new() };
    // Preserve empty directories using the existing Rclone path rather than dropping them.
    if !upload && items.iter().filter(|i| i.is_dir).any(|d| !items.iter().any(|f| !f.is_dir && f.path.starts_with(&format!("{}/",d.path)))) { return Ok(None); }
    items.retain(|i| !i.is_dir);
    if items.is_empty() { return Ok(None); }
    if items.len()==1 && !upload {
        let (Some(loc), Endpoint::Local { path }) = (req.source.remote(),destination) else { return Ok(None); };
        let item = &items[0];
        if item.size < 128*1024*1024 { return Ok(None); }
        // Restrict direct local path construction to ordinary Windows-safe names.
        if item.path.split('/').any(|p| p.ends_with('.') || p.ends_with(' ') || p.contains(['<','>','"','|','?','*']) || matches!(p.split('.').next().unwrap_or("").to_ascii_uppercase().as_str(),"CON"|"PRN"|"AUX"|"NUL"|"COM1"|"COM2"|"COM3"|"COM4"|"COM5"|"COM6"|"COM7"|"COM8"|"COM9"|"LPT1"|"LPT2"|"LPT3"|"LPT4"|"LPT5"|"LPT6"|"LPT7"|"LPT8"|"LPT9")) { return Ok(None); }
        let mut child = job.clone();
        child.request.directory = false;
        child.request.source = Endpoint::Remote { location: loc.with_path(files::join(&loc.path,&item.path)) };
        child.request.destination = Endpoint::Local { path: Path::new(path).join(&item.path).to_string_lossy().into_owned() };
        let result = parallel_download(model,app,settings,&child,executable,&child.request.destination,&child.request.source.target()?)?;
        if result.is_some() {
            let mut q = model.queue.queue.lock();
            if let Some(r)=q.records.iter_mut().find(|r|r.job.id==job.id) { r.job.resolved_destination=Some(destination.clone()); publish(app,&r.job); }
            model.queue.persist(&mut q)?;
            return Ok(Some(destination.name().to_owned()));
        }
        return Ok(None);
    }
    if items.len()<2 { return Ok(None); }
    links.truncate(items.len());
    let rates: Vec<f64> = { let q=model.queue.queue.lock(); links.iter().map(|a|q.network_profiles.get(&format!("{}:{}",a.id,upload)).copied().filter(|v|v.is_finite() && *v>0.0).unwrap_or(1_000_000.0)).collect() };
    items.sort_by_key(|i|std::cmp::Reverse(i.size));
    let mut groups=vec![Vec::<String>::new();links.len()];
    let mut loads=vec![0u64;links.len()];
    let total=items.iter().map(|i|i.size as u64).sum::<u64>();
    if upload {
        // Bounded batches, largest files first. Small files share a process.
        groups.clear(); loads.clear();
        for item in items {
            let size = item.size as u64;
            if groups.last().is_none_or(|g| g.len() >= 8) || loads.last().is_none_or(|b| b.saturating_add(size) > 32 * 1024 * 1024) {
                groups.push(Vec::new()); loads.push(0);
            }
            groups.last_mut().unwrap().push(item.path);
            *loads.last_mut().unwrap() += size;
        }
    } else {
    for item in items {
        let n=(0..links.len()).min_by(|&a,&b| ((loads[a]+item.size as u64) as f64/rates[a]).total_cmp(&((loads[b]+item.size as u64) as f64/rates[b]))).unwrap();
        loads[n]+=item.size as u64; groups[n].push(item.path);
    }
    }
    let temp=model.data_dir.join(format!("folder-lists-{}",crate::google::random_key()?.replace(|c:char|!c.is_ascii_alphanumeric(),"_")));
    std::fs::create_dir(&temp).map_err(|e|e.to_string())?;
    struct Cleanup(PathBuf); impl Drop for Cleanup { fn drop(&mut self){let _=std::fs::remove_dir_all(&self.0);} }
    let _cleanup=Cleanup(temp.clone());
    #[cfg(windows)]
    let _owner_lock = worker_list_lock(&temp.join(".alirdrive-worker-owner-v1"), true).map_err(|e| e.to_string())?;
    let target=destination.target()?;
    if upload {
        let loc = destination.remote().ok_or("Missing upload destination")?;
        let mut dirs = upload_dirs;
        dirs.sort_by_key(|p| p.matches('/').count());
        // Avoid concurrent creation of the same Drive folder by separate processes.
        for relative in std::iter::once(String::new()).chain(dirs) {
            if cancelled(model,job.id) || model.engine.is_shutting_down() { return Err("Transfer cancelled.".into()); }
            let folder = if relative.is_empty() { loc.clone() } else { loc.with_path(files::join(&loc.path,&relative)) };
            let folder_target = folder.target(false)?;
            model.engine.capture_args(settings,&["mkdir","--",&folder_target],false)?;
            files::unique_drive_item(&model.engine,settings,&folder)?;
        }
    }
    let mut tasks=Vec::new();
    for (n,group) in groups.iter().enumerate() {
        if group.is_empty(){continue;}
        let list=temp.join(format!("{n}.txt"));
        std::fs::write(&list,group.join("\n")+"\n").map_err(|e|e.to_string())?;
        tasks.push((links[n % links.len()].ipv4[0].clone(),list,loads[n],group.len() as u64));
    }
    { let mut q=model.queue.queue.lock(); q.shared_samples.insert(job.id);
      if let Some(r)=q.records.iter_mut().find(|r|r.job.id==job.id){r.job.resolved_destination=Some(destination.clone());r.job.status=Status::Running;log(&mut r.job,format!("Folder V4.1: {} batches; up to {} network workers; existing destination: {}",tasks.len(),links.len(),existing.is_some()));publish(app,&r.job);}
      model.queue.persist(&mut q)?; }
    let completed=Mutex::new((0u64,0u64));
    let active=Mutex::new(HashMap::<PathBuf,Progress>::new());
    let file_count=groups.iter().map(|g|g.len() as u64).sum::<u64>();
    { let mut q=model.queue.queue.lock(); if let Some(r)=q.records.iter_mut().find(|r|r.job.id==job.id){r.job.progress.total_bytes=total;r.job.progress.total_transfers=file_count;publish(app,&r.job);} }
    let worker_count = if upload { links.len().min(tasks.len()) } else { tasks.len() };
    let mut initial = Vec::new();
    let mut backlog = std::collections::VecDeque::new();
    for (n, task) in tasks.into_iter().enumerate() {
        if n < worker_count { initial.push(task); } else { backlog.push_back(task); }
    }
    let backlog = Mutex::new(backlog);
    thread::scope(|scope| -> Result<()> {
        let mut workers=Vec::new();
        for (ip,list,bytes,count) in initial {
            let completed=&completed; let target=&target; let active=&active; let backlog=&backlog;
            workers.push(scope.spawn(move || -> Result<()> {
                let mut next = Some((ip.clone(),list,bytes,count));
                while let Some((_,list,bytes,count)) = next.take() {
                // Retry only this disjoint group; never overwrite a mismatching existing file.
                let mut failures=0u32;
                let mut previous=ip.clone();
                loop {
                    if cancelled(model,job.id)||model.engine.is_shutting_down(){return Err("Transfer cancelled.".into());}
                    let mut available=crate::network::discover_adapters().unwrap_or_default();
                    available.retain(|a|a.eligible&&!a.ipv4.is_empty());
                    if available.is_empty(){
                        thread::sleep(std::time::Duration::from_secs(2)); continue;
                    }
                    let selected=if failures==0 {available.iter().find(|a|a.ipv4.contains(&ip))} else {available.iter().find(|a|!a.ipv4.contains(&previous))}.unwrap_or(&available[0]);
                    let bind=selected.ipv4[0].clone();
                    previous=bind.clone();
                    let rate={let q=model.queue.queue.lock();q.network_profiles.get(&format!("{}:{}",selected.id,upload)).copied().unwrap_or(0.0)};
                    // Keep the user-selected chunk size as the memory ceiling.
                    let cap=settings.drive_chunk_mib;
                    let chunk=if upload && rate>0.0 && rate<2_000_000.0 {cap.min(8)} else if upload && rate>0.0 && rate<5_000_000.0 {cap.min(16)} else {cap};
                    let mut success=true;
                    for operation in ["copy","check"] {
                        if cancelled(model,job.id)||model.engine.is_shutting_down(){return Err("Transfer cancelled.".into());}
                        let mut cmd=model.engine.command(executable,settings);
                        cmd.args([operation,"--bind",&bind,"--files-from-raw"]).arg(&list);
                        if operation=="copy" {
                            cmd.args(["--use-json-log","--log-level","INFO","--stats","1s","--stats-log-level","INFO"]);
                            cmd.args(["--checksum","--immutable","--transfers","1","--checkers","2","--retries","1","--low-level-retries","2","--contimeout","10s","--timeout","30s","--drive-chunk-size",&format!("{}M",chunk)]);
                        } else {
                            cmd.args(["--one-way","--checkers","1","--contimeout","10s","--timeout","30s"]);
                        }
                        cmd.args(["--",source_target,target]);
                        let (child,stdout,stderr)={let mut q=model.queue.queue.lock();if q.cancelling.contains(&job.id) || q.pausing.contains(&job.id)||model.engine.is_shutting_down(){return Err("Transfer cancelled.".into());}let p=model.engine.spawn(cmd)?;q.children.entry(job.id).or_default().push(p.0.clone());p};
                        let drain=thread::spawn(move||io::copy(&mut BufReader::new(stdout),&mut io::sink()));
                        for line in BufReader::new(stderr).lines().map_while(std::result::Result::ok) {
                            if operation != "copy" { continue; }
                            if let Ok(entry)=serde_json::from_str::<RcloneLog>(&line) {
                                if let Some(stats)=entry.stats {
                                    let mut live=stats;
                                    live.bytes=live.bytes.min(bytes);
                                    live.transfers=live.transfers.min(count);
                                    // Preserve per-file stats from each worker.
                                    let mut all=active.lock();
                                    all.insert(list.clone(),live.clone());
                                    let c=completed.lock();
                                    let b=(c.0+all.values().map(|p|p.bytes).sum::<u64>()).min(total);
                                    let n=(c.1+all.values().map(|p|p.transfers).sum::<u64>()).min(file_count);
                                    let speed=all.values().map(|p|p.speed.max(0.0)).sum::<f64>();
                                    let mut q=model.queue.queue.lock();
                                    if let Some(r)=q.records.iter_mut().find(|r|r.job.id==job.id) {
                                        r.job.progress.transferring=Some(all.values().flat_map(|p| p.transferring.iter().flatten().cloned()).collect());
                                        r.job.progress.bytes=b;r.job.progress.total_bytes=total;
                                        r.job.progress.transfers=n;r.job.progress.total_transfers=file_count;
                                        r.job.progress.speed=speed;r.job.progress.eta=if speed>0.0 {Some(total.saturating_sub(b) as f64/speed)} else {None};
                                        publish(app,&r.job);
                                    }
                                }
                            }
                        }
                        let status=model.engine.wait(&child,None);let _=drain.join();
                        {let mut q=model.queue.queue.lock();if let Some(v)=q.children.get_mut(&job.id){v.retain(|c|!Arc::ptr_eq(c,&child));}}
                        if !status?.success(){success=false;break;}
                    }
                    if success {break;}
                    active.lock().remove(&list);
                    failures+=1;
                    {let mut q=model.queue.queue.lock();if let Some(r)=q.records.iter_mut().find(|r|r.job.id==job.id){log(&mut r.job,format!("Folder recovery: retry {failures} after failure on {bind}"));publish(app,&r.job);}}
                    if failures>=12{return Err("Folder recovery exhausted; existing files were not overwritten".into());}
                    thread::sleep(std::time::Duration::from_secs(2));
                }
                let mut all=active.lock(); all.remove(&list);
                let mut c=completed.lock();c.0+=bytes;c.1+=count;
                let mut q=model.queue.queue.lock();if let Some(r)=q.records.iter_mut().find(|r|r.job.id==job.id){r.job.progress.transferring=Some(all.values().flat_map(|p| p.transferring.iter().flatten().cloned()).collect());r.job.progress.bytes=(c.0+all.values().map(|p|p.bytes).sum::<u64>()).min(total);r.job.progress.total_bytes=total;r.job.progress.transfers=(c.1+all.values().map(|p|p.transfers).sum::<u64>()).min(file_count);r.job.progress.total_transfers=file_count;r.job.progress.speed=all.values().map(|p|p.speed.max(0.0)).sum::<f64>();r.job.progress.eta=if r.job.progress.speed>0.0 {Some(total.saturating_sub(r.job.progress.bytes) as f64/r.job.progress.speed)} else {None};publish(app,&r.job);}
                drop(q); drop(c); drop(all);
                next = backlog.lock().pop_front();
                }
                Ok(())
            }));
        }
        let mut failure=None;
        for w in workers { match w.join(){Ok(Ok(()))=>{},Ok(Err(e))=>{failure=Some(e);},Err(_)=>{failure=Some("Folder worker panicked".into());}} }
        if let Some(e)=failure{Err(e)}else{Ok(())}
    })?;
    Ok(Some(destination.name().to_owned()))
}


// Experimental native path: new binary files on system-default networking.
async fn native_download(model: &Arc<AppState>, app: &AppHandle, settings: &Settings, job: &Job) -> Result<Option<String>> {
    use crate::drive_api::{self, DriveApi, DriveItem};
    use sha2::{Digest, Sha256};
    use std::io::Write;
    use std::time::Duration;
    let request = &job.request;
    let (Some(location), Endpoint::Local { path }, Some(id)) =
        (request.source.remote(), &request.destination, &request.drive_file_id) else { return Ok(None) };
    if request.directory || request.action != Action::Copy || settings.bandwidth_kib != 0
        || !matches!(request.conflict, Conflict::Skip | Conflict::Fail)
        || Path::new(path).exists() || location.drive_id.is_some() {
        return Ok(None);
    }
    // Auto with one usable adapter can stream directly, bound to the scheduler's IP.
    let mode = model.settings.lock().network_bind.clone();
    if mode == "auto" {
        let adapters = crate::network::discover_adapters().unwrap_or_default();
        if adapters.iter().filter(|a| a.eligible && !a.ipv4.is_empty()).count() != 1 {
            return Ok(None);
        }
    } else if !mode.is_empty() {
        return Ok(None);
    }
    let bind = if mode == "auto" {
        match settings.network_bind.parse::<std::net::IpAddr>() {
            Ok(ip) => Some(ip),
            Err(_) => return Ok(None),
        }
    } else { None };
    let item = DriveItem { remote: location.remote.clone(), id: id.clone() };
    item.validate()?;
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct NativeMeta {
        name: String,
        mime_type: String,
        size: Option<String>,
        sha256_checksum: Option<String>,
        trashed: bool,
        capabilities: drive_api::Capabilities,
    }
    let start = Instant::now();
    let h2 = std::env::var("ALIRDRIVE_HTTP_MODE").as_deref() == Ok("h2");
    let configure = |builder: reqwest::ClientBuilder| if h2 { builder.http2_adaptive_window(true) } else { builder.http1_only() };
    // Separate streaming client: no 20-second total request timeout.
    static HTTP: std::sync::OnceLock<std::result::Result<reqwest::Client, reqwest::Error>> = std::sync::OnceLock::new();
    static BOUND: std::sync::OnceLock<Mutex<HashMap<std::net::IpAddr, reqwest::Client>>> = std::sync::OnceLock::new();
    let client = if let Some(ip) = bind {
        let mut clients = BOUND.get_or_init(|| Mutex::new(HashMap::new())).lock();
        if let Some(client) = clients.get(&ip) { client.clone() } else {
            let client = configure(reqwest::Client::builder()).https_only(true)
                .redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(8))
                .read_timeout(Duration::from_secs(15)).local_address(ip).build()
                .map_err(|_| "Could not initialize bound native download.")?;
            if clients.len() >= 8 { clients.clear(); }
            clients.insert(ip, client.clone());
            client
        }
    } else { HTTP.get_or_init(|| configure(reqwest::Client::builder()).https_only(true)
        .redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(15)).build()).as_ref().map_err(|_| "Could not initialize native download.")?.clone() };
    let token = match DriveApi::token(model, &item, None).await { Ok(t) => t, Err(_) => return Ok(None) };
    let token_ms = start.elapsed().as_millis();
    let send_meta = |credential: &str| client.get(item.url(&[]))
        .query(&[("fields","name,mimeType,size,sha256Checksum,trashed,capabilities(canDownload)"),("supportsAllDrives","true")])
        .timeout(Duration::from_secs(20)).bearer_auth(credential);
    let send = |credential: &str| client.get(item.url(&[]))
        .query(&[("alt","media"),("supportsAllDrives","true")]).bearer_auth(credential);
    // Both requests belong to the explicitly requested download. Do not write
    // media until fresh metadata and permissions have been validated.
    let (metadata, media) = tokio::join!(send_meta(&token).send(), send(&token).send());
    let (mut metadata, mut response) = match (metadata, media) {
        (Ok(m), Ok(r)) => (m,r), _ => return Ok(None),
    };
    if metadata.status() == reqwest::StatusCode::UNAUTHORIZED || response.status() == reqwest::StatusCode::UNAUTHORIZED {
        drop(metadata); drop(response);
        let refreshed = DriveApi::token(model, &item, Some(&token)).await?;
        let (m,r) = tokio::join!(send_meta(&refreshed).send(), send(&refreshed).send());
        (metadata,response) = match (m,r) { (Ok(m),Ok(r)) => (m,r), _ => return Ok(None) };
    }
    let metadata = match drive_api::checked(metadata) { Ok(m) => m, Err(_) => return Ok(None) };
    let metadata_ms = start.elapsed().as_millis();
    let meta: NativeMeta = drive_api::decode(metadata).await?;
    if meta.trashed || meta.name != request.source.name() {
        return Err("Selected Drive file changed. Refresh the folder and select it again.".into());
    }
    let Some(total) = meta.size.and_then(|s| s.parse::<u64>().ok()) else { return Ok(None) };
    let Some(hash) = meta.sha256_checksum.filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())) else { return Ok(None) };
    if mode == "auto" && total >= 128 * 1024 * 1024 && std::env::var("ALIRDRIVE_NETWORK_BOOST").as_deref() == Ok("1") { return Ok(None); }
    if total == 0 || !meta.capabilities.can_download
        || meta.mime_type.starts_with("application/vnd.google-apps.") {
        return Ok(None);
    }
    if cancelled(model, job.id) || model.engine.is_shutting_down() { return Err("Transfer cancelled.".into()); }
    if response.status() != reqwest::StatusCode::OK || response.content_length().is_some_and(|n| n != total) { return Ok(None); }
    let protocol = format!("{:?}", response.version());
    let dest = Path::new(path);
    let parent = dest.parent().ok_or("Missing destination folder.")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| "Could not create a temporary download name.")?;
    let name = nonce.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let temp = parent.join(format!(".alirdrive-native-{name}.part"));
    struct Cleanup(PathBuf);
    impl Drop for Cleanup { fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); } }
    let file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temp).map_err(|e| e.to_string())?;
    let cleanup = Cleanup(temp);
    // Declare file after cleanup so Windows closes the handle before cleanup on error.
    let mut file = std::io::BufWriter::with_capacity(1024 * 1024, file);
    {
        let mut q = model.queue.queue.lock();
        if q.cancelling.contains(&job.id) || q.pausing.contains(&job.id) { return Err("Transfer cancelled.".into()); }
        if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
            r.job.resolved_destination = Some(request.destination.clone());
            r.job.status = Status::Running;
            r.job.progress.total_bytes = total;
            r.job.progress.total_transfers = 1;
            log(&mut r.job, format!("Performance V6.4: token {token_ms} ms; concurrent headers {metadata_ms} ms; response ready {} ms", start.elapsed().as_millis()));
            publish(app, &r.job);
        }
        model.queue.persist(&mut q)?;
    }
    let mut digest = Sha256::new();
    let mut received = 0u64;
    let transfer_start = Instant::now();
    let mut last = Instant::now();
    let mut sample_bytes = 0u64;
    let mut smoothed_speed = 0.0f64;
    let mut peak_speed = 0.0f64;
    let mut network_time = Duration::ZERO;
    let mut write_time = Duration::ZERO;
    let mut hash_time = Duration::ZERO;
    let mut ui_time = Duration::ZERO;
    let mut chunks = 0u64;
    let mut cancel_tick = tokio::time::interval(Duration::from_millis(100));
    cancel_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let wait_start = Instant::now();
        let chunk = {
            let next = response.chunk();
            tokio::pin!(next);
            loop {
                tokio::select! {
                    biased;
                    _ = cancel_tick.tick() => {
                        if cancelled(model, job.id) || model.engine.is_shutting_down() { return Err("Transfer cancelled.".into()); }
                    }
                    result = &mut next => break result.map_err(|_| drive_api::NETWORK)?,
                }
            }
        };
        network_time += wait_start.elapsed();
        let Some(chunk) = chunk else { break };
        chunks += 1;
        if received == 0 {
            let mut q = model.queue.queue.lock();
            if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
                log(&mut r.job, format!("Native download: first bytes in {} ms", start.elapsed().as_millis()));
                publish(app, &r.job);
            }
        }
        received = received.checked_add(chunk.len() as u64).ok_or("Invalid download length.")?;
        if received > total { return Err("Drive returned unexpected download length.".into()); }
        let phase = Instant::now();
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        write_time += phase.elapsed();
        let phase = Instant::now();
        digest.update(&chunk);
        hash_time += phase.elapsed();
        if last.elapsed() >= Duration::from_millis(500) || received == total {
            let ui_start = Instant::now();
            let instantaneous = received.saturating_sub(sample_bytes) as f64 / last.elapsed().as_secs_f64().max(0.001);
            if last.elapsed() >= Duration::from_millis(500) { peak_speed = peak_speed.max(instantaneous); }
            smoothed_speed = if smoothed_speed == 0.0 { instantaneous } else { 0.35 * instantaneous + 0.65 * smoothed_speed };
            let speed = smoothed_speed;
            sample_bytes = received;
            let mut q = model.queue.queue.lock();
            if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
                r.job.progress.bytes = received;
                r.job.progress.speed = speed;
                r.job.progress.eta = Some((total-received) as f64 / speed.max(1.0));
                publish(app, &r.job);
            }
            ui_time += ui_start.elapsed();
            last = Instant::now();
        }
    }
    let body_ms = transfer_start.elapsed().as_millis();
    let finalize_start = Instant::now();
    let actual = digest.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>();
    if received != total || !actual.eq_ignore_ascii_case(&hash) { return Err("Native download SHA-256 or length mismatch.".into()); }
    file.flush().map_err(|e| e.to_string())?;
    file.get_ref().sync_all().map_err(|e| e.to_string())?;
    drop(file);
    let mut q = model.queue.queue.lock();
    if q.cancelling.contains(&job.id) || q.pausing.contains(&job.id) || model.engine.is_shutting_down() { return Err("Transfer cancelled.".into()); }
    std::fs::hard_link(&cleanup.0, dest).map_err(|e| format!("Cannot safely publish download: {e}"))?;
    if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
        r.job.progress.bytes = total;
        r.job.progress.transfers = 1;
        log(&mut r.job, format!("Performance V6.4: {protocol}; body {body_ms} ms; finalization {} ms; total {} ms; SHA-256 verified", finalize_start.elapsed().as_millis(), start.elapsed().as_millis()));
        log(&mut r.job, format!("Native diagnostics V6.4: network wait {} ms; disk writes {} ms; SHA-256 {} ms; UI {} ms; chunks {chunks}; peak {:.2} MiB/s; average {:.2} MiB/s", network_time.as_millis(), write_time.as_millis(), hash_time.as_millis(), ui_time.as_millis(), peak_speed / 1048576.0, received as f64 / transfer_start.elapsed().as_secs_f64().max(0.001) / 1048576.0));
        publish(app, &r.job);
    }
    Ok(Some(request.destination.name().to_owned()))
}

fn execute(
    model: &Arc<AppState>,
    app: &AppHandle,
    settings: &Settings,
    job: &Job,
    failed: &mut HashSet<String>,
) -> Result<String> {
    let engine = &model.engine;
    let request = &job.request;
    if cancelled(model, job.id) {
        return Err("Transfer cancelled.".into());
    }
    if let Some(output) = tauri::async_runtime::block_on(native_download(model, app, settings, job))? {
        return Ok(output);
    }
    let (executable, _) = engine.resolve(settings)?;
    if let Endpoint::Local { path } = &request.source {
        let meta = Path::new(path)
            .metadata()
            .map_err(|e| format!("Cannot open source: {e}"))?;
        if (request.directory && !meta.is_dir()) || (!request.directory && !meta.is_file()) {
            return Err("The source changed type. Select it again.".into());
        }
    }
    let source_target = request.source.target()?;
    if request.source.remote().is_some() {
        let source_item = engine
            .stat(settings, &executable, &source_target)?
            .ok_or("The source no longer exists.")?;
        if source_item.is_dir != request.directory {
            return Err("The source changed type. Refresh the folder and select it again.".into());
        }
    }
    if cancelled(model, job.id) {
        return Err("Transfer cancelled.".into());
    }
    if request.action == Action::Move {
        if let Some(source) = request.source.remote() {
            if files::location_remote(engine, settings, source, false)?.kind == "drive" {
                files::unique_drive_item(engine, settings, source)?;
            }
        }
    }
    let mut destination = request.destination.clone();
    let existing = exists(engine, settings, &executable, &destination)?;
    if matches!(request.conflict, Conflict::Fail) && existing.is_some() {
        return Err("An item with this name already exists in the destination.".into());
    }
    if request.conflict == Conflict::Rename && existing.is_some() {
        let mut available = None;
        for index in 1..=1000 {
            if cancelled(model, job.id) {
                return Err("Transfer cancelled.".into());
            }
            let candidate = rename_candidate(&destination, request.directory, index)?;
            if exists(engine, settings, &executable, &candidate)?.is_none() {
                available = Some(candidate);
                break;
            }
        }
        destination = available.ok_or("Could not find an unused destination name.")?;
    } else if existing.is_some_and(|directory| directory != request.directory) {
        return Err("The destination name is occupied by an item of a different type.".into());
    }
    if request.conflict == Conflict::Skip && !request.directory && existing.is_some() {
        return Ok("Skipped existing file".into());
    }
    if let Some(location) = destination.remote() {
        if existing.is_some()
            && request.conflict == Conflict::Overwrite
            && files::location_remote(engine, settings, location, false)?.kind == "drive"
        {
            files::unique_drive_item(engine, settings, location)?;
        }
    }
    if let Some(output) = parallel_folder(model, app, settings, job, &executable, &destination, &source_target, existing)? { return Ok(output); }
    if let Some(output) = parallel_download(model, app, settings, job, &executable, &destination, &source_target)? { return Ok(output); }
    if !request.directory && request.source.remote().is_some() && matches!(&destination, Endpoint::Local { .. }) {
        let mut q = model.queue.queue.lock();
        if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
            log(&mut r.job, "Download engine: standard Rclone streaming".into());
            publish(app, &r.job);
        }
    }
    if request.directory { let mut q=model.queue.queue.lock(); if let Some(r)=q.records.iter_mut().find(|r|r.job.id==job.id){log(&mut r.job,"Folder: standard Rclone fallback".into());publish(app,&r.job);} }
    let target = destination.target()?;
    let output_name = destination.name().to_owned();
    let mut command = engine.command(&executable, settings);
    let mut upload_chunk = settings.drive_chunk_mib;
    if matches!(&request.source, Endpoint::Local { .. }) && !request.directory && model.settings.lock().network_bind == "auto" {
        let adapters = crate::network::discover_adapters().unwrap_or_default();
        if let Some(adapter) = adapters.iter().find(|a| a.eligible && a.ipv4.contains(&settings.network_bind)) {
            let rate = model.queue.queue.lock().network_profiles.get(&format!("{}:true",adapter.id)).copied().unwrap_or(0.0);
            if rate > 0.0 && rate < 2_000_000.0 { upload_chunk = upload_chunk.min(8); }
            else if rate > 0.0 && rate < 5_000_000.0 { upload_chunk = upload_chunk.min(16); }
            let mut q = model.queue.queue.lock();
            if let Some(r) = q.records.iter_mut().find(|r| r.job.id == job.id) {
                log(&mut r.job,format!("Upload V4: adapter {}; chunk {} MiB",adapter.name,upload_chunk));
                publish(app,&r.job);
            }
        }
    }
    let operation = match (request.action, request.directory) {
        (Action::Copy, false) => "copyto",
        (Action::Copy, true) => "copy",
        (Action::Move, _) => "moveto",
    };
    command.args([
        operation,
        "--use-json-log",
        "--log-level",
        "INFO",
        "--stats",
        "1s",
        "--stats-log-level",
        "INFO",
        "--transfers",
        &settings.files_per_job.to_string(),
        "--checkers",
        "4",
        "--retries",
        &settings.retries.to_string(),
        "--low-level-retries",
        &settings.retries.to_string(),
        "--drive-chunk-size",
        &format!("{}M", upload_chunk),
    ]);
    if request.directory {
        command.arg("--create-empty-src-dirs");
    }
    if !settings.network_bind.is_empty() {
        command.args(["--bind", settings.network_bind.as_str()]);
    }
    if settings.bandwidth_kib > 0 {
        command.args(["--bwlimit", &format!("{}k", settings.bandwidth_kib)]);
    }
    match request.conflict {
        Conflict::Skip | Conflict::Rename | Conflict::Fail => {
            command.arg("--ignore-existing");
        }
        Conflict::Overwrite => {
            command.arg("--ignore-times");
        }
    }
    command.args(["--", &source_target, &target]);
    let (child, stdout, stderr) = {
        let mut queue = model.queue.queue.lock();
        if queue.cancelling.contains(&job.id) || queue.pausing.contains(&job.id) {
            return Err("Transfer cancelled.".into());
        }
        if let Some(record) = queue.records.iter_mut().find(|r| r.job.id == job.id) {
            record.job.resolved_destination = Some(destination);
            model.queue.persist(&mut queue)?;
        }
        let output = engine.spawn(command)?;
        queue.children.insert(job.id, vec![output.0.clone()]);
        if let Some(record) = queue.records.iter_mut().find(|r| r.job.id == job.id) {
            record.job.status = Status::Running;
            publish(app, &record.job);
        }
        output
    };
    let drain = thread::spawn(move || io::copy(&mut BufReader::new(stdout), &mut io::sink()));
    for line in BufReader::new(stderr)
        .lines()
        .map_while(std::result::Result::ok)
    {
        let Ok(entry) = serde_json::from_str::<RcloneLog>(&line) else {
            continue;
        };
        let mut queue = model.queue.queue.lock();
        let Some(record) = queue.records.iter_mut().find(|r| r.job.id == job.id) else {
            continue;
        };
        if let Some(mut stats) = entry.stats {
            if let Some(files) = &mut stats.transferring {
                for file in files.iter_mut() {
                    file.name = engine::sanitize(&file.name);
                }
            }
            record.job.progress = stats;
            publish(app, &record.job);
            continue;
        }
        if entry.level == "error" {
            if let Some(name) = entry.object {
                failed.insert(name);
            }
            log(&mut record.job, engine::sanitize(&entry.msg));
        } else if entry.size.is_some() {
            if let Some(name) = entry.object {
                failed.remove(&name);
            }
        }
    }
    let status = engine.wait(&child, None);
    let _ = drain.join();
    let status = status?;
    if !status.success() {
        return Err(format!(
            "Rclone transfer exited with {status}. See the transfer log for details."
        ));
    }
    Ok(output_name)
}

fn run_job(model: Arc<AppState>, app: AppHandle, settings: Settings, job: Job) {
    let started = Instant::now();
    let mut failed = HashSet::new();
    let result = execute(&model, &app, &settings, &job, &mut failed);
    {
        let mut queue = model.queue.queue.lock();
        queue.children.remove(&job.id);
        queue.network_assignments.remove(&job.id);
        let cancelled = queue.cancelling.remove(&job.id);
        let paused = queue.pausing.remove(&job.id);
        if model.engine.is_shutting_down() {
            return;
        }
        let assignment = queue.adaptive_assignments.remove(&job.id);
        let shared = queue.shared_samples.remove(&job.id);
        if !cancelled && !paused && !shared && result.is_ok() {
            if let Some((adapter, upload)) = assignment {
                let sample = queue.records.iter().find(|r| r.job.id == job.id)
                    .map(|r| (r.job.progress.bytes, r.job.progress.speed, r.job.progress.errors));
                if let Some((bytes, speed, errors)) = sample {
                    if bytes >= 8 * 1024 * 1024 && speed.is_finite() && speed > 0.0 && errors == 0 {
                        let key = format!("{}:{}", adapter, upload);
                        let old = queue.network_profiles.get(&key).copied().unwrap_or(speed);
                        queue.network_profiles.insert(key, old * 0.7 + speed * 0.3);
                        if let Err(error) = engine::write_json(&model.data_dir.join("network-performance.json"), &queue.network_profiles) {
                            model.record_log(&format!("Could not save network performance: {error}"));
                        }
                    }
                }
            }
        }
        if let Some(record) = queue.records.iter_mut().find(|r| r.job.id == job.id) {
            record.job.ended = Some(timestamp());
            record.job.elapsed_seconds = Some(started.elapsed().as_secs_f64());
            record.job.progress.transferring = None;
            record.job.status = if cancelled {
                log(&mut record.job, "Transfer cancelled.".into());
                Status::Cancelled
            } else if paused && result.is_err() {
                record.job.ended = None;
                record.job.progress.speed = 0.0;
                record.job.progress.eta = None;
                log(&mut record.job, "Transfer paused; resume will revalidate saved data.".into());
                Status::Paused
            } else {
                match result {
                    Ok(output) => {
                        record.job.output = Some(output);
                        Status::Completed
                    }
                    Err(error) => {
                        log(&mut record.job, engine::sanitize(&error));
                        record.job.failed_files = failed.len();
                        Status::Failed
                    }
                }
            };
            let finished = record.job.clone();
            if let Err(error) = model.queue.persist(&mut queue) {
                model.record_log(&error);
            }
            if finished.status == Status::Failed {
                model.record_log(&format!(
                    "Transfer {} failed. {}",
                    finished.id,
                    finished.logs.last().map(String::as_str).unwrap_or_default()
                ));
            }
            publish(&app, &finished);
        }
    }
    pump(&model, &app);
}

// Delete only a registered, structurally valid checkpoint; never recurse.
fn clean_registered_checkpoint(path: &Path, record: &Record, remaining: &[Record]) -> Result<()> {
    use sha2::{Digest, Sha256};
    let safe = |p: &Path, directory: bool| -> Result<()> {
        let m = std::fs::symlink_metadata(p).map_err(|e| e.to_string())?;
        if m.file_type().is_symlink() || (directory && !m.is_dir()) || (!directory && !m.is_file()) { return Err("Unsafe cleanup path".into()); }
        #[cfg(windows)]
        { use std::os::windows::fs::MetadataExt; if m.file_attributes() & 0x400 != 0 { return Err("Cleanup reparse point rejected".into()); } }
        Ok(())
    };
    if !path.is_absolute() { return Err("Relative checkpoint path".into()); }
    if !path.exists() { return Ok(()); }
    for ancestor in path.ancestors() { safe(ancestor, true)?; }
    let manifest = path.join("identity.json");
    safe(&manifest, false)?;
    if std::fs::metadata(&manifest).map_err(|e|e.to_string())?.len() > 65536 { return Err("Oversized checkpoint identity".into()); }
    let identity = std::fs::read(&manifest).map_err(|e|e.to_string())?;
    let (config, source, dest, id, total, hash): (PathBuf, String, String, String, u64, String) = serde_json::from_slice(&identity).map_err(|e|e.to_string())?;
    let key = Sha256::digest(&identity).iter().map(|b|format!("{b:02x}")).collect::<String>();
    if path.file_name().and_then(|n|n.to_str()) != Some(format!(".alirdrive-resume-{key}").as_str()) || Path::new(&dest).parent() != path.parent() || id.is_empty() || total < 128*1024*1024 || hash.len()!=64 || !hash.bytes().all(|b|b.is_ascii_hexdigit()) || !same_config_path(&config.to_string_lossy(), &record.config) { return Err("Checkpoint identity mismatch".into()); }
    let endpoint = Endpoint::Local { path: dest };
    if !overlaps(&endpoint, &record.job.request.destination) && !record.job.resolved_destination.as_ref().is_some_and(|d|overlaps(d,&endpoint)) { return Err("Checkpoint destination mismatch".into()); }
    if source.is_empty() || remaining.iter().any(|r| r.job.checkpoint.as_deref()==Some(path) || overlaps(&endpoint,&r.job.request.destination) || r.job.resolved_destination.as_ref().is_some_and(|d|overlaps(d,&endpoint))) { return Ok(()); }
    let assembled=path.join("complete");
    safe(&assembled,false)?;
    if std::fs::metadata(&assembled).map_err(|e|e.to_string())?.len()!=total { return Err("Checkpoint size mismatch".into()); }
    let mut markers=Vec::new();
    for entry in std::fs::read_dir(path).map_err(|e|e.to_string())? {
        let entry=entry.map_err(|e|e.to_string())?;
        let p=entry.path(); safe(&p,false)?;
        if p==manifest || p==assembled { continue; }
        let name=entry.file_name();
        let offset=name.to_str().and_then(|n|n.strip_prefix("range-")).and_then(|n|n.strip_suffix(".done")).and_then(|n|n.parse::<u64>().ok()).ok_or("Unknown checkpoint entry")?;
        if offset>=total || offset%(32*1024*1024)!=0 || std::fs::metadata(&p).map_err(|e|e.to_string())?.len()!=8 { return Err("Invalid checkpoint marker".into()); }
        markers.push(p);
    }
    for p in markers { std::fs::remove_file(p).map_err(|e|e.to_string())?; }
    std::fs::remove_file(assembled).map_err(|e|e.to_string())?;
    std::fs::remove_file(manifest).map_err(|e|e.to_string())?;
    std::fs::remove_dir(path).map_err(|e|e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn delete_transfer_history(state: State<'_, Arc<AppState>>, ids: Vec<u64>) -> Result<Vec<u64>> {
    let mut q = state.queue.queue.lock();
    // Preserve session totals and retry metadata while any transfer is active.
    if q.records.iter().any(|r| r.job.status.active()) {
        return Err("Wait until all active transfers finish before clearing history.".into());
    }
    let selected: HashSet<u64> = ids.into_iter().collect();
    let previous = q.records.clone();
    let removed: Vec<u64> = q.records.iter().filter(|r| !r.job.status.active() && selected.contains(&r.job.id)).map(|r| r.job.id).collect();
    q.records.retain(|r| r.job.status.active() || !selected.contains(&r.job.id));
    if let Err(e) = state.queue.persist(&mut q) { q.records = previous; return Err(e); }
    // History is committed first. Cleanup failure must not undo history deletion.
    for record in previous.iter().filter(|r| selected.contains(&r.job.id)) {
        if let Some(path) = &record.job.checkpoint {
            if let Err(error) = clean_registered_checkpoint(path, record, &q.records) {
                state.record_log(&format!("Checkpoint cleanup skipped: {}", engine::sanitize(&error)));
            }
        }
    }
    Ok(removed)
}

#[tauri::command]
pub async fn transfer_jobs(state: State<'_, Arc<AppState>>) -> Result<Vec<Job>> {
    Ok(state
        .queue
        .queue
        .lock()
        .records
        .iter()
        .map(|r| r.job.clone())
        .collect())
}

#[tauri::command]
pub async fn enqueue_transfers(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    requests: Vec<Request>,
) -> Result<()> {
    enqueue(app, state.inner().clone(), requests, None, None).await
}

async fn enqueue(
    app: AppHandle,
    model: Arc<AppState>,
    requests: Vec<Request>,
    original_config: Option<String>,
    retry_id: Option<u64>,
) -> Result<()> {
    blocking(move || {
        let _config = model
            .config_change
            .try_lock()
            .ok_or("Wait for the remote configuration change to finish.")?;
        let settings = model.settings.lock().clone();
        if requests.is_empty() || requests.len() > MAX_ACTIVE {
            return Err("Select between 1 and 1000 items.".into());
        }
        // The engine passes this exact path to every Rclone command.
        let config = model
            .engine
            .config_path(&settings)
            .to_str()
            .ok_or("Could not identify the active Rclone configuration.")?;
        if original_config.is_some_and(|original| !same_config_path(&original, config)) {
            return Err(
                "Switch to the original Rclone configuration before retrying this transfer.".into(),
            );
        }
        let remotes = crate::accounts::list(&model.engine, &settings)?;
        for request in &requests {
            request.validate()?;
            for endpoint in [&request.source, &request.destination] {
                if let Endpoint::Local { path } = endpoint {
                    protect_config(Path::new(path), config, request.directory)?;
                    protect_app_data(Path::new(path), &model.data_dir, request.directory)?;
                } else if let Some(location) = endpoint.remote() {
                    if !remotes.iter().any(|r| {
                        r.name == location.remote
                            && (location.drive_id.is_none() || r.kind == "drive")
                    }) {
                        return Err("A transfer remote is missing or incompatible.".into());
                    }
                }
            }
        }
        let added = if let Some(id) = retry_id {
            let mut q = model.queue.queue.lock();
            if q.records.iter().filter(|r| r.job.status.active() && r.job.id != id).count() >= MAX_ACTIVE {
                return Err("Active queue is full.".into());
            }
            let previous = q.records.clone();
            let record = q.records.iter_mut().find(|r| r.job.id == id).ok_or("Transfer not found.")?;
            if !matches!(record.job.status, Status::Failed | Status::Cancelled | Status::Interrupted | Status::Paused) {
                return Err("Transfer is no longer eligible for retry.".into());
            }
            if !same_config_path(&record.config, config) { return Err("Transfer configuration changed.".into()); }
            let job = &mut record.job;
            let prior = match job.status { Status::Failed => "failed", Status::Cancelled => "cancelled", Status::Paused => "paused", _ => "interrupted" };
            log(job, format!("Retry requested; previous attempt {prior}. Valid checkpoints will be reused."));
            job.request = requests.into_iter().next().ok_or("Missing retry request")?;
            job.status = Status::Queued;
            job.ended = None;
            job.progress = Progress::default();
            job.failed_files = 0;
            job.output = None;
            job.elapsed_seconds = None;
            let updated = job.clone();
            if let Err(error) = model.queue.persist(&mut q) { q.records = previous; return Err(error); }
            vec![updated]
        } else { model.queue.push(requests, config)? };
        for job in &added {
            publish(&app, job);
        }
        pump(&model, &app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn cancel_transfer(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: u64,
) -> Result<()> {
    let model = state.inner().clone();
    blocking(move || {
        {
            let mut queue = model.queue.queue.lock();
            let job = &mut queue
                .records
                .iter_mut()
                .find(|r| r.job.id == id)
                .ok_or("Transfer not found.")?
                .job;
            match job.status {
                Status::Queued | Status::Paused => {
                    job.status = Status::Cancelled;
                    job.ended = Some(timestamp());
                    publish(&app, job);
                    let record = queue.records.iter().find(|r| r.job.id == id).cloned();
                    model.queue.persist(&mut queue)?;
                    if let Some(record) = record {
                        if let Some(path) = &record.job.checkpoint {
                            let remaining: Vec<_> = queue.records.iter().filter(|r| r.job.id != id).cloned().collect();
                            if let Err(error) = clean_registered_checkpoint(path, &record, &remaining) { model.record_log(&format!("Checkpoint cleanup skipped: {}", engine::sanitize(&error))); }
                        }
                    }
                }
                Status::Preparing | Status::Running => {
                    queue.pausing.remove(&id);
                    queue.cancelling.insert(id);
                    if let Some(children) = queue.children.get(&id) {
                        for child in children { engine::terminate(child); }
                    }
                }
                _ => return Err("This transfer has already finished.".into()),
            }
        }
        pump(&model, &app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn pause_transfer(app: AppHandle, state: State<'_, Arc<AppState>>, id: u64) -> Result<()> {
    let model = state.inner().clone();
    blocking(move || {
        let mut q = model.queue.queue.lock();
        let record = q.records.iter().find(|r| r.job.id == id).ok_or("Transfer not found.")?;
        if record.job.request.action != Action::Copy || record.job.request.conflict != Conflict::Skip { return Err("Pause supports copy with Skip conflict policy only.".into()); }
        if q.cancelling.contains(&id) || q.pausing.contains(&id) { return Err("Transfer is already stopping.".into()); }
        match record.job.status {
            Status::Queued => {
                let previous = q.records.clone();
                let job = &mut q.records.iter_mut().find(|r| r.job.id == id).unwrap().job;
                job.status = Status::Paused;
                log(job, "Transfer paused before starting.".into());
                let updated = job.clone();
                if let Err(e) = model.queue.persist(&mut q) { q.records = previous; return Err(e); }
                publish(&app, &updated);
            }
            Status::Preparing | Status::Running => {
                q.pausing.insert(id);
                if let Some(children) = q.children.get(&id) { for child in children { engine::terminate(child); } }
            }
            _ => return Err("Transfer cannot be paused.".into()),
        }
        drop(q);
        pump(&model, &app);
        Ok(())
    }).await
}

#[tauri::command]
pub async fn retry_transfer(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: u64,
) -> Result<()> {
    let model = state.inner().clone();
    let request = {
        let queue = model.queue.queue.lock();
        let record = queue
            .records
            .iter()
            .find(|r| r.job.id == id)
            .ok_or("Transfer not found.")?;
        if !matches!(
            record.job.status,
            Status::Failed | Status::Cancelled | Status::Interrupted | Status::Paused
        ) {
            return Err("Only failed, cancelled or interrupted transfers can be retried.".into());
        }
        let mut request = record.job.request.clone();
        if request.conflict == Conflict::Rename {
            if let Some(destination) = &record.job.resolved_destination {
                request.destination = destination.clone();
                request.conflict = Conflict::Skip;
            }
        }
        (request, record.config.clone())
    };
    enqueue(app, model, vec![request.0], Some(request.1), Some(id)).await
}

#[tauri::command]
pub async fn open_download_location(state: State<'_, Arc<AppState>>, id: u64) -> Result<()> {
    let model = state.inner().clone();
    blocking(move || {
        let path = {
            let queue = model.queue.queue.lock();
            let job = &queue
                .records
                .iter()
                .find(|record| record.job.id == id)
                .ok_or("Transfer not found.")?
                .job;
            if job.status != Status::Completed {
                return Err("The download is not complete.".into());
            }
            let endpoint = job
                .resolved_destination
                .as_ref()
                .unwrap_or(&job.request.destination);
            let Endpoint::Local { path } = endpoint else {
                return Err("This transfer does not have a local download.".into());
            };
            let mut path = engine::local_path(path)?;
            if job.resolved_destination.is_none() {
                if let Some(output) = job.output.as_deref().filter(|output| {
                    *output != "Skipped existing file" && !output.contains(['/', '\\', ':'])
                }) {
                    path.set_file_name(output);
                }
            }
            if path.is_dir() {
                path
            } else {
                path.parent()
                    .ok_or("The download folder is unavailable.")?
                    .to_owned()
            }
        };
        if !path.is_dir() {
            return Err("The download folder is unavailable.".into());
        }
        let mut child = engine::hidden_command("explorer.exe")
            .arg(path)
            .spawn()
            .map_err(|_| "Could not open the download folder.")?;
        thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_history_config_paths_remain_compatible_with_the_explicit_config() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let config = root.join("Cargo.toml");
        let previous = root.join("src").join("..").join("Cargo.toml");
        assert!(same_config_path(
            config.to_str().unwrap(),
            previous.to_str().unwrap()
        ));
        assert!(!same_config_path(
            config.to_str().unwrap(),
            root.join("tauri.conf.json").to_str().unwrap()
        ));
    }

    fn remote(path: &str) -> Endpoint {
        Endpoint::Remote {
            location: Location {
                remote: "fixture".into(),
                path: path.into(),
                drive_id: None,
            },
        }
    }

    #[test]
    fn overlap_checks_respect_path_segment_boundaries() {
        assert!(overlaps(&remote("base"), &remote("base/file")));
        assert!(!overlaps(&remote("base"), &remote("basename/file")));
    }

    #[test]
    fn name_conflicts_preserve_extensions_and_dotfile_names() {
        assert_eq!(
            rename_candidate(&remote("folder/data.csv"), false, 2).unwrap(),
            remote("folder/data (2).csv")
        );
        assert_eq!(
            rename_candidate(&remote(".profile"), false, 1).unwrap(),
            remote(".profile (1)")
        );
        assert_eq!(
            rename_candidate(&remote("folder/data.csv"), true, 1).unwrap(),
            remote("folder/data.csv (1)")
        );
    }
}
