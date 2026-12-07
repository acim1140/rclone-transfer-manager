use crate::{accounts, blocking, engine::remote_name, AppState, Result};
use reqwest::{Client, Method, Response, StatusCode, Url};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const TOKEN_AGE: Duration = Duration::from_secs(60);
const JSON_MAX: usize = 512 * 1024;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DriveItem {
    pub remote: String,
    pub id: String,
}

impl DriveItem {
    pub fn validate(&self) -> Result<()> {
        remote_name(&self.remote)?;
        valid_id(&self.id)
    }

    pub fn url(&self, tail: &[&str]) -> Url {
        let mut url = Url::parse("https://www.googleapis.com/drive/v3/files").unwrap();
        {
            let mut path = url.path_segments_mut().unwrap();
            path.push(&self.id);
            for segment in tail {
                path.push(segment);
            }
        }
        url
    }
}

pub fn valid_id(id: &str) -> Result<()> {
    if id.is_empty()
        || id.len() > 256
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("This item is unavailable on Google Drive.".into());
    }
    Ok(())
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Capabilities {
    pub can_download: bool,
    pub can_share: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub name: String,
    pub mime_type: String,
    pub capabilities: Capabilities,
    pub size: Option<String>,
    pub web_view_link: Option<String>,
    pub thumbnail_link: Option<String>,
    pub modified_time: Option<String>,
}

impl Metadata {
    pub fn size(&self) -> Option<u64> {
        self.size.as_ref()?.parse().ok()
    }
}

struct CachedToken {
    value: Arc<str>,
    at: Instant,
    generation: u64,
}

#[derive(Default)]
pub struct DriveApi {
    tokens: Mutex<HashMap<String, CachedToken>>,
    generation: AtomicU64,
    pub qa: Option<QaCounters>,
}

#[derive(Default)]
pub struct QaCounters {
    pub disabled: AtomicBool,
    pub metadata: AtomicU64,
    pub sharing: AtomicU64,
    pub thumbnail: AtomicU64,
    pub range: AtomicU64,
    pub stream_bytes: AtomicU64,
    pub refresh: AtomicU64,
}

impl DriveApi {
    pub fn for_qa(enabled: bool) -> Self {
        Self {
            qa: enabled.then(QaCounters::default),
            ..Self::default()
        }
    }

    pub fn reset(&self) {
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if let Ok(mut tokens) = self.tokens.try_lock() {
            tokens.clear();
        }
    }

    pub async fn token(
        model: &Arc<AppState>,
        item: &DriveItem,
        stale: Option<&str>,
    ) -> Result<Arc<str>> {
        item.validate()?;
        let drive = &model.drive;
        if drive
            .qa
            .as_ref()
            .is_some_and(|qa| qa.disabled.load(Ordering::Relaxed))
        {
            return Err("Sharing and preview are disabled for this QA run.".into());
        }
        let generation = drive.generation.load(std::sync::atomic::Ordering::Acquire);
        let mut tokens = drive.tokens.lock().await;
        tokens.retain(|_, token| token.at.elapsed() < TOKEN_AGE && token.generation == generation);
        if let Some(token) = tokens.get(&item.remote) {
            if stale != Some(token.value.as_ref()) {
                return Ok(token.value.clone());
            }
        }
        let model = model.clone();
        let name = item.remote.clone();
        let refresh = stale.is_some();
        let token: Arc<str> = blocking(move || {
            let settings = model.settings.lock().clone();
            if accounts::find(&model.engine, &settings, &name)?.kind != "drive" {
                return Err("This action requires a Google Drive connection.".into());
            }
            if refresh {
                if let Some(qa) = &model.drive.qa {
                    qa.refresh.fetch_add(1, Ordering::Relaxed);
                }
                model
                    .engine
                    .capture_args(&settings, &["about", &format!("{name}:"), "--json"], true)
                    .map_err(|_| "Google Drive access expired. Reconnect this account.")?;
            }
            accounts::remote_token(&model.engine, &settings, &name)
        })
        .await?
        .into();
        if generation != drive.generation.load(std::sync::atomic::Ordering::Acquire) {
            return Err("The account connection changed. Open this item again.".into());
        }
        if tokens.len() >= 8 {
            tokens.clear();
        }
        tokens.insert(
            item.remote.clone(),
            CachedToken {
                value: token.clone(),
                at: Instant::now(),
                generation,
            },
        );
        Ok(token)
    }
}

pub fn client() -> Result<&'static Client> {
    static HTTP: OnceLock<std::result::Result<Client, reqwest::Error>> = OnceLock::new();
    HTTP.get_or_init(|| {
        Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(20))
            .build()
    })
    .as_ref()
    .map_err(|_| "Could not initialize Google Drive.".into())
}

pub async fn request(
    model: &Arc<AppState>,
    item: &DriveItem,
    method: Method,
    url: Url,
    query: &[(&str, &str)],
    body: Option<&Value>,
) -> Result<Response> {
    let token = DriveApi::token(model, item, None).await?;
    let send = |credential: &str| -> Result<reqwest::RequestBuilder> {
        if let Some(qa) = &model.drive.qa {
            let counter = if url.path().contains("/permissions") {
                &qa.sharing
            } else {
                &qa.metadata
            };
            counter.fetch_add(1, Ordering::Relaxed);
        }
        let mut request = client()?
            .request(method.clone(), url.clone())
            .query(query)
            .query(&[("supportsAllDrives", "true")])
            .bearer_auth(credential);
        if let Some(body) = body {
            request = request.json(body);
        }
        Ok(request)
    };
    let response = send(&token)?.send().await.map_err(|_| NETWORK)?;
    if response.status() != StatusCode::UNAUTHORIZED {
        return checked(response);
    }
    let token = DriveApi::token(model, item, Some(&token)).await?;
    checked(send(&token)?.send().await.map_err(|_| NETWORK)?)
}

pub const NETWORK: &str = "Could not contact Google Drive. Check your connection.";

pub fn checked(response: Response) -> Result<Response> {
    match response.status() {
        status if status.is_success() => Ok(response),
        StatusCode::UNAUTHORIZED => Err("Google Drive access expired. Reconnect this account.".into()),
        StatusCode::FORBIDDEN => Err("Google Drive does not allow this action. Check the item's access or organization policy.".into()),
        StatusCode::NOT_FOUND => Err("This item is unavailable on Google Drive.".into()),
        StatusCode::TOO_MANY_REQUESTS => Err("Google is limiting requests. Try again later.".into()),
        _ => Err("Google Drive could not complete this action.".into()),
    }
}

pub async fn bounded(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|size| size > limit as u64)
    {
        return Err("Google Drive returned more preview data than allowed.".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
        if bytes.len() + chunk.len() > limit {
            return Err("Google Drive returned more preview data than allowed.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub async fn decode<T: DeserializeOwned>(response: Response) -> Result<T> {
    serde_json::from_slice(&bounded(response, JSON_MAX).await?)
        .map_err(|_| "Google Drive returned invalid item information.".into())
}

pub async fn metadata(model: &Arc<AppState>, item: &DriveItem, fields: &str) -> Result<Metadata> {
    decode(
        request(
            model,
            item,
            Method::GET,
            item.url(&[]),
            &[("fields", fields)],
            None,
        )
        .await?,
    )
    .await
}

pub fn drive_link(item: &DriveItem, link: Option<&str>) -> String {
    link.and_then(|link| Url::parse(link).ok())
        .filter(|url| {
            url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_none()
                && matches!(
                    url.host_str(),
                    Some("drive.google.com" | "docs.google.com" | "vids.google.com")
                )
        })
        .map(String::from)
        .unwrap_or_else(|| format!("https://drive.google.com/open?id={}", item.id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_drive_ids_and_keeps_links_on_google() {
        let item = DriveItem {
            remote: "qa".into(),
            id: "a-19_Z".into(),
        };
        assert!(item.validate().is_ok());
        assert!(valid_id("item/permissions").is_err());
        assert!(valid_id("item%3f").is_err());
        assert_eq!(
            drive_link(&item, Some("https://drive.google.com.example.org/x")),
            "https://drive.google.com/open?id=a-19_Z"
        );
        assert_eq!(
            drive_link(&item, Some("https://docs.google.com/document/d/a/edit")),
            "https://docs.google.com/document/d/a/edit"
        );
    }
}
