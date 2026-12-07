use crate::{
    drive_api::{self, DriveApi, DriveItem, Metadata},
    AppState, Result,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use bytes::Bytes;
use futures_util::stream;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, StreamBody};
use hyper::{
    body::{Frame, Incoming},
    header,
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use parking_lot::Mutex;
use reqwest::Url;
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    convert::Infallible,
    io,
    net::{Ipv4Addr, SocketAddr},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
    time::{Duration, Instant},
};
use tauri::State;
use tokio::{
    net::TcpListener,
    sync::{oneshot, OnceCell, Semaphore},
};
use tokio_util::sync::CancellationToken;

const RANGE_SIZE: u64 = 1024 * 1024;
const TEXT_SIZE: u64 = 64 * 1024;
const THUMB_SIZE: usize = 256 * 1024;
const SESSION_AGE: Duration = Duration::from_secs(20 * 60);
const CACHE_AGE: Duration = Duration::from_secs(5 * 60);
const MEDIA_BUSY: &str = "Preview is paused while transfers are active.";
const UNSUPPORTED: &str =
    "This format cannot be previewed here. Open it in Google Drive or download it.";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Picture {
    mime: String,
    data: String,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Preview {
    Image {
        picture: Picture,
    },
    Text {
        text: String,
        truncated: bool,
    },
    Stream {
        url: String,
        mime: String,
        size: u64,
    },
}

#[derive(Clone)]
struct Session {
    item: DriveItem,
    request_id: String,
    mime: &'static str,
    size: u64,
    at: Instant,
    cancel: CancellationToken,
}

struct CacheEntry {
    key: (String, String, Option<i128>),
    picture: Picture,
    at: Instant,
}

struct Inner {
    pending: HashMap<String, CancellationToken>,
    sessions: HashMap<String, Session>,
    cache: VecDeque<CacheEntry>,
}

pub struct Media {
    active: AtomicBool,
    inner: Mutex<Inner>,
    priority: Mutex<CancellationToken>,
    server: OnceCell<SocketAddr>,
    thumbnails: Semaphore,
    streams: Arc<Semaphore>,
}

impl Default for Media {
    fn default() -> Self {
        Self {
            active: AtomicBool::new(false),
            inner: Mutex::new(Inner {
                pending: HashMap::new(),
                sessions: HashMap::new(),
                cache: VecDeque::new(),
            }),
            priority: Mutex::new(CancellationToken::new()),
            server: OnceCell::new(),
            thumbnails: Semaphore::new(2),
            streams: Arc::new(Semaphore::new(2)),
        }
    }
}

impl Media {
    pub fn suspend(&self) {
        if self.active.load(Ordering::Acquire) {
            // The transfer scheduler never takes the cache or session lock.
            let pending = std::mem::take(&mut *self.priority.lock());
            pending.cancel();
        }
    }

    pub fn reset(&self) {
        self.suspend();
        let mut inner = self.inner.lock();
        for token in inner.pending.values() {
            token.cancel();
        }
        for session in inner.sessions.values() {
            session.cancel.cancel();
        }
        inner.pending.clear();
        inner.sessions.clear();
        inner.cache.clear();
        self.active.store(false, Ordering::Release);
    }

    pub fn trim_cache(&self, limit: u8) {
        trim(&mut self.inner.lock().cache, limit);
    }

    pub fn invalidate_item(&self, id: &str) {
        let mut inner = self.inner.lock();
        inner.cache.retain(|entry| entry.key.1 != id);
        inner.sessions.retain(|_, session| {
            if session.item.id == id {
                session.cancel.cancel();
                false
            } else {
                true
            }
        });
        self.active.store(
            !inner.pending.is_empty() || !inner.sessions.is_empty(),
            Ordering::Release,
        );
    }

    fn request(&self, request_id: &str) -> Result<CancellationToken> {
        drive_api::valid_id(request_id)?;
        let mut inner = self.inner.lock();
        if inner.pending.len() >= 12 || inner.pending.contains_key(request_id) {
            return Err("Close another preview and try again.".into());
        }
        self.active.store(true, Ordering::Release);
        let token = CancellationToken::new();
        inner.pending.insert(request_id.to_owned(), token.clone());
        Ok(token)
    }

    fn finish(&self, request_id: &str) {
        let mut inner = self.inner.lock();
        inner.pending.remove(request_id);
        self.active.store(
            !inner.pending.is_empty() || !inner.sessions.is_empty(),
            Ordering::Release,
        );
    }

    fn close(&self, request_id: &str) {
        let mut inner = self.inner.lock();
        if let Some(token) = inner.pending.remove(request_id) {
            token.cancel();
        }
        inner.sessions.retain(|_, session| {
            if session.request_id == request_id {
                session.cancel.cancel();
                false
            } else {
                true
            }
        });
        self.active.store(
            !inner.pending.is_empty() || !inner.sessions.is_empty(),
            Ordering::Release,
        );
    }

    fn activity(&self) -> CancellationToken {
        self.priority.lock().clone()
    }

    fn cached(&self, key: &(String, String, Option<i128>)) -> Option<Picture> {
        let mut inner = self.inner.lock();
        let cache = &mut inner.cache;
        cache.retain(|entry| entry.at.elapsed() < CACHE_AGE);
        let position = cache.iter().position(|entry| &entry.key == key)?;
        let entry = cache.remove(position)?;
        let picture = entry.picture.clone();
        cache.push_back(entry);
        Some(picture)
    }

    fn store(&self, key: (String, String, Option<i128>), picture: Picture, limit: u8) {
        if limit == 0 {
            return;
        }
        let mut inner = self.inner.lock();
        inner.cache.retain(|entry| entry.key != key);
        inner.cache.push_back(CacheEntry {
            key,
            picture,
            at: Instant::now(),
        });
        trim(&mut inner.cache, limit);
    }
}

fn trim(cache: &mut VecDeque<CacheEntry>, limit: u8) {
    cache.retain(|entry| entry.at.elapsed() < CACHE_AGE);
    let limit = usize::from(limit) * 1024 * 1024;
    let mut bytes: usize = cache.iter().map(|entry| entry.picture.data.len()).sum();
    while cache.len() > 128 || bytes > limit {
        let Some(entry) = cache.pop_front() else {
            break;
        };
        bytes -= entry.picture.data.len();
    }
}

fn should_pause(model: &AppState) -> bool {
    let prioritize = model.settings.lock().prioritize_transfers;
    prioritize && model.queue.has_work()
}

fn allowed_image(mime: &str) -> Option<&'static str> {
    match mime {
        "image/jpeg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        "image/webp" => Some("image/webp"),
        "image/gif" => Some("image/gif"),
        _ => None,
    }
}

fn thumbnail_url(raw: &str) -> Result<Url> {
    let url = Url::parse(raw).map_err(|_| UNSUPPORTED)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !url.host_str().is_some_and(|host| {
            host == "drive.google.com" || host.ends_with(".googleusercontent.com")
        })
    {
        return Err(UNSUPPORTED.into());
    }
    Ok(url)
}

const META: &str = "name,mimeType,size,modifiedTime,thumbnailLink,capabilities(canDownload)";

fn thumbnail_revision(modified: Option<&str>) -> Option<i128> {
    time::OffsetDateTime::parse(modified?, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(time::OffsetDateTime::unix_timestamp_nanos)
}

async fn picture(model: &Arc<AppState>, item: &DriveItem, metadata: Metadata) -> Result<Picture> {
    if !metadata.capabilities.can_download {
        return Err(UNSUPPORTED.into());
    }
    let url = thumbnail_url(metadata.thumbnail_link.as_deref().ok_or(UNSUPPORTED)?)?;
    let access = DriveApi::token(model, item, None).await?;
    if let Some(qa) = &model.drive.qa {
        qa.thumbnail.fetch_add(1, Ordering::Relaxed);
    }
    let response = drive_api::client()?
        .get(url)
        .bearer_auth(access.as_ref())
        .send()
        .await
        .map_err(|_| drive_api::NETWORK)?;
    let response = drive_api::checked(response)?;
    let mime = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| allowed_image(value.split(';').next()?.trim()))
        .ok_or(UNSUPPORTED)?;
    let data = STANDARD.encode(drive_api::bounded(response, THUMB_SIZE).await?);
    let picture = Picture {
        mime: mime.into(),
        data,
    };
    let key = (
        item.remote.clone(),
        item.id.clone(),
        thumbnail_revision(metadata.modified_time.as_deref()),
    );
    let limit = model.settings.lock().preview_cache_mib;
    model.media.store(key, picture.clone(), limit);
    Ok(picture)
}

#[tauri::command]
pub async fn drive_thumbnail(
    state: State<'_, Arc<AppState>>,
    item: DriveItem,
    modified: String,
    request_id: String,
    cache_only: Option<bool>,
) -> Result<Option<Picture>> {
    item.validate()?;
    if modified.len() > 64 {
        return Err(UNSUPPORTED.into());
    }
    let model = state.inner();
    let key = (
        item.remote.clone(),
        item.id.clone(),
        thumbnail_revision(Some(&modified)),
    );
    if let Some(picture) = model.media.cached(&key) {
        return Ok(Some(picture));
    }
    if cache_only.unwrap_or(false) || should_pause(model) {
        return Ok(None);
    }
    let _slot = model
        .media
        .thumbnails
        .try_acquire()
        .map_err(|_| MEDIA_BUSY)?;
    let cancel = model.media.request(&request_id)?;
    let priority = model.media.activity();
    if should_pause(model) {
        model.media.finish(&request_id);
        return Ok(None);
    }
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(UNSUPPORTED.into()),
        _ = priority.cancelled() => Err(MEDIA_BUSY.into()),
        result = async {
            let metadata = drive_api::metadata(model, &item, META).await?;
            picture(model, &item, metadata).await
        } => result,
    };
    model.media.finish(&request_id);
    result.map(Some)
}

fn stream_mime(mime: &str) -> Option<&'static str> {
    match mime {
        "application/pdf" => Some("application/pdf"),
        "video/mp4" => Some("video/mp4"),
        "video/webm" => Some("video/webm"),
        "video/ogg" => Some("video/ogg"),
        "audio/mpeg" => Some("audio/mpeg"),
        "audio/mp4" => Some("audio/mp4"),
        "audio/wav" | "audio/x-wav" => Some("audio/wav"),
        "audio/webm" => Some("audio/webm"),
        "audio/ogg" => Some("audio/ogg"),
        "audio/flac" => Some("audio/flac"),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Range {
    start: u64,
    end: u64,
}

impl Range {
    fn parse(raw: Option<&str>, size: u64) -> Option<Self> {
        if size == 0 {
            return None;
        }
        let (start, end) = raw
            .unwrap_or("bytes=0-")
            .strip_prefix("bytes=")?
            .split_once('-')?;
        let (start, end) = if start.is_empty() {
            let count: u64 = end.parse().ok()?;
            if count == 0 {
                return None;
            }
            (size.saturating_sub(count.min(RANGE_SIZE)), size - 1)
        } else {
            let start: u64 = start.parse().ok()?;
            let end = if end.is_empty() {
                size - 1
            } else {
                end.parse().ok()?
            };
            (
                start,
                end.min(size - 1).min(start.saturating_add(RANGE_SIZE - 1)),
            )
        };
        if start > end || start >= size {
            return None;
        }
        Some(Self { start, end })
    }

    fn bytes(self) -> u64 {
        self.end - self.start + 1
    }

    fn field(self, size: u64) -> String {
        format!("bytes {}-{}/{}", self.start, self.end, size)
    }
}

async fn load_range(
    model: &Arc<AppState>,
    item: &DriveItem,
    range: Range,
    size: u64,
) -> Result<reqwest::Response> {
    let token = DriveApi::token(model, item, None).await?;
    let send = |token: &str| -> Result<reqwest::RequestBuilder> {
        if let Some(qa) = &model.drive.qa {
            qa.range.fetch_add(1, Ordering::Relaxed);
        }
        Ok(drive_api::client()?
            .get(item.url(&[]))
            .query(&[("alt", "media"), ("supportsAllDrives", "true")])
            .header(
                header::RANGE,
                format!("bytes={}-{}", range.start, range.end),
            )
            .header(header::ACCEPT_ENCODING, "identity")
            .bearer_auth(token))
    };
    let mut response = send(&token)?.send().await.map_err(|_| drive_api::NETWORK)?;
    if response.status() == StatusCode::UNAUTHORIZED {
        let token = DriveApi::token(model, item, Some(&token)).await?;
        response = send(&token)?.send().await.map_err(|_| drive_api::NETWORK)?;
    }
    let response = drive_api::checked(response)?;
    if response.status() != StatusCode::PARTIAL_CONTENT
        || response
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            != Some(range.field(size).as_str())
        || response
            .content_length()
            .is_some_and(|length| length != range.bytes())
    {
        return Err("Google Drive did not return the requested preview range.".into());
    }
    Ok(response)
}

#[tauri::command]
pub async fn drive_preview(
    state: State<'_, Arc<AppState>>,
    item: DriveItem,
    request_id: String,
) -> Result<Preview> {
    item.validate()?;
    let model = state.inner();
    let cancel = model.media.request(&request_id)?;
    let priority = model.media.activity();
    if should_pause(model) {
        model.media.finish(&request_id);
        return Err(MEDIA_BUSY.into());
    }
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(UNSUPPORTED.into()),
        _ = priority.cancelled() => Err(MEDIA_BUSY.into()),
        result = open(model, item, &request_id, &cancel) => result,
    };
    model.media.finish(&request_id);
    result
}

async fn open(
    model: &Arc<AppState>,
    item: DriveItem,
    request_id: &str,
    cancel: &CancellationToken,
) -> Result<Preview> {
    let metadata = drive_api::metadata(model, &item, META).await?;
    if !metadata.capabilities.can_download {
        return Err(UNSUPPORTED.into());
    }
    if allowed_image(&metadata.mime_type).is_some() {
        let key = (
            item.remote.clone(),
            item.id.clone(),
            thumbnail_revision(metadata.modified_time.as_deref()),
        );
        let picture = match model.media.cached(&key) {
            Some(picture) => picture,
            None => picture(model, &item, metadata).await?,
        };
        return Ok(Preview::Image { picture });
    }
    let size = metadata.size().ok_or(UNSUPPORTED)?;
    if metadata.mime_type.starts_with("text/")
        || matches!(
            metadata.mime_type.as_str(),
            "application/json" | "application/xml"
        )
    {
        if size == 0 {
            return Ok(Preview::Text {
                text: String::new(),
                truncated: false,
            });
        }
        let range = Range {
            start: 0,
            end: size.min(TEXT_SIZE) - 1,
        };
        let response = load_range(model, &item, range, size).await?;
        let bytes = drive_api::bounded(response, TEXT_SIZE as usize).await?;
        let truncated = size > range.bytes();
        let text = match std::str::from_utf8(&bytes) {
            Ok(text) => text,
            Err(err) if truncated && err.error_len().is_none() => {
                std::str::from_utf8(&bytes[..err.valid_up_to()]).unwrap()
            }
            Err(_) => return Err("This text preview requires UTF-8.".into()),
        };
        return Ok(Preview::Text {
            text: text.to_owned(),
            truncated,
        });
    }
    let mime = stream_mime(&metadata.mime_type).ok_or(UNSUPPORTED)?;
    if size == 0 {
        return Err(UNSUPPORTED.into());
    }
    let address = model
        .media
        .server
        .get_or_try_init(|| start_server(Arc::downgrade(model)))
        .await?;
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|_| "Could not start a secure preview.")?;
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random);
    let mut inner = model.media.inner.lock();
    if cancel.is_cancelled() {
        return Err(UNSUPPORTED.into());
    }
    inner.sessions.retain(|_, session| {
        let keep = session.at.elapsed() < SESSION_AGE && !session.cancel.is_cancelled();
        if !keep {
            session.cancel.cancel();
        }
        keep
    });
    if inner.sessions.len() >= 4 {
        return Err("Close another preview and try again.".into());
    }
    inner.sessions.insert(
        token.clone(),
        Session {
            item,
            request_id: request_id.to_owned(),
            mime,
            size,
            at: Instant::now(),
            cancel: cancel.clone(),
        },
    );
    Ok(Preview::Stream {
        url: format!("http://{address}/preview/{token}"),
        mime: mime.into(),
        size,
    })
}

#[tauri::command]
pub fn close_preview(state: State<'_, Arc<AppState>>, request_id: String) {
    if drive_api::valid_id(&request_id).is_ok() {
        state.media.close(&request_id);
    }
}

#[tauri::command]
pub async fn preview_qa_metrics(
    state: State<'_, Arc<AppState>>,
    start_idle_server: Option<bool>,
    disable_features: Option<bool>,
) -> Result<serde_json::Value> {
    let qa = state
        .drive
        .qa
        .as_ref()
        .ok_or("Preview QA is unavailable.")?;
    if let Some(disabled) = disable_features {
        qa.disabled.store(disabled, Ordering::Relaxed);
        if disabled {
            state.media.reset();
        }
    }
    if start_idle_server == Some(true) && !qa.disabled.load(Ordering::Relaxed) {
        state
            .media
            .server
            .get_or_try_init(|| start_server(Arc::downgrade(state.inner())))
            .await?;
    }
    Ok(serde_json::json!({
        "metadata": qa.metadata.load(Ordering::Relaxed),
        "sharing": qa.sharing.load(Ordering::Relaxed),
        "thumbnail": qa.thumbnail.load(Ordering::Relaxed),
        "range": qa.range.load(Ordering::Relaxed),
        "streamBytes": qa.stream_bytes.load(Ordering::Relaxed),
        "refresh": qa.refresh.load(Ordering::Relaxed),
        "activeRanges": 2 - state.media.streams.available_permits(),
        "serverStarted": state.media.server.get().is_some(),
    }))
}

async fn start_server(model: Weak<AppState>) -> Result<SocketAddr> {
    let mut listener = None;
    for port in 9260..=9262 {
        if let Ok(socket) = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await {
            listener = Some(socket);
            break;
        }
    }
    let listener = listener.ok_or("Could not start a secure preview.")?;
    let address = listener
        .local_addr()
        .map_err(|_| "Could not start a secure preview.")?;
    let peers = Arc::new(Semaphore::new(12));
    tauri::async_runtime::spawn(async move {
        while let Ok((socket, peer)) = listener.accept().await {
            if !peer.ip().is_loopback() {
                continue;
            }
            let Ok(permit) = peers.clone().try_acquire_owned() else {
                continue;
            };
            let model = model.clone();
            let _handle = tauri::async_runtime::spawn(async move {
                let _permit = permit;
                let (arm, armed) = oneshot::channel();
                let arm = Arc::new(Mutex::new(Some(arm)));
                let connection =
                    http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(Duration::from_secs(5))
                        .keep_alive(false)
                        .serve_connection(
                            TokioIo::new(socket),
                            service_fn(move |request| {
                                let model = model.clone();
                                let arm = arm.clone();
                                async move {
                                    Ok::<_, Infallible>(serve(model, address, request, arm).await)
                                }
                            }),
                        );
                tokio::select! {
                    _ = cancel_connection(armed) => {},
                    _ = connection => {},
                }
            });
        }
    });
    Ok(address)
}

type StreamCancellation = (CancellationToken, CancellationToken);

async fn cancel_connection(armed: oneshot::Receiver<StreamCancellation>) {
    if let Ok((priority, session)) = armed.await {
        tokio::select! {
            _ = priority.cancelled() => {},
            _ = session.cancelled() => {},
        }
    } else {
        std::future::pending::<()>().await;
    }
}

type Body = UnsyncBoxBody<Bytes, io::Error>;

fn empty() -> Body {
    Full::new(Bytes::new())
        .map_err(|never| match never {})
        .boxed_unsync()
}

fn allowed_origin(origin: &str) -> bool {
    matches!(
        origin,
        "http://tauri.localhost" | "https://tauri.localhost" | "tauri://localhost"
    ) || (cfg!(debug_assertions) && origin == "http://127.0.0.1:1420")
}

async fn serve(
    model: Weak<AppState>,
    address: SocketAddr,
    request: Request<Incoming>,
    arm: Arc<Mutex<Option<oneshot::Sender<StreamCancellation>>>>,
) -> Response<Body> {
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    let response = |status| {
        let mut builder = Response::builder()
            .status(status)
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::REFERRER_POLICY, "no-referrer")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'");
        if let Some(origin) = origin.filter(|origin| allowed_origin(origin)) {
            builder = builder
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
                .header(
                    header::ACCESS_CONTROL_EXPOSE_HEADERS,
                    "Content-Range, Content-Length, Accept-Ranges",
                );
        }
        builder
    };
    let fail = |status| response(status).body(empty()).unwrap();
    if !origin.is_some_and(allowed_origin)
        || request
            .headers()
            .get(header::HOST)
            .and_then(|value| value.to_str().ok())
            != Some(address.to_string().as_str())
        || request.uri().query().is_some()
    {
        return fail(StatusCode::FORBIDDEN);
    }
    let Some(token) = request.uri().path().strip_prefix("/preview/") else {
        return fail(StatusCode::NOT_FOUND);
    };
    let Some(model) = model.upgrade() else {
        return fail(StatusCode::GONE);
    };
    let session = model.media.inner.lock().sessions.get(token).cloned();
    let Some(session) = session else {
        return fail(StatusCode::NOT_FOUND);
    };
    if session.cancel.is_cancelled() || session.at.elapsed() >= SESSION_AGE {
        return fail(StatusCode::GONE);
    }
    if request.method() == Method::OPTIONS {
        return response(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "HEAD, GET")
            .body(empty())
            .unwrap();
    }
    if request.method() == Method::HEAD {
        return response(StatusCode::OK)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_TYPE, session.mime)
            .header(header::CONTENT_LENGTH, session.size)
            .body(empty())
            .unwrap();
    }
    if request.method() != Method::GET {
        return fail(StatusCode::METHOD_NOT_ALLOWED);
    }
    let priority = model.media.activity();
    if should_pause(&model) {
        return fail(StatusCode::SERVICE_UNAVAILABLE);
    }
    let Ok(slot) = model.media.streams.clone().try_acquire_owned() else {
        return fail(StatusCode::SERVICE_UNAVAILABLE);
    };
    let raw_range = request.headers().get(header::RANGE);
    let range = raw_range.map_or_else(
        || Range::parse(None, session.size),
        |value| Range::parse(Some(value.to_str().ok()?), session.size),
    );
    let Some(range) = range else {
        return response(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{}", session.size))
            .body(empty())
            .unwrap();
    };
    let upstream = tokio::select! {
        biased;
        _ = priority.cancelled() => return fail(StatusCode::SERVICE_UNAVAILABLE),
        _ = session.cancel.cancelled() => return fail(StatusCode::GONE),
        result = load_range(&model, &session.item, range, session.size) => match result {
            Ok(response) => response,
            Err(_) => return fail(StatusCode::BAD_GATEWAY),
        }
    };
    // Cancel the socket even if the client is stalled and Hyper cannot poll the body.
    if let Some(arm) = arm.lock().take() {
        let _ = arm.send((priority.clone(), session.cancel.clone()));
    }
    // The permit stays bound to the response body. Closing its reader drops the upstream response.
    let body = stream::unfold(
        (
            upstream,
            priority,
            session.cancel,
            range.bytes(),
            slot,
            model,
        ),
        |mut state| async {
            if state.3 == 0 {
                return None;
            }
            let data = tokio::select! {
                biased;
                _ = state.1.cancelled() => Err(io::Error::other("Preview paused")),
                _ = state.2.cancelled() => Err(io::Error::other("Preview closed")),
                next = state.0.chunk() => match next {
                    Ok(Some(bytes)) if bytes.len() as u64 <= state.3 => Ok(bytes),
                    _ => Err(io::Error::other("Incomplete preview range")),
                },
            };
            if let (Ok(bytes), Some(qa)) = (&data, &state.5.drive.qa) {
                qa.stream_bytes
                    .fetch_add(bytes.len() as u64, Ordering::Relaxed);
            }
            state.3 = data
                .as_ref()
                .map_or(0, |bytes| state.3 - bytes.len() as u64);
            Some((data.map(Frame::data), state))
        },
    );
    // Hyper owns and polls the body until the HTTP client consumes it.
    response(StatusCode::PARTIAL_CONTENT)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, session.mime)
        .header(header::CONTENT_LENGTH, range.bytes())
        .header(header::CONTENT_RANGE, range.field(session.size))
        .body(StreamBody::new(body).boxed_unsync())
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn transfer_priority_releases_a_connection_with_a_stalled_reader() {
        let media = Media::default();
        let session = media.request("stalled-preview").unwrap();
        let priority = media.activity();
        let (arm, armed) = oneshot::channel();
        arm.send((priority, session)).unwrap();
        let connection = tokio::spawn(cancel_connection(armed));

        media.suspend();

        tokio::time::timeout(Duration::from_secs(1), connection)
            .await
            .unwrap()
            .unwrap();
        assert!(!media.activity().is_cancelled());
    }

    #[test]
    fn thumbnail_cache_matches_rclone_and_drive_timestamp_formats() {
        let drive = thumbnail_revision(Some("2026-12-06T12:30:00.005Z"));
        let rclone = thumbnail_revision(Some("2026-12-06T20:30:00.005000000+08:00"));
        assert!(drive.is_some());
        assert_eq!(rclone, drive);
        assert_ne!(thumbnail_revision(Some("2026-12-06T12:30:00.006Z")), drive);
    }

    #[test]
    fn only_single_bounded_ranges_are_accepted() {
        assert_eq!(
            Range::parse(Some("bytes=2-4"), 10),
            Some(Range { start: 2, end: 4 })
        );
        assert_eq!(
            Range::parse(Some("bytes=-3"), 10),
            Some(Range { start: 7, end: 9 })
        );
        assert_eq!(Range::parse(None, 5000000).unwrap().bytes(), RANGE_SIZE);
        assert_eq!(Range::parse(Some("bytes=9-99"), 10).unwrap().bytes(), 1);
        for invalid in [
            "bytes=1-2,4-5",
            "bytes=3-1",
            "bytes=10-",
            "bytes=-0",
            "items=0-1",
        ] {
            assert!(Range::parse(Some(invalid), 10).is_none());
        }
    }

    #[test]
    fn only_trusted_origins_and_raster_thumbnail_hosts_are_allowed() {
        assert!(allowed_origin("http://tauri.localhost"));
        assert!(!allowed_origin("http://tauri.localhost.example"));
        assert!(!allowed_origin("null"));
        assert!(thumbnail_url("https://lh3.googleusercontent.com/drive/x").is_ok());
        assert!(thumbnail_url("https://googleusercontent.com.example/drive/x").is_err());
        assert!(thumbnail_url("https://a:b@lh3.googleusercontent.com/x").is_err());
        assert!(allowed_image("image/svg+xml").is_none());
    }
}
