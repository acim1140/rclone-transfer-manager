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
}

impl Status {
    fn active(self) -> bool {
        matches!(self, Self::Queued | Self::Preparing | Self::Running)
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
    children: HashMap<u64, Process>,
    cancelling: HashSet<u64>,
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
            if record.job.status.active() {
                recovered = true;
                record.job.status = Status::Interrupted;
                record.job.ended = Some(timestamp());
                record.job.progress.transferring = None;
                record.job.logs.push("The application closed before this transfer finished. Retry starts the Rclone operation again.".into());
            }
        }
        let next = records.iter().map(|r| r.job.id).max().unwrap_or(0);
        let transfers = Self {
            file,
            queue: Mutex::new(Queue {
                records,
                next,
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
            if record.job.status.active() {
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
    let mut queue = model.queue.queue.lock();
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
        let job = queue.records[index].job.clone();
        publish(app, &job);
        let model = model.clone();
        let app = app.clone();
        let settings = settings.clone();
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
    model.queue.queue.lock().cancelling.contains(&id)
}

fn execute(
    model: &AppState,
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
    let target = destination.target()?;
    let output_name = destination.name().to_owned();
    let mut command = engine.command(&executable, settings);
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
        &format!("{}M", settings.drive_chunk_mib),
    ]);
    if request.directory {
        command.arg("--create-empty-src-dirs");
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
        if queue.cancelling.contains(&job.id) {
            return Err("Transfer cancelled.".into());
        }
        if let Some(record) = queue.records.iter_mut().find(|r| r.job.id == job.id) {
            record.job.resolved_destination = Some(destination);
            model.queue.persist(&mut queue)?;
        }
        let output = engine.spawn(command)?;
        queue.children.insert(job.id, output.0.clone());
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
        let cancelled = queue.cancelling.remove(&job.id);
        if model.engine.is_shutting_down() {
            return;
        }
        if let Some(record) = queue.records.iter_mut().find(|r| r.job.id == job.id) {
            record.job.ended = Some(timestamp());
            record.job.elapsed_seconds = Some(started.elapsed().as_secs_f64());
            record.job.progress.transferring = None;
            record.job.status = if cancelled {
                log(&mut record.job, "Transfer cancelled.".into());
                Status::Cancelled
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
    enqueue(app, state.inner().clone(), requests, None).await
}

async fn enqueue(
    app: AppHandle,
    model: Arc<AppState>,
    requests: Vec<Request>,
    original_config: Option<String>,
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
        let added = model.queue.push(requests, config)?;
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
                Status::Queued => {
                    job.status = Status::Cancelled;
                    job.ended = Some(timestamp());
                    publish(&app, job);
                    model.queue.persist(&mut queue)?;
                }
                Status::Preparing | Status::Running => {
                    queue.cancelling.insert(id);
                    if let Some(child) = queue.children.get(&id) {
                        engine::terminate(child);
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
            Status::Failed | Status::Cancelled | Status::Interrupted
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
    enqueue(app, model, vec![request.0], Some(request.1)).await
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
